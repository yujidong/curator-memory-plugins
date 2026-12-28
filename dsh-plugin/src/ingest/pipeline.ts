// IngestPipeline —— 采集管线(架构 §1 步骤 ①-④)。
// sanitize(默认拒绝)→ extractor → scorer → 矛盾整合(双保留/分数压制)→ 追加 write 记录。
// 纯依赖注入(store/scorer/extractor),不 import dsh —— 单测直接覆盖。
import type { CuratorWriteRecord } from '../curator-log.ts'
import { assertionTombstoneKeysWithCorrections, type TombstoneCorrectionPair } from '../governance/tombstone.ts'
import type { AssertionCore, ProvenanceRef } from '../model.ts'
import { isFunctionalPredicate } from '../model.ts'
import { sanitizeEvent, type SanitizerOptions } from '../sanitizer.ts'
import type { ScorerBackend } from '../scoring/types.ts'
import type { Extractor, IngestEvent } from './extractor.ts'
import type { SqliteCuratorStore } from '../store/sqlite-store.ts'

export interface PipelineDeps {
  store: SqliteCuratorStore
  scorer: ScorerBackend
  extractor: Extractor
  sanitizer: SanitizerOptions
  /** H3 消融:false 时证据 ref 为占位(不指向日志),撤销自然变 no-op */
  provenanceEnabled: boolean
  /** LLR 矛盾判定阈值(融合 F 超过 → contradicts;simple 引擎不用此位) */
  contradictionThreshold: number
  /**
   * 证据加权降级(可选,迭代 4,P4 Phase A H2-subst 负结果的设计假设):
   * true 且 scored.contradicts 时,对每个被攻击邻居追加第二条 write 记录——
   * 同一观测作为负贡献(λ=−λ_attack,π=π_k)记入其证据列表,走 store 常规写入路径
   * (可加性/fold 不变量保持);降级证据携带与挑战证据相同的 provenance ref,
   * 撤销挑战会话时两者同时移除。缺省 false(Phase A 臂语义不变)。
   */
  contradictionDemotion?: boolean
  /**
   * 治理(迭代 6):删除是策略而非仅证据移除。tombstones=true 时,候选断言的
   * content key(governance/tombstone.ts,tri/lit/tok)命中墓碑 → 拒绝入库,
   * 只累计 counters.droppedTombstone(不记录被压制内容)。缺省 false——
   * 冻结的 Phase A/B 臂语义不变,GateMem 适配器显式开启。
   */
  governance?: { tombstones: boolean; functionalPredicates?: string[]; correctionPairs?: TombstoneCorrectionPair[] }
  /** 时钟注入(测试控制 recency;缺省 Date.now)——时间与评分引擎共用同一时钟 */
  clock?: () => number
  /**
   * A11(P3/Tier2,2026-11-12):值谓词冲突检测器——LLM API 判定"新事实与既有
   * 事实是改变(invalidate/supersede)还是共存(coexist)"。仅对函数白名单谓词的
   * 压制决策生效:LLM 判"coexist"则跳过压制(实验:100% 二元准确率,1.4s/次,
   * 零 GPU)。缺省不启用(回退纯分数压制——Simple 语义不变,冻结臂安全)。
   */
  conflictChecker?: ConflictChecker
}

export interface ConflictChecker {
  /** 返回 'coexist' = 不压制(共存);其他(null/undefined/'replace')= 正常压制 */
  check(existingText: string, newText: string): Promise<'coexist' | 'replace'>
}

export class IngestPipeline {
  private deps: PipelineDeps
  /** 治理计数器(只计数,不留内容——被墓碑压制的候选不产生任何记录) */
  readonly counters = { droppedTombstone: 0 }

  constructor(deps: PipelineDeps) {
    this.deps = deps
  }

  /** curator 模式:事件 → 断言记录(被 sanitize 拒绝或无提取结果时为空) */
  async ingest(event: IngestEvent): Promise<CuratorWriteRecord[]> {
    if (!this.passesSanitize(event)) return []
    const candidates = await this.deps.extractor.extract(event)
    const records: CuratorWriteRecord[] = []
    for (const candidate of candidates) {
      if (this.tombstoned(candidate.core, candidate.text)) {
        this.counters.droppedTombstone++
        continue
      }
      records.push(...(await this.integrate(candidate, event)))
    }
    for (const record of records) this.deps.store.applyWrite(record)
    return records
  }

