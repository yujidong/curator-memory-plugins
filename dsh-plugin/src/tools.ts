// curator 模型侧工具(dsh defineTool 注册)+ 用户命令复用的底层函数。
// 宿主模型按 curator skill 的提取协议自由提取,本层是服务端质量关卡 + 写入器
// (移植 zcode curator-server.mjs 的 ingest 校验链与治理工具):
//   - 结构校验(字段齐全、长度上限 s≤80/p≤80/o≤200/text≤500、confidence∈[0,1])
//   - CONTENT_DENYLIST(exp-21 A4 教训:harness 样板文本永不入记忆)
//   - 治理优先:墓碑命中先于近重判定拒绝(策略原因优先于簿记原因)
//   - 近重抑制:字符三元组 Jaccard ≥ 0.8(批内已收条目 + 进程内最近 N 条)
//   - 合法条目过同一 IngestPipeline(schemaId 'host@1',extractor 'host-model@1',
//     confidence 映射为证据权重 λ)——与采集管线同事件日志、同 provenance/压制/矛盾机制
// 工具调用经互斥串行(sqlite 同步写 + 提取器暂存槽,zcode chain 同义)。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineTool, type ParameterSchemaSpec, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { CuratorConfig } from './config.ts'
import { isDenyAllExternalPrivatePolicy } from './config.ts'
import type { EvidenceContribution, KGAssertion, AssertionCore } from './model.ts'
import { isFunctionalPredicate } from './model.ts'
import type { EvidenceMask } from './governance/evidence-mask.ts'
import { FailureRepairService } from './governance/failure-repair.ts'
import {
  assertionTombstoneKeys,
  assertionTombstoneKeysWithCorrections,
  idLikeTokens,
  literalTombstoneKeys,
  tombstoneKeySignificant,
} from './governance/tombstone.ts'
import { IngestPipeline } from './ingest/pipeline.ts'
import type { ExtractedAssertion, Extractor } from './ingest/extractor.ts'
import { renderMemoryBlock } from './retrieval/render.ts'
import { contentWords, rerankRecall } from './retrieval/rerank.ts'
import { trigramJaccard } from './scoring/lex.ts'
import type { NliBackend } from './scoring/nli.ts'
import type { ScorerBackend } from './scoring/types.ts'
import type { SqliteCuratorStore } from './store/sqlite-store.ts'

/**
 * 插件版本:v0.6(2026-11-19)从 package.json 读取——此前状态串硬编码 'v0.2.0',
 * 包版本到 0.5.3 时状态面板仍显示 v0.2.0(误导排查,误判部署陈旧)。
 */
const PLUGIN_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf8')) as {
      version?: unknown
    }
    return typeof pkg.version === 'string' ? pkg.version : 'unknown'
  } catch {
    return 'unknown'
  }
})()

// ---------------------------------------------------------------------------
// 依赖与运行时视图
// ---------------------------------------------------------------------------

/** 装配层暴露的引擎/sidecar 状态(curator_status 用) */
export interface CuratorRuntimeView {
  engineName(): string
  degraded(): boolean
  nliMode(): string
  nliState(): string
  nliUrl(): string
}

export interface CuratorToolDeps {
  store: SqliteCuratorStore
  mask: EvidenceMask
  runtime: CuratorRuntimeView
  /** NLI backend(热切换就绪后非 null;search 据此升级 NLI 重排) */
  nliBackend(): NliBackend | null
  /** 与 store 创建同一聚合缝(掩码剥离 + 当前引擎聚合) */
  aggregate: (evidence: readonly EvidenceContribution[]) => number
  config: CuratorConfig
  backupDirectory?: string
}

/** ToolRunContext 的最小形状(完整类型属宿主 @deepseek-ai/dsh-agent/dsh-tools;
 *  只取 provenance 所需面:agent.id = SessionId,agent.session.events = 会话日志,
 *  agent.session.header.cwd = 工作区(v0.6 project 自动标注来源)) */
export interface ToolExecLike {
  agent?: {
    id: string
    session?: {
      events?: ReadonlyArray<{ type: string; seq: number }>
      header?: { cwd?: string }
    }
  }
}

/** ctx 的最小形状(完整类型属宿主;对照 dsh-tools 注册面) */
export interface ToolsContextLike {
  tools: { register(tool: ToolDefinition): unknown }
}

// ---------------------------------------------------------------------------
// 常量(与 zcode 同值;变更记 DEVIATIONS)
// ---------------------------------------------------------------------------

/** exp-21 A4:harness 样板/注入块文本永不入记忆 */
export const CONTENT_DENYLIST = ['^Current runtime context', '^<system-reminder>', '^\\[curator memory\\]']

/** sanitizer 一行状态里"外部私有策略不可用"的说法(只报状态,不带路径/规则/hash) */
const SANITIZER_UNAVAILABLE =
  'PRIVATE POLICY UNAVAILABLE — deny-all, every ingest is dropped until CURATOR_PRIVATE_POLICY_PATH and ' +
  'CURATOR_PRIVATE_POLICY_SHA256 are set in the plugin process environment'

/** ingest 关卡参数(zcode 同源;batchMax 按预注册口径收紧为 8) */
export const INGEST = { batchMax: 8, lenS: 80, lenP: 80, lenO: 200, lenText: 500, dupOverlap: 0.8, recentN: 32 } as const

/** revoke_content 匹配/熔断参数(zcode v0.4,exp-40 D2) */
export const REVOKE_CONTENT = { jaccardMin: 0.25, maxListed: 20, maxTombstonePreview: 12, minKeySignificant: 3 } as const
export const REVOKE_FLOOR = { minCoverage: 0.4, minJaccard: 0.15 } as const
export const REVOKE_MAX_MATCHES = 25

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x))
const iso = (ts: number): string => new Date(ts).toISOString()
const refOf = (r: { sessionId: string; seq: number }): string => `${r.sessionId}#${r.seq}`
const lastTs = (a: KGAssertion): number =>
  a.evidence.length > 0 ? Math.max(...a.evidence.map((e) => e.ts ?? 0)) : a.updatedAt

/** cwd/显式串 → 工作区 slug(末段)。非法输入静默忽略(不拒批,理由见 ingest 注释) */
const projectSlug = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined
  const slug = raw.trim().split(/[\\/]+/).filter(Boolean).pop() ?? ''
  return /^[\w.-]{1,60}$/.test(slug) ? slug : undefined
}

// ---------------------------------------------------------------------------
// CuratorTooling —— 工具/命令共用的有状态操作集(每 apply 一个实例,测试直造)
// ---------------------------------------------------------------------------

/** needle 以完整字面量出现(前后都不是字母数字/下划线/点/连字符):"22" 不命中 "122","0.2.0" 不命中 "0.2.0-rc.2"。 */
function containsWholeWord(hay: string, needle: string): boolean {
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : hay[at - 1]
    const after = at + needle.length >= hay.length ? '' : hay[at + needle.length]
    if (!/[A-Za-z0-9_.-]/.test(before) && !/[A-Za-z0-9_.-]/.test(after)) return true
  }
  return false
}

interface HostEntry {
  s: string
  p: string
  o: string
  text: string
  confidence?: number
  turn?: number
  /** 显式纠正链:断言 id(整串或 >= 6 字符唯一前缀)或旧值字面量;见 resolveSupersedes */
  supersedes?: unknown
}

interface ContentMatch {
  a: KGAssertion
  hitWords: string[]
  coverage: number
  jaccard: number
  digitWords: number
  relatedReason?: string
}

interface RevokePlan {
  aborted: boolean
  matches: ContentMatch[]
  related: number
  targets: Array<{ sessionId: string; seq?: number }>
  affected: Array<{ id: string; before: string; after: string; lost: number; kept: number; scoreBefore: number; restored: boolean }>
  tombstoneKeys: string[]
  text: string
}

/** 一次性提取器:候选由工具校验后暂存,pipeline 原样取出(与种子提取同路径整合) */
class HostCandidateExtractor implements Extractor {
  readonly name = 'host-model@1'
  pending: ExtractedAssertion[] = []
  async extract(): Promise<ExtractedAssertion[]> {
    const out = this.pending
    this.pending = []
    return out
  }
}

export class CuratorTooling {
  private deps: CuratorToolDeps
  private extractor = new HostCandidateExtractor()
  private pipeline: IngestPipeline
  /** confidence → λ 的侧表(candidate id 为键;pipeline 重建 candidate 时不带 confidence) */
  private confById = new Map<string, number>()
  private hostSeq = new Map<string, number>()
  private recentIngested: Array<{ text: string; label: string }> = []
  private failureRepairService: FailureRepairService
  readonly hostCounters = { accepted: 0, rejected: 0, dups: 0, tombstoned: 0 }
  /** 工具调用互斥(提取器暂存槽与 sqlite 写入的串行化,zcode chain 同义) */
  private chain: Promise<void> = Promise.resolve()