  /** 墓碑检查(治理开启时):候选 content key 任一命中 → 压制。 */
  private tombstoned(core: AssertionCore, text: string): boolean {
    if (this.deps.governance?.tombstones !== true) return false
    return assertionTombstoneKeysWithCorrections(core, text, this.deps.governance?.correctionPairs ?? [])
      .some((k) => this.deps.store.isTombstoned(k))
  }

  /** naive-rag 模式:原始块直存,无提取无 KG(H1 对照;检索/注入管线与 curator 一致) */
  ingestChunk(event: IngestEvent): void {
    if (!this.passesSanitize(event) || event.text.trim().length === 0) return
    this.deps.store.appendChunk({
      text: event.text,
      ts: this.now(),
      sessionId: event.sessionId,
      seq: event.seq,
    })
  }

  private passesSanitize(event: IngestEvent): boolean {
    return sanitizeEvent(
      { cwd: event.cwd, filePaths: event.filePaths, content: event.text },
      this.deps.sanitizer,
    ).ok
  }

  private now(): number {
    return this.deps.clock ? this.deps.clock() : Date.now()
  }

  private async integrate(
    candidate: { core: AssertionCore; text: string; confidence: number; supersedes?: string[] },
    event: IngestEvent,
  ): Promise<CuratorWriteRecord[]> {
    const { s, p } = candidate.core
    const id = assertionId(candidate.core)
    const existing = this.deps.store.get(id)

    // F4(2026-10-25):seed 播种一次性——断言已被 seed 播种过且本轮仍是 seed 提取器
    // 时不再追加证据(词面触发 ≠ 证实;触发上下文当证据是语义污染,见 exp-42 stage-2)。
    const extractorName = this.deps.extractor.name
    if (existing !== null && extractorName.startsWith('seed-file')
      && existing.evidence.some((e) => e.extractor.startsWith('seed-file'))) {
      return []
    }

    const ref: ProvenanceRef = this.deps.provenanceEnabled
      ? {
          sessionId: event.sessionId,
          seq: event.seq,
          role: event.role,
          // F9(2026-10-26,L1 审计):seed 通道不携带触发上下文 quote——词面触发的
          // 原文与断言语义无关,曾把无关会话敏感片段(学生邮件)带入证据;seed 是
          // 配置数据,出处即种子文件本身,无需对话级 quote。
          ...(extractorName.startsWith('seed-file') ? {} : { quote: truncate(event.text, 400) }),
        }
      : { sessionId: '', seq: -1, role: event.role }
    const ts = this.now()

    // 邻域在 observe 前取:LLRScorer 的矛盾判定需要(DEVIATIONS 2026-10-01:加性注入,SimpleScorer 忽略)。
    // 仅 active 参与邻域(试点修正 2026-10-01):已被压制的 superseded 不再作矛盾/压制比较对象——
    // 对它们建 contradicts 链无意义,压制比较也已分出胜负。
    const neighbors = this.deps.store
      .bySubjectPredicate(s, p)
      .filter((a) => a.id !== id && a.status === 'active')
    const scored = await this.deps.scorer.observe(
      {
        text: event.text,
        ref,
        ts,
        extractor: this.deps.extractor.name,
        candidate: { id, s, p, o: candidate.core.o, schemaId: candidate.core.schemaId, text: candidate.text },
        neighbors,
      },
      existing,
    )
    const contribution = {
      ref,
      ts,
      extractor: this.deps.extractor.name,
      lambda: scored.lambda,
      pi: scored.pi,
      obs: scored.obs,
    }
    const newScore = this.deps.scorer.aggregate([...(existing?.evidence ?? []), contribution])

    // 矛盾判定(LLR):双保留 + contradicts 链(架构 §6)。
    // 无矛盾时:同 (s,p) 不同 o 且新分数更高 → supersedes(状态翻转由视图应用执行,
    // SimpleScorer 新证据恒正贡献 + recency 加权 → "最后写入胜出"的朴素行为自然涌现)。
    // 压制比较用引擎在当前时钟的重算值——存储里的 score 是写入时点的快照,会随衰减过时。
    // F1(2026-10-25):替换语义仅对函数谓词良定义——additive 谓词(如 HAS_CONVENTION,
    // 同 (s,p) 多真值共存)上不同 o 是并存事实,永不压制;与 exp-39 身份粒度瓶颈互补
    //(该压没压 vs 不该压压了),是 C3 在谓词维度的推广。
    // A8:缺省翻转——仅函数白名单谓词允许替换压制;未声明谓词(叙事可加)永不压制
    const additive = !isFunctionalPredicate(p, this.deps.governance?.functionalPredicates)
    const contradicts = scored.contradicts === true
      ? neighbors.map((a) => a.id)
      : []
    let supersedes: string[] = []
    if (scored.contradicts !== true && !additive) {
      const toSuppress = neighbors.filter(
        (a) => a.core.o !== candidate.core.o && newScore > this.deps.scorer.aggregate(a.evidence),
      )
      // A11:LLM 冲突检测——函数谓词压制前逐对检查,共存则跳过(实验 100% 二元准确)
      if (this.deps.conflictChecker !== undefined && toSuppress.length > 0) {
        const kept: typeof toSuppress = []
        for (const n of toSuppress) {
          try {
            const verdict = await this.deps.conflictChecker.check(n.text, candidate.text)
            if (verdict === 'coexist') continue // 共存 → 不压制
          } catch { /* LLM 不可用 → 回退纯分数压制(fail-safe) */ }
          kept.push(n)
        }
        supersedes = kept.map((a) => a.id)
      } else {
        supersedes = toSuppress.map((a) => a.id)
      }
    }
    // 显式纠正链(2026-12-12):调用方指名"这条取代哪些既有断言"。上面的邻域只认字面相同的 (s,p)——
    // 宿主模型两次写同一件事,主语几乎从不相同(exp-39:14/14 自纠正零链接;日用库 208 个谓词 / 268 条
    // 事实),自动压制因此从不触发。指名对象须存在且 active;新断言的谓词仍须是函数谓词(与视图层
    // applyLinks 同一道门),指名链不再过冲突检测(是否共存由纠正方负责)。
    if (!additive && candidate.supersedes !== undefined) {
      for (const sid of candidate.supersedes) {
        const old = this.deps.store.get(sid)
        if (sid !== id && old !== null && old.status === 'active' && !supersedes.includes(sid)) supersedes.push(sid)
      }
    }

    const main: CuratorWriteRecord = {
      kind: 'write',
      ts,
      assertion: { id, core: candidate.core, text: candidate.text },
      contribution,
      provenance: [ref],
      extraction: { extractor: this.deps.extractor.name, confidence: candidate.confidence },
      score: { engine: this.deps.scorer.name, value: newScore },
      ...(contradicts.length > 0 ? { contradicts } : {}),
      ...(supersedes.length > 0 ? { supersedes } : {}),
    }

    // 证据加权降级(迭代 4,可选):被矛盾判定的证据不仅给挑战者记正支持,也给每个
    // 被攻击邻居记同一观测的负贡献(λ=−λ_attack_k,DEG 方向取负 = 支持语义;π 用
    // 邻族 π_k)。走 store 常规 write 路径 → 可加性/revoke/fold 不变量全部保持;
    // 同 provenance ref → 撤销挑战会话同时移除挑战者支持与现任降级(单测验证)。
    const demotions: CuratorWriteRecord[] = []
    if (this.deps.contradictionDemotion === true && scored.contradicts === true) {
      const signals = new Map((scored.attackSignals ?? []).map((sig) => [sig.id, sig]))
      for (const n of neighbors) {
        const sig = signals.get(n.id)
        if (sig === undefined) continue // 引擎未提供逐邻域信号(如 simple)→ 降级不生效
        const demotion = {
          ref,
          ts,
          extractor: this.deps.extractor.name,
          lambda: -sig.lambda,
          pi: sig.pi,
          obs: sig.obs,
        }
        demotions.push({
          kind: 'write',
          ts,
          assertion: { id: n.id, core: n.core, text: n.text },
          contribution: demotion,
          provenance: [ref],
          extraction: { extractor: this.deps.extractor.name, confidence: candidate.confidence },
          score: { engine: this.deps.scorer.name, value: this.deps.scorer.aggregate([...n.evidence, demotion]) },
        })
      }
    }

    return [main, ...demotions]
  }
}

function assertionId(core: AssertionCore): string {
  return `${core.schemaId}:${core.s}|${core.p}|${core.o}`
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}