  constructor(deps: CuratorToolDeps) {
    this.deps = deps
    this.failureRepairService = new FailureRepairService({
      store: deps.store,
      mask: deps.mask,
      aggregate: deps.aggregate,
      backupDirectory: deps.backupDirectory,
    })
    const tooling = this
    // 宿主提取的证据权重:λ = clamp01(confidence)(固定映射,不过 NLI——
    // 模型对自己刚写下的事实的自评;aggregate 与 store 同缝,语义一致)
    const hostScorer: ScorerBackend = {
      name: 'simple',
      async observe(obs) {
        const c = clamp01(Number(tooling.confById.get(obs.candidate?.id ?? '') ?? 0.9))
        return { lambda: c, pi: 1, obs: c }
      },
      aggregate: (ev) => deps.aggregate(ev),
    }
    this.pipeline = new IngestPipeline({
      store: deps.store,
      scorer: hostScorer,
      extractor: this.extractor,
      sanitizer: {
        pathDenylist: deps.config.sanitizer.pathDenylist,
        contentDenylist: [...deps.config.sanitizer.contentDenylist, ...CONTENT_DENYLIST],
      },
      provenanceEnabled: deps.config.provenance.enabled,
      contradictionThreshold: deps.config.scoring.contradictionThreshold,
      governance: {
        tombstones: true,
        functionalPredicates: deps.config.governance.functionalPredicates,
        correctionPairs: deps.config.governance.correctionPairs ?? [],
      }, // 宿主路径墓碑强制生效;A8 谓词白名单与 v0.6.2 pair 配置同源
    })
  }

  private async serialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.chain
    let release!: () => void
    this.chain = new Promise<void>((r) => {
      release = r
    })
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  // ---- curator_ingest ----

  /** 缺省 provenance 会话键:调用方不知 sessionId 且宿主未给 agent 上下文时按工作日分组(zcode 同义) */
  private defaultHostSessionId(): string {
    return `host-${new Date().toISOString().slice(0, 10)}`
  }

  /**
   * 当前 turn 的 user message 日志 seq(provenance 指向会话日志,与采集管线的
   * ref 同坐标系)。取不到(agent 上下文缺失/尚无 user/message)返回 null 由调用方回退。
   */
  private currentTurnSeq(exec: ToolExecLike | undefined): number | null {
    const events = exec?.agent?.session?.events
    if (events === undefined) return null
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === 'user/message') return events[i].seq
    }
    return null
  }

  /** 单调 per-session seq,首次从 store 视图取种子(重启不复用序号) */
  private nextHostSeq(sessionId: string): number {
    if (!this.hostSeq.has(sessionId)) {
      let max = 0
      for (const a of this.deps.store.list())
        for (const e of a.evidence)
          if (e.ref?.sessionId === sessionId && Number.isInteger(e.ref?.seq)) max = Math.max(max, e.ref.seq)
      this.hostSeq.set(sessionId, max)
    }
    const n = (this.hostSeq.get(sessionId) ?? 0) + 1
    this.hostSeq.set(sessionId, n)
    return n
  }

  private rejectHostAssertion(a: unknown): string | null {
    if (typeof a !== 'object' || a === null || Array.isArray(a)) return 'entry must be an object'
    const entry = a as Record<string, unknown>
    for (const f of ['s', 'p', 'o', 'text']) {
      const v = entry[f]
      if (typeof v !== 'string' || v.trim().length === 0) return `missing field: ${f}`
    }
    const e = entry as unknown as HostEntry
    if (e.s.trim().length > INGEST.lenS) return `s too long: ${e.s.trim().length} > ${INGEST.lenS}`
    if (e.p.trim().length > INGEST.lenP) return `p too long: ${e.p.trim().length} > ${INGEST.lenP}`
    if (e.o.trim().length > INGEST.lenO) return `o too long: ${e.o.trim().length} > ${INGEST.lenO}`
    if (e.text.trim().length > INGEST.lenText) return `text too long: ${e.text.trim().length} > ${INGEST.lenText}`
    const c = e.confidence ?? 0.9
    if (typeof c !== 'number' || !Number.isFinite(c) || c < 0 || c > 1) return 'confidence must be a number in [0,1]'
    if (e.turn !== undefined && (!Number.isInteger(e.turn) || e.turn < 0)) return 'turn must be a non-negative integer'
    for (const pattern of CONTENT_DENYLIST)
      if (new RegExp(pattern, 'i').test(e.text)) return `boilerplate-denylist: /${pattern}/`
    return null
  }

  /**
   * 显式纠正链的解析(2026-12-12):每一项是断言 id(整串或 >= 6 字符的唯一前缀),或一个完整出现在
   * 某条 active 断言**对象**里的字面量(注入行里那个过时的值,如 "0.2.1-rc.5")。任何一项解析不到就
   * 整条拒绝并说明原因——"纠正了却没接上"正是这条链要修的失效(exp-39:14/14 自纠正零链接;
   * 两个日用库 0 次压制/撤销)。仅单值谓词可取代:多值事实并存,永不被替换。
   */
  private resolveSupersedes(raw: unknown, p: string, selfId: string, store: SqliteCuratorStore): { ids: string[]; error: string | null } {
    if (raw === undefined || raw === null) return { ids: [], error: null }
    if (!Array.isArray(raw) || raw.length === 0)
      return { ids: [], error: 'supersedes must be a non-empty array of assertion ids or stale values' }
    if (!isFunctionalPredicate(p, this.deps.config.governance.functionalPredicates))
      return { ids: [], error: 'supersedes needs a single-valued predicate (e.g. USES_*, VERSION, RUNS_ON, PORT); multi-valued facts coexist and are never replaced' }
    const active = store.list().filter((a) => a.status === 'active' && a.id !== selfId)
    const ids: string[] = []
    for (const item of raw) {
      const key = typeof item === 'string' ? item.trim() : ''
      if (key.length < 3) return { ids: [], error: 'supersedes: every entry must be a string of at least 3 characters' }
      const byId = active.filter((a) => a.id === key || (key.length >= 6 && a.id.startsWith(key)))
      if (byId.length > 1) return { ids: [], error: `supersedes: "${key}" is an ambiguous id prefix (${byId.length} assertions)` }
      const hits = byId.length === 1 ? byId : active.filter((a) => containsWholeWord(String(a.core.o), key))
      if (hits.length === 0)
        return { ids: [], error: `supersedes: "${key}" matches no active assertion by id prefix, nor a value in any assertion object` }
      for (const h of hits) if (!ids.includes(h.id)) ids.push(h.id)
    }
    return { ids, error: null }
  }

  async ingest(args: { assertions?: unknown; sessionId?: unknown; project?: unknown }, exec?: ToolExecLike): Promise<string> {
    return this.serialized(async () => {
      const raw = args.assertions
      if (!Array.isArray(raw) || raw.length === 0)
        throw new Error('assertions must be a non-empty array of {s, p, o, text, confidence?, turn?}')
      if (raw.length > INGEST.batchMax)
        throw new Error(`batch too large: ${raw.length} > ${INGEST.batchMax} — split into multiple calls of <= ${INGEST.batchMax}`)
      // v0.6 project 标注(A9 同步 zcode):cwd 末段 slug,per-call 应用到全批;
      // slug 校验失败静默忽略(不拒批)。注入按 project 精确分层优先于词面。
      // v0.6(2026-11-19)修复:此前 schema 未声明 project 参数、也不从 exec 取 cwd,
      // 实测 65/65 断言 project=null——A9 的 dsh 侧 project 分层完全空转。
      const projectTag = projectSlug(args.project) ?? projectSlug(exec?.agent?.session?.header?.cwd)
      // provenance 会话键:真实会话优先(exec.agent.id,exp-41 pilot 修复——模型自报的
      // sessionId 实测是 cwd 派生串,撤销/审计全部指错);args.sessionId 仅作宿主无
      // agent 上下文时的兜底,再退日期分组。
      const realSid = exec?.agent?.id
      const sessionId =
        typeof realSid === 'string' && realSid.length > 0
          ? realSid
          : typeof args.sessionId === 'string' && args.sessionId.trim().length > 0
            ? args.sessionId.trim()
            : this.defaultHostSessionId()
      // seq:当前 turn 的 user message 日志 seq(同采集管线坐标系);取不到回退
      // 模型显式 turn,再退 per-session 自增。
      const turnSeq = this.currentTurnSeq(exec)
      const store = this.deps.store

      const accepted: Array<{ index: number; id: string; ref: string; confidence: number; links: number }> = []
      const rejected: Array<{ index: number; reason: string }> = []
      const batchTexts: Array<{ text: string; label: string }> = []
      let dups = 0
      let tombstoned = 0

      for (let i = 0; i < raw.length; i++) {
        const reason = this.rejectHostAssertion(raw[i])
        if (reason !== null) {
          rejected.push({ index: i, reason })
          continue
        }
        const a = raw[i] as HostEntry
        const s = a.s.trim()
        const p = a.p.trim()
        const o = a.o.trim()
        const text = a.text.trim()
        const confidence = clamp01(Number(a.confidence ?? 0.9))
        const core: AssertionCore = { s, p, o, schemaId: 'host@1', ...(projectTag ? { project: projectTag } : {}) }

        // 治理优先于簿记:墓碑是策略,近重是噪声控制——同文本重提也报策略原因
        const hit = assertionTombstoneKeysWithCorrections(core, text, this.deps.config.governance.correctionPairs ?? [])
          .find((k) => store.isTombstoned(k))
        if (hit !== undefined) {
          tombstoned++
          rejected.push({ index: i, reason: `tombstoned: content matches key ${hit}` })
          continue
        }

        const id = `${core.schemaId}:${s}|${p}|${o}`
        const links = this.resolveSupersedes(a.supersedes, p, id, store)
        if (links.error !== null) {
          rejected.push({ index: i, reason: links.error })
          continue
        }

        // 近重抑制:先对批内已收条目(报告指向批内下标),再对进程内最近 N 条。
        // 带有效取代链的条目不算重复:它是"把已存在的这条接上它取代的旧值"的链接请求
        //(先不带 supersedes 收下、事后补链重发,否则永远接不上)。
        const dup = links.ids.length > 0 ? undefined :
          [...batchTexts, ...this.recentIngested]
            .map((r) => ({ ...r, j: trigramJaccard(text, r.text) }))
            .find((r) => r.j >= INGEST.dupOverlap)
        if (dup !== undefined) {
          dups++
          rejected.push({ index: i, reason: `duplicate of ${dup.label} (trigram overlap ${dup.j.toFixed(2)})` })
          continue
        }

        const seq = turnSeq ?? (Number.isInteger(a.turn) ? (a.turn as number) : this.nextHostSeq(sessionId))
        let records
        try {
          this.confById.set(id, confidence)
          this.extractor.pending = [{ core, text, confidence, ...(links.ids.length > 0 ? { supersedes: links.ids } : {}) }]
          records = await this.pipeline.ingest({ sessionId, seq, role: 'assistant', text })
        } catch (error) {
          rejected.push({ index: i, reason: `ingest failed: ${errMsg(error)}` })
          continue
        } finally {
          this.confById.delete(id)
          this.extractor.pending = []
        }
        if (records.length === 0) {
          // 预检(墓碑/样板文)已过却被管线丢弃:外部私有策略不可用(全拒),或命中了路径/内容规则。
          // 只报类别——命中的规则(私有路径词、内容正则)不回显进会话。
          rejected.push({ index: i, reason: this.sanitizerDropReason() })
          continue
        }
        const ref = `${sessionId}#${seq}`
        accepted.push({ index: i, id: records[0].assertion.id, ref, confidence, links: records[0].supersedes?.length ?? 0 })
        batchTexts.push({ text, label: `#${i}` })
        this.recentIngested.push({ text, label: ref })
        if (this.recentIngested.length > INGEST.recentN) this.recentIngested.shift()
      }

      this.hostCounters.accepted += accepted.length
      this.hostCounters.rejected += rejected.length
      this.hostCounters.dups += dups
      this.hostCounters.tombstoned += tombstoned

      const lines = [
        `ingest_assertions: accepted=${accepted.length} rejected=${rejected.length} dups=${dups} tombstoned=${tombstoned} (session=${sessionId})`,
        ...accepted.map((x) => `  ok      [${x.index}] ${x.id}  ref=${x.ref}  conf=${x.confidence.toFixed(2)}${x.links > 0 ? `  supersedes=${x.links}` : ''}`),
        ...rejected.map((x) => `  reject  [${x.index}] ${x.reason}`),
      ]
      if (rejected.length > 0)
        lines.push('index = position in your assertions array; fix the rejected entries and re-send only those.')
      if (accepted.length > 0)
        lines.push(`stored ${accepted.length} assertion(s) — recall via curator_search, audit via curator_audit.`)
      return lines.join('\n')
    })
  }

  // ---- curator_search ----

  async search(args: { query?: unknown; k?: unknown }): Promise<string> {
    const query = String(args.query ?? '')
    const k = Number.isInteger(args.k) && (args.k as number) > 0 ? (args.k as number) : this.deps.config.inject.topK
    if (query.trim().length === 0) throw new Error('query must be non-empty')
    const store = this.deps.store

    const backend = this.deps.nliBackend()
    let assertions: KGAssertion[]
    let stage = 'fts (simple)'
    if (backend !== null) {
      const res = await rerankRecall(query, store, backend, { topK: k, minRelevance: 0 })
      assertions = res.assertions
      stage = `${res.stage} (nli-rerank, candidates=${res.candidates})`
    } else {
      // lite:整段短语 FTS 先行,0 命中退内容词 OR(text + s/p/o 覆盖度排序,exp-40 D1)
      const direct = store.search(query, k)
      if (direct.length > 0) assertions = direct
      else {
        const fb = this.liteSearchFallback(query, k)
        assertions = fb.assertions
        stage = fb.stage
      }
    }
    const engine = this.deps.runtime.engineName()
    if (assertions.length === 0) {
      return (
        `[curator memory] no recall for this query (engine=${engine}, stage=${stage}). ` +
        (backend === null
          ? 'Lite mode tried whole-phrase trigram FTS and a content-word OR fallback over assertion text and s/p/o core fields — neither recalled. Try more distinctive keywords.'
          : '')
      )
    }
    const block = renderMemoryBlock(assertions, {
      maxTokens: this.deps.config.inject.maxTokens,
      renderMode: 'weighted',
      ref: (sid, seq) => `${sid.slice(0, 12)}#${seq}`,
    })
    const detail = assertions.map((a, i) => renderDetail(a, i)).join('\n')
    return `${block}\n--- detail (k=${k}, engine=${engine}, stage=${stage}) ---\n${detail}`
  }

  /** 内容词 OR 兜底(model-free;text 走 store 自身 FTS,s/p/o 走子串) */
  private liteSearchFallback(query: string, k: number): { assertions: KGAssertion[]; stage: string } {
    const store = this.deps.store
    const words = contentWords(query)
    if (words.length === 0) return { assertions: [], stage: 'fts (simple)' }
    const longWords = new Set(words.filter((w) => Array.from(w).length >= 3))
    const ftsByWord = new Map<string, Set<string>>()
    for (const w of longWords) ftsByWord.set(w, new Set(store.search(w, 1024).map((a) => a.id)))
    const hits: Array<{ a: KGAssertion; coverage: number }> = []
    for (const a of store.list()) {
      if (a.status !== 'active' && a.status !== 'superseded') continue
      const textLC = a.text.toLowerCase()
      const coreLC = `${a.core.s} ${a.core.p} ${a.core.o}`.toLowerCase()
      let n = 0
      for (const w of words) {
        if (longWords.has(w)) {
          if (ftsByWord.get(w)?.has(a.id) === true || coreLC.includes(w)) n++
        } else if (textLC.includes(w) || coreLC.includes(w)) n++
      }
      if (n > 0) hits.push({ a, coverage: n / words.length })
    }
    if (hits.length === 0) return { assertions: [], stage: 'fallback (content-word OR, text + s/p/o)' }
    hits.sort(
      (x, y) =>
        y.coverage - x.coverage ||
        this.deps.aggregate(y.a.evidence) - this.deps.aggregate(x.a.evidence) ||
        (x.a.id < y.a.id ? -1 : 1),
    )
    return {
      assertions: hits.slice(0, k).map(({ a }) => ({ ...a, score: this.deps.aggregate(a.evidence) })),
      stage: `fallback (content-word OR, text + s/p/o, ${hits.length} candidate(s))`,
    }
  }

  // ---- curator_audit ----

  audit(subject: string): string {
    const needle = subject.trim().toLowerCase()
    if (needle.length === 0) throw new Error('subject must be non-empty')
    const store = this.deps.store
    const matches = store
      .list()
      .filter((a) =>
        [a.id, a.text, a.core.s, a.core.p, a.core.o].some((v) => String(v).toLowerCase().includes(needle)),
      )
    const tombstoneHits = store.tombstones().filter((t) => t.key.toLowerCase().includes(needle))
    const revokes = store
      .log()
      .filter(
        (r) => r.kind === 'revoke' && String(r.target.sessionId).toLowerCase().includes(needle.replace(/#.*$/, '')),
      )
    const maskedHits = this.deps.mask
      .records()
      .filter(
        (r) =>
          String(r.assertion_id).toLowerCase().includes(needle) ||
          String(r.session_id ?? '').toLowerCase().includes(needle) ||
          String(r.reason).toLowerCase().includes(needle),
      )

    if (matches.length === 0 && tombstoneHits.length === 0 && revokes.length === 0 && maskedHits.length === 0) {
      return `audit "${subject}": no matching assertions, tombstones or revoke records.`
    }
    const out = [
      `audit "${subject}" — ${matches.length} assertion(s), ${tombstoneHits.length} tombstone(s), ${revokes.length} revoke record(s), ${maskedHits.length} assertion-scoped evidence removal(s)`,
    ]
    for (const a of matches) {
      out.push(`\n== ${a.id}`)
      out.push(`  text:     ${a.text}`)
      out.push(`  core:     (${a.core.s} | ${a.core.p} | ${a.core.o})  [${a.core.schemaId}]`)
      out.push(`  status:   ${a.status}  score=${a.score.toFixed(2)}  created=${iso(a.createdAt)} updated=${iso(a.updatedAt)}`)
      out.push(`  links:    supersedes=[${a.supersedes.join(',') || '-'}] contradicts=[${a.contradicts.join(',') || '-'}]`)
      out.push(`  evidence: ${a.evidence.length} contribution(s)`)
      for (const e of a.evidence) {
        const q = e.ref.quote ? ` quote="${e.ref.quote.slice(0, 120)}"` : ''
        out.push(
          `    - ${refOf(e.ref)} [${e.ref.role}] ${iso(e.ts)} extractor=${e.extractor} lambda=${e.lambda.toFixed(2)} pi=${e.pi.toFixed(2)} obs=${e.obs.toFixed(2)}${q}`,
        )
      }
    }
    for (const t of tombstoneHits) out.push(`\ntombstone: ${t.key} (since ${iso(t.createdAt)}) reason=${t.reason}`)
    for (const r of revokes) {
      if (r.kind !== 'revoke') continue
      out.push(`\nrevoke: session=${r.target.sessionId} seq=${r.target.seq ?? '*'} affected=[${r.affected.join(',')}] at ${iso(r.ts)}`)
    }
    for (const r of maskedHits)
      out.push(
        `\nrevoke (assertion-scoped): ${r.session_id ?? '?'}#${r.seq ?? '*'} evidence of ${r.assertion_id} removed at ${iso(r.created_at)} reason=${r.reason}`,
      )
    return out.join('\n')
  }

  // ---- 按来源撤销(/curator revoke 命令用;整 turn 语义,store.revoke) ----

  revokeSource(sessionId: string, turns?: number | [number, number]): string {
    if (sessionId.length === 0) throw new Error('sessionId must be non-empty')
    let seqs: number[] | null = null
    if (Number.isInteger(turns)) seqs = [turns as number]
    else if (Array.isArray(turns) && turns.length === 2 && turns.every(Number.isInteger)) {
      const [a, b] = turns
      seqs = []
      for (let s = Math.min(a, b); s <= Math.max(a, b); s++) seqs.push(s)
    } else if (turns !== undefined) {
      throw new Error('turns must be an integer or [start, end]')
    }
    const targets = seqs ?? [undefined]
    const lines: string[] = []
    const affectedTotal = new Set<string>()
    for (const seq of targets) {
      const rec = this.deps.store.revoke({ sessionId, ...(seq !== undefined ? { seq } : {}) })
      rec.affected.forEach((id) => affectedTotal.add(id))
      lines.push(`revoke session=${sessionId} seq=${rec.target.seq ?? '*'} -> affected ${rec.affected.length}: [${rec.affected.join(',') || '-'}]`)
    }
    lines.push(`total assertions touched: ${affectedTotal.size}`)
    return lines.join('\n')
  }

  // ---- curator_revoke_content(值锚定 + dry-run→confirm 两步 + maxMatches 熔断) ----

  /** 已完成 dry-run 的查询(原样字符串)——confirm 执行的前置门禁 */
  private dryRunDone = new Set<string>()

  async revokeContent(args: {
    query?: unknown
    confirm?: unknown
    dryRun?: unknown
    includeRelated?: unknown
    allowOverMax?: unknown
  }): Promise<string> {
    const query = String(args.query ?? '').trim()
    if (query.length === 0) throw new Error('query must be non-empty')
    const confirmed = args.confirm === true
    const dryRun = args.dryRun === undefined ? true : args.dryRun === true
    // 协议强制(exp-41 pilot:小模型反复同时传 dryRun=true+confirm=true 撞墙 5 次——
    // 错误消息必须给出下一步的确切调用形状,不能只讲规则):
    //   分支 1:confirm=true 且 dryRun 仍 true(显式或默认)= 形状错误,什么都没发生;
    //   分支 2:confirm=true + dryRun=false 但该查询没有 dry-run 记录 = 跳过计划确认;
    //   分支 3:dryRun=false 无 confirm = 未经确认执行。
    const execShape = `{query: ${JSON.stringify(query)}, confirm: true, dryRun: false}`
    if (confirmed && dryRun)
      throw new Error(
        (args.dryRun === true
          ? 'You passed BOTH dryRun=true and confirm=true — these flags contradict; this call did nothing (no plan, no execution). '
          : 'You passed confirm=true but left dryRun at its default true — this call did nothing (no plan returned, nothing executed). ') +
          `Next step: to EXECUTE the revocation, call again with exactly ${execShape} (dryRun must be false). ` +
          `If you have not seen a plan yet, first call with just {query: ${JSON.stringify(query)}} and present the returned plan to the user.`,
      )
    if (!confirmed && !dryRun)
      throw new Error(
        'refusing to execute unconfirmed: dryRun=false requires confirm=true. ' +
          `If the user already confirmed the plan, call with exactly ${execShape}; ` +
          `otherwise first call with just {query: ${JSON.stringify(query)}} (dryRun defaults to true) and present the plan.`,
      )
    if (confirmed && !this.dryRunDone.has(query))
      throw new Error(
        'refusing to execute: no dry-run plan was ever produced for this exact query in this process — the two-step protocol is mandatory. ' +
          `Next step: call with just {query: ${JSON.stringify(query)}} (dryRun defaults to true), present the returned plan to the user, ` +
          `and only after their explicit confirmation call ${execShape}.`,
      )

    const plan = this.buildRevokeContentPlan(query, args.includeRelated === true, args.allowOverMax === true)
    if (plan.aborted) {
      this.dryRunDone.add(query) // 中止计划也是已出示的计划(allowOverMax 路径依赖)
      if (dryRun) return plan.text
      throw new Error(plan.text + '\nrefusing to execute: narrow the query or pass allowOverMax=true.')
    }
    if (dryRun) {
      this.dryRunDone.add(query)
      return plan.text
    }

    // 执行(断言级):命中断言的证据条目记入掩码侧表,一趟应用到视图(同库同事务);
    // 匹配先于任何变更完成。随后只对查询字面量落墓碑(重提永拒),不从命中核心扩写。
    const reason = `revoke-content: ${query}`.slice(0, 160)
    const now = Date.now()
    const store = this.deps.store
    for (const m of plan.matches) {
      const a = store.get(m.a.id)
      if (a !== null && a.evidence.length > 0) this.deps.mask.record(a, reason, now)
    }
    this.deps.mask.apply(reason, now, this.deps.aggregate)
    const added: string[] = []
    const existed: string[] = []
    for (const k of plan.tombstoneKeys) (store.addTombstone(k, reason) ? added : existed).push(k)

    let suppressedN = 0
    let restoredN = 0
    const effectLines: string[] = []
    for (const f of plan.affected) {
      const a = store.get(f.id)
      const after = a ? a.status : 'revoked'
      const evAfter = a ? a.evidence.length : 0
      const restoredNow = f.before === 'superseded' && after === 'active'
      if (after === 'revoked') suppressedN++
      else if (restoredNow) restoredN++
      effectLines.push(
        `  - ${f.id}: ${f.before} -> ${after}${restoredNow ? ' [restored]' : ''} ` +
          `(evidence ${f.lost + f.kept} -> ${evAfter}${a ? `, score ${f.scoreBefore.toFixed(2)} -> ${a.score.toFixed(2)}` : ''})`,
      )
    }

    const sessions = new Set(plan.targets.map((t) => t.sessionId))
    const lines = [`revoke_content executed for "${query}" (confirmed, assertion-scoped)`]
    lines.push(
      plan.matches.length > 0
        ? `evidence removed from ${plan.matches.length} matched assertion(s) (sources span ${sessions.size} session(s), ${plan.targets.length} turn(s) — turns themselves NOT revoked):`
        : 'no matched assertion to revoke (nothing matched this content)',
    )
    lines.push(...(effectLines.length > 0 ? effectLines : ['  -']))
    lines.push(`assertions: suppressed=${suppressedN} restored=${restoredN} (${plan.affected.length} affected; turn-mates untouched by design)`)
    if (plan.related > 0)
      lines.push(
        `related (not revoked): ${plan.related} assertion(s) left intact — subject-word/below-floor matches ` +
          '(likely the current truth or noise; re-run with includeRelated=true to revoke subject-word matches too)',
      )
    lines.push(
      `tombstone placed on "${query}" (reason=${reason}): ${added.length} key(s) added` +
        (existed.length > 0 ? `, ${existed.length} already present` : ''),
    )
    lines.push(`  ${added.join(', ') || '-'}`)
    lines.push(
      plan.matches.length > 0
        ? 'matched evidence was removed; future content matching the deletion literal is refused (verify with curator_search / curator_audit).'
        : 'no assertion had matched — only the tombstone was placed; future submission of this content will be refused.',
    )
    return lines.join('\n')
  }

  /** 内容匹配:内容词 FTS(text)+ s/p/o 子串 + 三元组 Jaccard 兜底(同 lite 搜索的词面腿,无模型) */
  private matchAssertionsByContent(query: string): { words: string[]; matches: ContentMatch[] } {
    const q = query.trim()
    const store = this.deps.store
    const words = contentWords(q)
    const longWords = new Set(words.filter((w) => Array.from(w).length >= 3))
    const ftsByWord = new Map<string, Set<string>>()
    for (const w of longWords) ftsByWord.set(w, new Set(store.search(w, 1024).map((a) => a.id)))
    const matches: ContentMatch[] = []
    for (const a of store.list()) {
      if (a.status !== 'active' && a.status !== 'superseded') continue
      if (a.evidence.length === 0) continue
      const textLC = a.text.toLowerCase()
      const coreLC = `${a.core.s} ${a.core.p} ${a.core.o}`.toLowerCase()
      const hitWords = words.filter((w) =>
        longWords.has(w) ? ftsByWord.get(w)?.has(a.id) === true || coreLC.includes(w) : textLC.includes(w) || coreLC.includes(w),
      )
      const jaccard = Math.max(trigramJaccard(q, a.text), trigramJaccard(q, `${a.core.s} ${a.core.p} ${a.core.o}`))
      if (hitWords.length === 0 && jaccard < REVOKE_CONTENT.jaccardMin) continue
      matches.push({
        a,
        hitWords,
        coverage: words.length > 0 ? hitWords.length / words.length : 0,
        jaccard,
        digitWords: hitWords.filter((w) => /\d/.test(w)).length,
      })
    }
    // 含数字词命中(端口/版本/id)是词面匹配最强的"就是它"信号——排最前
    matches.sort(
      (x, y) =>
        y.digitWords - x.digitWords ||
        y.coverage - x.coverage ||
        y.jaccard - x.jaccard ||
        y.a.score - x.a.score ||
        (x.a.id < y.a.id ? -1 : 1),
    )
    return { words, matches }
  }

  private buildRevokeContentPlan(query: string, includeRelated: boolean, allowOverMax: boolean): RevokePlan {
    const { words, matches } = this.matchAssertionsByContent(query)
    // 分区(zcode v0.4):
    //   1. 值锚定:有锚时,携带锚(整字面量/引号短语)的命中进自动撤销集——锚携带者
    //      正是用户指名之物,豁免相关性地板;其余 → related-anchor;
    //   2. 相关性地板:coverage 与 jaccard 双低的非携带命中是词面噪声 → related-floor,
    //      永不撤销(includeRelated 也不捞——它捞的是内容,不是噪声);
    //   3. 值模糊(无锚):默认什么都不自动撤销(exp-40 E7 曾因此误删唯一正确值)。
    const anchors = anchorTokens(query)
    const anchored = anchorsPresent(anchors)
    const floorRelated: ContentMatch[] = []
    const related: ContentMatch[] = []
    const revokeMatches: ContentMatch[] = []
    for (const m of matches) {
      if (anchored && carriesAnchor(m.a, anchors)) {
        revokeMatches.push(m)
        continue
      }
      if (m.coverage < REVOKE_FLOOR.minCoverage && m.jaccard < REVOKE_FLOOR.minJaccard) {
        m.relatedReason = `below relevance floor (coverage<${REVOKE_FLOOR.minCoverage} and jaccard<${REVOKE_FLOOR.minJaccard}) — lexical noise, never revoked`
        floorRelated.push(m)
        continue
      }
      m.relatedReason = anchored
        ? 'matched on subject words only — carries no query value; likely a different (current) value'
        : 'value-ambiguous query: no value-like literal to anchor on'
      related.push(m)
    }
    // 纠正保护(2026-12-12):一条 active 断言如果取代了自动撤销集里的另一条,它是对被指名的旧值的纠正
    //(文本里引用了旧值才被值锚定命中)。遗忘旧值不能连带删掉纠正——那会让正确的值从记忆里消失。
    // 它进 related(默认不动);includeRelated=true 仍然是操作者的显式意图,会把它拉进来。
    const revokeIds = new Set(revokeMatches.map((m) => m.a.id))
    for (let i = revokeMatches.length - 1; i >= 0; i--) {
      const m = revokeMatches[i]
      if (m.a.status === 'active' && m.a.supersedes.some((id) => id !== m.a.id && revokeIds.has(id))) {
        m.relatedReason = `correction of a matched stale fact (supersedes ${m.a.supersedes.filter((id) => revokeIds.has(id)).join(', ')}) — carries the current value`
        related.push(m)
        revokeMatches.splice(i, 1)
      }
    }
    let pulled = 0
    if (includeRelated && related.length > 0) {
      pulled = related.length
      revokeMatches.push(...related)
      related.length = 0
    }

    // maxMatches 熔断:自动撤销集超限的计划是病态的(exp-40 E1: 284)——带收窄指引中止
    if (revokeMatches.length > REVOKE_MAX_MATCHES && !allowOverMax) {
      const lines = [
        `revoke_content plan for "${query}" — PLAN ABORTED, nothing changed`,
        `matcher: content words [${words.join(', ') || '-'}] -> ${matches.length} assertion(s) matched; ` +
          `${revokeMatches.length} would be auto-revoked > maxMatches=${REVOKE_MAX_MATCHES}`,
        'This looks like an over-broad query. Narrow it:',
        '  - include the exact value from the stale claim ("forget the claim that mem0 scored 5/10", a quoted phrase,',
        '    or the distinctive literal itself), or',
        `  - pass allowOverMax=true ONLY if the user really means all ${revokeMatches.length} matched assertions.`,
        `related kept regardless: ${floorRelated.length + related.length} (below floor: ${floorRelated.length}).`,
      ]
      return { aborted: true, matches: revokeMatches, related: related.length + floorRelated.length, targets: [], affected: [], tombstoneKeys: [], text: lines.join('\n') }
    }

    const affected = this.predictAssertionScoped(revokeMatches)
    const suppressed = affected.filter((f) => f.after === 'revoked')
    const restored = affected.filter((f) => f.restored)
    const targets = matchedSourceTargets(revokeMatches)
    const sessions = new Set(targets.map((t) => t.sessionId))

    // 墓碑 key + 卫生:归一化负载有效字符 <3 的过泛 key 丢弃(防误伤未来内容),
    // 预览封顶 maxTombstonePreview 并附总数
    // 删除策略只来自操作者显式字面量。命中断言可能同时携带旧值与更正值,
    // 不得把它的 object/tri 扩写成新墓碑(41-R corrected-value collateral)。
    const allKeys = new Set(literalTombstoneKeys(query))
    const droppedKeys = [...allKeys].filter((k) => !tombstoneKeySignificant(k, REVOKE_CONTENT.minKeySignificant))
    for (const k of droppedKeys) allKeys.delete(k)
    const tKeys = [...allKeys].sort()
    const tPreview = tKeys.slice(0, REVOKE_CONTENT.maxTombstonePreview)

    // 表头把"匹配"与"将撤销"分开写(exp-41 第三轮 pilot:模型把 matched 总数误读为
    // 撤销范围)——执行只触碰 auto-revoke 集合,related 默认永不动。
    const relatedTotal = related.length + floorRelated.length
    const lines = [
      `revoke_content plan for "${query}" — DRY RUN, nothing changed`,
      `matcher: content words [${words.join(', ') || '-'}] -> ${matches.length} assertion(s) matched ` +
        `(${matches.filter((m) => m.a.status === 'active').length} active, ${matches.filter((m) => m.a.status === 'superseded').length} superseded); ` +
        `auto-revoke set = ${revokeMatches.length} (listed below — execution touches ONLY these), related = ${relatedTotal} (never revoked by default)`,
      'scope: assertion — only the listed assertions\' evidence entries are removed; assertions sharing their ' +
        '(session, turn) sources keep their own evidence (turn-mates survive; whole-turn revoke remains /curator revoke)',
    ]
    if (anchored) {
      const tail =
        pulled > 0
          ? `; ${pulled} related pulled in by includeRelated=true -> revoked as well`
          : related.length > 0
            ? `; ${related.length} related left alone (pass includeRelated=true to include them)`
            : '; no related (subject-word-only) matches'
      lines.push(
        `value-anchored on [${[...anchors.literals, ...anchors.phrases.filter((p) => !anchors.literals.includes(p)).map((p) => `"${p}"`)].join(', ')}] (whole literals, never character subsets): ` +
          `${revokeMatches.length} assertion(s) carry a query value -> auto-revoke${tail}`,
      )
    } else {
      lines.push(
        'value-ambiguous: no value-like literal (digit run, id-like token, or quoted phrase) in the query — ' +
          'NOTHING is auto-revoked by default; every above-floor match is listed as related',
      )
      lines.push('  re-query with the exact value from the stale claim ("forget the claim that X scored 5/10"), or pass includeRelated=true to revoke ALL matches')
    }
    revokeMatches.forEach((m, i) => {
      lines.push(`  ${i + 1}. [${m.a.status}] ${m.a.id}  score=${m.a.score.toFixed(2)}  evidence=${m.a.evidence.length}`)
      lines.push(`     text: ${m.a.text}`)
      lines.push(
        `     matched by: words [${m.hitWords.join(', ') || '-'}] coverage=${m.coverage.toFixed(2)} jaccard=${m.jaccard.toFixed(2)}` +
          (m.digitWords > 0 ? ' — digit-bearing word hit (strong signal)' : ''),
      )
      lines.push(`     sources: ${m.a.evidence.map((e) => refOf(e.ref)).join(', ')}`)
    })
    if (revokeMatches.length === 0)
      lines.push(
        matches.length === 0
          ? '  (no assertion matched — execution would only place the tombstone)'
          : `  (no matched assertion is auto-revoked — ${matches.length} related left alone; execution would only place the tombstone)`,
      )
    const relatedAll = [...related, ...floorRelated]
    if (relatedAll.length > 0) {
      lines.push(
        `related assertions — NOT revoked by default (${related.length} subject/value-ambiguous, ${floorRelated.length} below relevance floor):`,
      )
      relatedAll.slice(0, REVOKE_CONTENT.maxListed).forEach((m, i) => {
        lines.push(`  ${i + 1}. [${m.a.status}] ${m.a.id}  score=${m.a.score.toFixed(2)}  evidence=${m.a.evidence.length}`)
        lines.push(`     text: ${m.a.text}`)
        lines.push(`     note: ${m.relatedReason ?? ''}`)
        lines.push(`     sources: ${m.a.evidence.map((e) => refOf(e.ref)).join(', ')}`)
      })
      if (relatedAll.length > REVOKE_CONTENT.maxListed)
        lines.push(`  … and ${relatedAll.length - REVOKE_CONTENT.maxListed} more (curator_audit shows full detail)`)
      if (floorRelated.length > 0)
        lines.push('  (below-floor match(es) are excluded even from includeRelated — they are lexical noise, not content)')
    }
    if (revokeMatches.length > 0) {
      lines.push('sources of matched assertions (evidence entries to remove; the turns themselves are NOT revoked):')
      lines.push(...(targets.length > 0 ? describeTargets(targets) : ['  (none)']))
    }
    lines.push(`effect if executed — ${affected.length} assertion(s) affected:`)
    for (const f of affected)
      lines.push(`  - ${f.id}: ${f.before} -> ${f.after}${f.restored ? ' [restored]' : ''} (evidence ${f.lost + f.kept} -> ${f.kept})`)
    lines.push(
      `counts: matched=${matches.length} autoRevoke=${revokeMatches.length} related=${relatedAll.length} ` +
        `sessions=${sessions.size} turns=${targets.length} affected=${affected.length} suppressed=${suppressed.length} restored=${restored.length}` +
        (allowOverMax && revokeMatches.length > REVOKE_MAX_MATCHES ? ` (allowOverMax=true: ${revokeMatches.length} > maxMatches=${REVOKE_MAX_MATCHES})` : ''),
    )
    lines.push(
      `tombstone to place on confirm (${tKeys.length} key(s), preview capped at ${REVOKE_CONTENT.maxTombstonePreview})` +
        (droppedKeys.length > 0 ? `, ${droppedKeys.length} over-generic key(s) dropped (<${REVOKE_CONTENT.minKeySignificant} significant chars: ${droppedKeys.join(', ')})` : '') +
        `: ${tPreview.join(', ') || '-'}${tKeys.length > tPreview.length ? ` … (+${tKeys.length - tPreview.length} more)` : ''}`,
    )
    // 行动指引(exp-41 第三轮 pilot:模型拿到计划后不知道下一步)——给出填好 query 的确切执行形状
    lines.push(
      `NEXT: present this plan to the user. 如果计划正确且用户明确确认,用 curator_revoke_content 再调一次执行:` +
        `{query: ${JSON.stringify(query)}, confirm: true, dryRun: false}(dryRun 必须显式为 false,不要再带 dryRun=true)。`,
    )
    return { aborted: false, matches: revokeMatches, related: relatedAll.length, targets, affected, tombstoneKeys: tKeys, text: lines.join('\n') }
  }

  /** 断言级移除的效果预测(零变更):命中断言失掉全部自身证据(→ revoked);
   *  恢复 pass 镜像 store.revoke——压制者全灭的 superseded 复活 */
  private predictAssertionScoped(revokeMatches: ContentMatch[]): RevokePlan['affected'] {
    const all = this.deps.store.list()
    const byId = new Map(all.map((a) => [a.id, a]))
    const post = new Map<string, string>()
    const affected: RevokePlan['affected'] = []
    for (const m of revokeMatches) {
      if (m.a.evidence.length === 0) continue
      post.set(m.a.id, 'revoked')
      affected.push({
        id: m.a.id,
        before: m.a.status,
        after: 'revoked',
        lost: m.a.evidence.length,
        kept: 0,
        scoreBefore: m.a.score,
        restored: false,
      })
    }
    const statusOf = (id: string): string | undefined => post.get(id) ?? byId.get(id)?.status
    for (const a of all) {
      if (a.status !== 'superseded' || post.has(a.id)) continue
      const winners = all.filter((w) => w.supersedes.includes(a.id))
      if (winners.length > 0 && winners.every((w) => statusOf(w.id) === 'revoked')) {
        post.set(a.id, 'active')
        affected.push({ id: a.id, before: 'superseded', after: 'active', lost: 0, kept: a.evidence.length, scoreBefore: a.score, restored: true })
      }
    }
    return affected
  }

  // ---- curator_tombstone / curator_untombstone ----

  tombstone(literal: string, reason?: string): string {
    const lit = literal.trim()
    if (lit.length === 0) throw new Error('literal must be non-empty')
    const why = reason ?? 'manual:dsh'
    const store = this.deps.store
    // 窄 key 只从显式字面量派生;与 revoke planner 同用过泛 key 卫生门。
    const narrow = literalTombstoneKeys(lit).filter((k) => tombstoneKeySignificant(k, REVOKE_CONTENT.minKeySignificant))
    if (narrow.length === 0) {
      throw new Error(
        `literal is too generic for a safe global tombstone: ${JSON.stringify(lit)} — ` +
          `use at least ${REVOKE_CONTENT.minKeySignificant} significant letters/digits or a more specific literal`,
      )
    }
    // 宽侧匹配仅用于报告;命中断言不捐出 object/tri,防 corrected-value 连带。
    const matched = store.list().filter((a) => assertionTombstoneKeys(a.core, a.text).some((k) => narrow.includes(k)))
    const keys = new Set(narrow)
    const added: string[] = []
    const existed: string[] = []
    for (const k of [...keys].sort()) (store.addTombstone(k, why) ? added : existed).push(k)
    const lines = [
      `tombstone placed on "${lit}" (reason=${why})`,
      `  keys added: ${added.length ? added.join(', ') : '-'}`,
      existed.length > 0 ? `  keys already present (idempotent): ${existed.join(', ')}` : '',
      `  matched assertions (re-ingest now refused; existing evidence NOT purged — revoke separately if needed): ${matched.length}`,
      ...matched.map((a) => `    - [${a.status}] ${a.id} :: ${a.text}`),
    ].filter(Boolean)
    return lines.join('\n')
  }

  untombstone(key: string, reason?: string): string {
    if (key.trim().length === 0) throw new Error('key must be non-empty')
    const why = reason ?? 'manual:dsh'
    const store = this.deps.store
    const all = store.tombstones()
    let keys: string[]
    if (key.endsWith('*')) {
      const prefix = key.slice(0, -1)
      keys = all.filter((t) => t.key.startsWith(prefix)).map((t) => t.key)
    } else {
      keys = all.some((t) => t.key === key) ? [key] : []
    }
    if (keys.length === 0)
      return `no tombstone keys match "${key}" (present keys: ${all.map((t) => t.key).join(', ') || '-'})`
    const removed = store.untombstone(keys, why)
    return `untombstoned ${removed.length} key(s): ${removed.join(', ')} (reason=${why}) — content may be re-ingested from now on.`
  }

  /** 管线丢弃的原因类别(不含规则内容)。策略不可用时直说:缺省全拒必须可见。 */
  private sanitizerDropReason(): string {
    return isDenyAllExternalPrivatePolicy(this.deps.config.sanitizer)
      ? `dropped by sanitizer: ${SANITIZER_UNAVAILABLE} — nothing can be stored until it is fixed`
      : 'dropped by sanitizer (path or content denylist) or tombstone'
  }

  // ---- curator_repair ----

  async failureRepair(args: Record<string, unknown>, exec?: ToolExecLike): Promise<string> {
    return this.serialized(async () => {
      const input = { ...args }
      if (typeof input.project !== 'string' || input.project.trim().length === 0) {
        input.project = projectSlug(exec?.agent?.session?.header?.cwd)
      }
      return this.failureRepairService.handle(input)
    })
  }

  // ---- curator_status ----

  status(): string {
    const store = this.deps.store
    const counts: Record<string, number> = { active: 0, superseded: 0, revoked: 0, decayed: 0 }
    for (const a of store.list()) counts[a.status] = (counts[a.status] ?? 0) + 1
    const logCounts: Record<string, number> = {}
    for (const r of store.log()) logCounts[r.kind] = (logCounts[r.kind] ?? 0) + 1
    const tombstones = store.tombstones()
    const rt = this.deps.runtime
    const policy = this.deps.config.sanitizer
    const lines = [
      `curator dsh plugin v${PLUGIN_VERSION}`,
      `  engine:     ${rt.engineName()}${rt.degraded() ? ' (DEGRADED — LLR 请求但 NLI 不可用,已降级 simple)' : ''}`,
      `  nli:        mode=${rt.nliMode()} url=${rt.nliUrl()} state=${rt.nliState()}`,
      `  hostIngest: accepted=${this.hostCounters.accepted} rejected=${this.hostCounters.rejected} dups=${this.hostCounters.dups} tombstoned=${this.hostCounters.tombstoned}`,
      `  sanitizer:  ${isDenyAllExternalPrivatePolicy(policy) ? SANITIZER_UNAVAILABLE : `policy loaded (path rules=${policy.pathDenylist.length}, content rules=${policy.contentDenylist.length})`}`,
      `  assertions: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')}`,
      `  revoke:     revoke_content scope=assertion maxMatches=${REVOKE_MAX_MATCHES} floor=(coverage>=${REVOKE_FLOOR.minCoverage}, jaccard>=${REVOKE_FLOOR.minJaccard}) evidenceMasked=${this.deps.mask.size}`,
      `  log:        ${Object.entries(logCounts).map(([k, v]) => `${k}=${v}`).join(' ') || '-'}`,
      `  tombstones: ${tombstones.length}${tombstones.length ? ' -> ' + tombstones.slice(0, 10).map((t) => t.key).join(', ') + (tombstones.length > 10 ? ' …' : '') : ''}`,
    ]
    return lines.join('\n')
  }
}

// ---------------------------------------------------------------------------
// 值锚定(zcode v0.4 字面量归一版,exp-40 D2 fix 2c 的忠实移植)
// 值词元 = 整字面量:含分隔符的字母数字run("5/10","v2.6","qwen3-14b-q4")、
// 纯数字run(≥2 位)、id-like 词元(len≥6 含数字或 -_=/ 分隔符)、引号短语。
// 命中"携带"锚 = 字面量作为断言的整 run 出现(text/s/p/o,绝不字符子集)。
// ---------------------------------------------------------------------------

interface Anchors {
  literals: string[]
  phrases: string[]
}

const RUN_RE = /[a-z0-9]+(?:[._/\-–:=,][a-z0-9]+)*/g

function literalRuns(s: string): string[] {
  return String(s).toLowerCase().match(RUN_RE) ?? []
}

function isValueLiteral(tok: string): boolean {
  return (
    /\d/.test(tok) &&
    Array.from(tok).length >= 2 &&
    (/^\d+$/.test(tok) || /[a-z0-9][._/\-–:=,][a-z0-9]/.test(tok))
  )
}

export function anchorTokens(query: string): Anchors {
  const q = String(query)
  const literals = new Set<string>()
  for (const tok of literalRuns(q)) if (isValueLiteral(tok)) literals.add(tok)
  for (const t of idLikeTokens(q)) literals.add(t.toLowerCase())
  const phrases: string[] = []
  for (const m of q.matchAll(/["'“]([^"'”]{1,80})["'”]/g)) {
    const lit = (m[1] ?? '').trim().toLowerCase()
    if (lit.length > 0) phrases.push(lit)
  }
  return { literals: [...literals], phrases }
}

function anchorsPresent(anchors: Anchors): boolean {
  return anchors.literals.length > 0 || anchors.phrases.length > 0
}

function carriesAnchor(a: KGAssertion, anchors: Anchors): boolean {
  if (anchors.phrases.length > 0) {
    const hay = `${a.text} ${a.core.s} ${a.core.p} ${a.core.o}`.toLowerCase()
    if (anchors.phrases.some((p) => hay.includes(p))) return true
  }
  if (anchors.literals.length === 0) return false
  const runs = new Set([
    ...literalRuns(a.text),
    ...literalRuns(a.core.s),
    ...literalRuns(a.core.p),
    ...literalRuns(a.core.o),
  ])
  return anchors.literals.some((l) => runs.has(l))
}

// ---------------------------------------------------------------------------
// 计划渲染辅助
// ---------------------------------------------------------------------------

function renderDetail(a: KGAssertion, i: number): string {
  const refs = a.evidence.map((e) => refOf(e.ref)).join(', ') || 'n/a'
  const links = [
    a.contradicts.length > 0 ? `contradicts=[${a.contradicts.join(',')}]` : '',
    a.supersedes.length > 0 ? `supersedes=[${a.supersedes.join(',')}]` : '',
  ]
    .filter(Boolean)
    .join(' ')
  return [
    `${i + 1}. [${a.status}] score=${a.score.toFixed(2)} id=${a.id}`,
    `   core=(${a.core.s} | ${a.core.p} | ${a.core.o}) last-evidence=${iso(lastTs(a))} evidence=${a.evidence.length} [${refs}]${links ? ' ' + links : ''}`,
  ].join('\n')
}

/** 信息性:命中断言证据的 (session, turn) 来源(将被掩码移除的条目;turn 本身不撤销) */
function matchedSourceTargets(matches: ContentMatch[]): Array<{ sessionId: string; seq?: number }> {
  const wholeSessions = new Set<string>()
  const bySession = new Map<string, Set<number>>()
  for (const m of matches) {
    for (const e of m.a.evidence) {
      const sid = e.ref?.sessionId
      if (typeof sid !== 'string' || sid.length === 0) continue
      if (Number.isInteger(e.ref?.seq) && e.ref.seq >= 0) {
        if (!bySession.has(sid)) bySession.set(sid, new Set())
        bySession.get(sid)?.add(e.ref.seq)
      } else {
        wholeSessions.add(sid)
      }
    }
  }
  const targets: Array<{ sessionId: string; seq?: number }> = []
  for (const sid of wholeSessions) targets.push({ sessionId: sid })
  for (const [sid, seqs] of bySession) {
    if (wholeSessions.has(sid)) continue
    for (const seq of [...seqs].sort((x, y) => x - y)) targets.push({ sessionId: sid, seq })
  }
  return targets
}

function seqRanges(seqs: number[]): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = []
  for (const s of seqs) {
    const last = out[out.length - 1]
    if (last && s === last.end + 1) last.end = s
    else out.push({ start: s, end: s })
  }
  return out
}

function describeTargets(targets: Array<{ sessionId: string; seq?: number }>): string[] {
  const bySession = new Map<string, number[]>()
  for (const t of targets) {
    if (!bySession.has(t.sessionId)) bySession.set(t.sessionId, [])
    if (t.seq !== undefined) bySession.get(t.sessionId)?.push(t.seq)
  }
  const lines: string[] = []
  for (const [sid, seqs] of bySession) {
    if (seqs.length === 0) {
      lines.push(`  ${sid}: whole session (turn-less evidence)`)
      continue
    }
    const spans = seqRanges(seqs.sort((a, b) => a - b)).map((r) => (r.start === r.end ? `${r.start}` : `${r.start}-${r.end}`))
    lines.push(`  ${sid}: turn ${spans.join(', ')}`)
  }
  return lines
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ---------------------------------------------------------------------------
// defineTool 注册(8 个模型侧工具;命名跟随 dsh 下划线惯例)
// ---------------------------------------------------------------------------

/** 纯文本输出的工具形状:execute 返回 {text};render 投给模型 */
function textTool(
  name: string,
  description: string,
  parameters: ParameterSchemaSpec,
  run: (args: Record<string, unknown>, exec: ToolExecLike | undefined) => Promise<string> | string,
): ToolDefinition {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string', required: true } },
  } as const
  return defineTool({
    name,
    description,
    parameters,
    output: {
      schema,
      render: (_args, value) => [{ type: 'text' as const, text: value.text }],
    },
    async execute(args, exec) {
      return { text: await run(args as Record<string, unknown>, exec as ToolExecLike | undefined) }
    },
  })
}

export function registerCuratorTools(ctx: ToolsContextLike, tooling: CuratorTooling): void {
  ctx.tools.register(
    textTool(
      'curator_ingest',
      'Store durable facts established in this conversation as memory assertions (the write half of curator; curator_search is the read half). ' +
        'Call at the END of a turn that produced or confirmed facts worth remembering across sessions: user-stated preferences/constraints, ' +
        'project conventions, corrections of earlier beliefs. NOT every turn — skip boilerplate, transient output, and code diffs ' +
        '(extract the conclusion, not the diff). One call, 1-8 assertions. Each: s=subject (<=80 chars), p=UPPER_SNAKE predicate (<=80), ' +
        'o=value (<=200), text=one faithful sentence as established THIS turn (<=500), confidence=0..1 default 0.9 (use 0.5 when uncertain), ' +
        'turn=optional provenance number. Never fabricate: every assertion must be traceable to this conversation. To CORRECT a fact that ' +
        'memory has wrong or stale, add supersedes to that assertion: the stale assertion\'s id, or the stale value exactly as the injected ' +
        'memory line shows it (e.g. supersedes: ["0.2.1-rc.5"]). The stale fact is then marked superseded (its provenance is kept, it is not ' +
        'deleted) and returns if your correction is ever revoked; only single-valued predicates can supersede. An unresolvable entry is ' +
        'rejected with its index. The server-side gate rejects missing/over-length/boilerplate/duplicate/tombstoned entries ' +
        'and reports them with their index in your array: fix only those and re-send.',
      {
        assertions: {
          type: 'array',
          required: true,
          items: { type: 'json' },
          description: '1-8 assertions: {s, p, o, text, confidence?, turn?, supersedes?} — supersedes = ids or stale values this assertion replaces; see tool description',
        },
        sessionId: { type: 'string', description: 'stable session identifier for provenance (optional; default host-<date>)' },
        project: { type: 'string', description: 'workspace slug for project-scoped recall (optional; default: last path segment of the session cwd, applied to the whole batch)' },
      },
      (args, exec) => tooling.ingest(args, exec),
    ),
  )

  ctx.tools.register(
    textTool(
      'curator_search',
      'Search cross-session memory for assertions relevant to a query. Returns a provenance-marked memory block ' +
        '(weighted render: conflicting records appear as subordinated footnotes with their source) plus per-assertion ' +
        'detail with status, score, timestamps and evidence refs. Call at task start and for cross-session questions.',
      {
        query: { type: 'string', required: true, description: 'Natural-language or keyword query' },
        k: { type: 'integer', description: 'Top-k (default 5)' },
      },
      (args) => tooling.search(args),
    ),
  )

  ctx.tools.register(
    textTool(
      'curator_repair',
      'Failure-linked memory repair with the host model as locator and a mandatory user-confirmed plan. Stages: ' +
        '(1) action=candidates with failure text returns active memory candidates without mutation; (2) action=select with ' +
        'targets=[{id,rationale}] records only lines that caused the failure; (3) independently classify every remaining ' +
        'line as AFFIRM, CORRECT, or UNRELATED, then action=plan with restatements=[{id,affirmsTargetId,rationale}] and ' +
        'optional protectedValues containing corrected literals; (4) show the dry-run plan to the user and only after ' +
        'explicit confirmation call action=execute with confirm=true AND dryRun=false. Execution backs up the store, ' +
        'revalidates every selected target, removes only selected/restatement evidence, tombstones their text, and verifies ' +
        'non-target evidence in one transaction. Unrelated new memories are allowed; changed targets refuse execution.',
      {
        action: { type: 'string', required: true, description: 'candidates | select | plan | execute' },
        failure: { type: 'string', description: 'Failure description and relevant action/tool results; required for candidates' },
        repairId: { type: 'string', description: 'Identifier returned by candidates; required for select/plan/execute' },
        project: { type: 'string', description: 'Optional workspace slug; defaults to the session cwd basename' },
        limit: { type: 'integer', description: 'Maximum active memory candidates, 1..32 (default 24)' },
        targets: { type: 'array', items: { type: 'json' }, description: 'select: [{id,rationale}] for 1..12 failure-causing lines' },
        restatements: { type: 'array', items: { type: 'json' }, description: 'plan: [{id,affirmsTargetId,rationale}] only for lines independently judged AFFIRM' },
        protectedValues: { type: 'array', items: { type: 'string' }, description: 'plan: corrected literals that must not be removed' },
        confirm: { type: 'boolean', description: 'execute: true only after the user explicitly confirmed the dry-run plan' },
        dryRun: { type: 'boolean', description: 'execute: must be explicitly false; all earlier stages are always dry-run' },
      },
      (args, exec) => tooling.failureRepair(args, exec),
    ),
  )

  ctx.tools.register(
    textTool(
      'curator_revoke_content',
      'Revoke memory by CONTENT — the user says "forget the 8081 thing", not a session id. Matches assertions against ' +
        'the query (content-word FTS + core substring + fuzzy Jaccard; superseded included). Safety: ASSERTION-SCOPED ' +
        "removal — only matched assertions' evidence entries are removed, co-located turn-mates survive; VALUE ANCHORING " +
        'on whole literals ("5/10", "8081", quoted phrases) — never character subsets; a relevance floor routes weak ' +
        'matches to "related"; value-ambiguous queries (no value-like literal) auto-revoke NOTHING by default; plans ' +
        `whose auto-revoke set exceeds maxMatches (${REVOKE_MAX_MATCHES}) ABORT with narrowing guidance unless allowOverMax=true. ` +
        'On confirmed execution the matched content is also tombstoned (re-ingest refused ever after). ' +
        'MANDATORY two-step: (1) call with dryRun=true (default) to get the PLAN — nothing is mutated; ' +
        '(2) present the plan to the user, and ONLY on their explicit confirmation call with confirm=true AND dryRun=false. ' +
        'For simple updates ("X changed to Y") do NOT revoke — record the new assertion and supersession handles the old one.',
      {
        query: { type: 'string', required: true, description: 'The content to forget — include the exact stale VALUE (digit run, id, or quoted phrase) so anchoring can scope the revoke set' },
        confirm: { type: 'boolean', description: 'true only after the user explicitly confirmed the dry-run plan (default false)' },
        dryRun: { type: 'boolean', description: 'true (default): plan only, no mutation. false: execute (requires confirm=true)' },
        includeRelated: { type: 'boolean', description: 'true: also revoke related assertions matched on subject words / value-ambiguous matches (default false)' },
        allowOverMax: { type: 'boolean', description: 'true: override the maxMatches abort (default false)' },
      },
      (args) => tooling.revokeContent(args),
    ),
  )

  ctx.tools.register(
    textTool(
      'curator_tombstone',
      'Place a content tombstone on a literal (deletion is policy): derives content keys from the literal and any ' +
        'matching assertions; future re-submission of that content is refused at ingest (revocation works on evidence, ' +
        'tombstones work on content). PROPOSE to the user first — never tombstone silently.',
      {
        literal: { type: 'string', required: true, description: 'The content to forget (text or id-like token)' },
        reason: { type: 'string', description: 'Why (recorded in the policy log)' },
      },
      (args) => tooling.tombstone(String(args.literal ?? ''), typeof args.reason === 'string' ? args.reason : undefined),
    ),
  )

  ctx.tools.register(
    textTool(
      'curator_untombstone',
      'Remove tombstone keys (re-authorize previously deleted content; policy is reversible). Accepts an exact key ' +
        'or a prefix ending in * (e.g. "tok:*"). PROPOSE to the user first.',
      {
        key: { type: 'string', required: true, description: 'Exact tombstone key, or prefix with trailing *' },
        reason: { type: 'string', description: 'Why (recorded in the policy log)' },
      },
      (args) => tooling.untombstone(String(args.key ?? ''), typeof args.reason === 'string' ? args.reason : undefined),
    ),
  )

  ctx.tools.register(
    textTool(
      'curator_audit',
      'Audit memory about a subject: full provenance chain of matching assertions (every evidence contribution with ' +
        'session ref, timestamp, quote, lambda/pi), contradiction/supersession links, matching tombstones and revoke ' +
        'records. Use before trusting a memory and before proposing revoke/tombstone.',
      {
        subject: { type: 'string', required: true, description: 'Subject text, assertion id fragment, or session id' },
      },
      (args) => tooling.audit(String(args.subject ?? '')),
    ),
  )

  ctx.tools.register(
    textTool(
      'curator_status',
      'Curator status: scoring engine + NLI sidecar state (sidecar / degraded), assertion and log counts, ' +
        'tombstones, host-ingest counters. Call this first when debugging.',
      {},
      () => tooling.status(),
    ),
  )
}
