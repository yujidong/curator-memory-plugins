// curator Cordis 插件装配(v1.1 转向后的真实接线;P2 落地:LLR 引擎 + 治理面)。
// 对照样板:packages/context/time-context/src/index.ts(pre-step 注入)、
// packages/session/session-persistence/src/coordinator.ts(session/event 订阅模式)。
// 接入面(全部 dsh 官方扩展面,零上游修改):
//   ctx.on('session/event')   surface user/message 采集 → sanitize → extractor → scorer → store
//   agent/pre-step waterfall   检索(trigram FTS)→ 重排 → dedup → claimed 尾部固定槽位注入
//   自有 sqlite 存储            $DSH_HOME/curator/curator.sqlite(事件溯源 + 物化视图)
//   tools/commands/skills      宿主模型提取(curator_ingest 等 8 工具)、/curator 用户命令、提取协议 skill
//
// 依赖纪律(dry-run 2026-08-15 实证):out-of-tree 插件以 file: 复制安装进 profile,
// 运行时依赖经 healed profiles/node_modules 回退解析——因此运行时 import 越少越好:
// 宿主运行时依赖是 '@deepseek-ai/dsh-llm'(createUserMessage)与 '@deepseek-ai/dsh-tools'
// (defineTool,纯函数校验器);dshHomePath 的公共契约(DSH_HOME env else ~/.dsh)自实现;
// Context/Agent/Commands/Skills 仅用最小局部形状或 import type。
//
// LLR 引擎接线(P2):apply 保持同步装配(cordis 契约),sidecar 拉起是异步——
// scorer 先以 SimpleScorer 服务,ensureNli 成功后热切换为 LLRScorer(v1.2 校准表,
// obsKind 'diff-lex' + minCalibrationD 2.0),recall 同步换上 NLI reranker;
// 失败则降级 simple + console 警告 + status 可见 degraded(fail-open 但响亮可见,
// scoring.nli.strict=true 恢复 P2 前守卫的装配期抛错)。
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SkillRegistration } from '@deepseek-ai/dsh-skill'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { registerCuratorCommands, runCuratorCommand } from './commands.ts'
import { DEFAULT_CONFIG, type CuratorConfig } from './config.ts'
import type { KGAssertion } from './model.ts'
import { EvidenceMask } from './governance/evidence-mask.ts'
import { SeedFileExtractor, type SeedEntry } from './ingest/extractor.ts'
import { CompositeExtractor, HttpLlmExtractor } from './ingest/llm-extractor.ts'
import { IngestPipeline } from './ingest/pipeline.ts'
import { historyContains, INJECT_HINT, injectedFactTexts, latestUserText, mergeDigest, ownSessionEcho, projectTail, selectDigest, type DerivedMessage } from './inject/pre-step.ts'
import { renderMemoryBlock } from './retrieval/render.ts'
import { recall, scoreOrderReranker, type Reranker } from './retrieval/recall.ts'
import { nliReranker } from './retrieval/rerank.ts'
import type { AssertionCalibration } from './scoring/llr.ts'
import { LLRScorer, type CalibrationTable } from './scoring/llr-scorer.ts'
import type { NliBackend } from './scoring/nli.ts'
import { SidecarHost } from './scoring/sidecar-host.ts'
import { SimpleScorer } from './scoring/simple.ts'
import type { ScorerBackend } from './scoring/types.ts'
import { registerCuratorSkill } from './skill.ts'
import { SqliteCuratorStore } from './store/sqlite-store.ts'
import { CuratorTooling, registerCuratorTools } from './tools.ts'

/** Cordis 插件名(loader 诊断 + 注入消息的 source.plugin 标记) */
export const name = 'curator'

// A13(2026-11-13):Config schema——dsh web UI 渲染为可点击设置面板
// (下拉菜单选模式/模型、开关切换功能、数字输入调参数——用户不再需要编辑 YAML)。
// schema 字段名与 CuratorConfig 对齐,apply() 已接受 Partial<CuratorConfig>。
import z from '@deepseek-ai/schemastery'

export const Config = z.object({
  memory: z.object({
    mode: z.union(['curator', 'naive-rag', 'off'])
      .default('curator')
      .description('记忆模式:curator(KG+评分) / naive-rag(原始块) / off(关闭)'),
  }).description('记忆模式'),
  conflictCheck: z.object({
    provider: z.union(['off', 'harness', 'custom'])
      .default('off')
      .description('冲突检测 LLM 来源:off(关闭) / harness(用 dsh 宿主模型) / custom(自定义端点)'),
    llm: z.object({
      provider: z.string().default('').description('dsh LLM provider 路由名(harness 模式必填)'),
      model: z.string().default('').description('模型名(harness 模式必填)'),
    }).default({ provider: '', model: '' }).description('宿主模型配置(harness 模式)'),
    url: z.string().default('').description('OpenAI 兼容端点 URL(custom 模式)'),
    model: z.string().default('').description('模型名(custom 模式)'),
  }).description('值谓词冲突检测——判定"新事实与旧事实是共存还是取代"'),
  inject: z.object({
    maxTokens: z.number().default(512).description('注入块 token 预算上限'),
    topK: z.number().default(5).description('注入条数上限'),
    sessionDigest: z.boolean().default(true).description('会话开始时自动注入记忆摘要'),
    excludeOwnSession: z.boolean().default(true).description('不把本会话自己刚记下、仍在上下文里的事实再注入(compaction 之后恢复)'),
  }).description('注入设置'),
})

/**
 * 依赖服务:sessions/agents(采集与注入)+ tools/commands/skills(治理面)
 * + llm(A12:宿主模型冲突检测——用户在 dsh 配置里选模型,插件继承)
 */
export const inject = ['sessions', 'agents', 'tools', 'commands', 'skills', 'llm']

/** dshHomePath 的公共契约:$DSH_HOME 环境变量,否则 ~/.dsh(dsh-home-paths 同义,自实现以免运行时依赖) */
function dshHomePath(...segments: string[]): string {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, ...segments)
}

/**
 * v0.6(2026-11-19)分数带按引擎校准:simple 引擎分数落在 [0.2,1](frequency+recency),
 * 旧阈值 high≥2 永不触发(实测 788 条断言 0 high,全部 medium)——band 不携带信息。
 */
function bandsForEngine(engine: string): { high: number; medium: number } {
  return engine === 'simple' || engine === 'llr-uncalibrated'
    ? { high: 0.8, medium: 0.5 }
    : { high: 2, medium: 0.5 }
}

/**
 * v0.6(2026-11-19)注入日志(zcode A2 同格式 {ts,cwd,n,chars,ids,source}):
 * dsh 侧此前没有任何注入记录,exp-42 的 impact 分析在 dsh 侧结构性不可用。
 * 路径与 store 同目录(生产 = $DSH_HOME/curator/injections.jsonl;测试/沙箱的
 * 临时库不会写进真实 home——初版误用 dshHomePath 导致单测污染生产日志)。
 * 失败绝不影响注入(fail-open,与 zcode session-start 一致)。
 */
function appendInjectionLog(path: string, entry: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(entry)}\n`)
  } catch {
    /* measurement must never break injection */
  }
}

/**
 * Cordis 插件上下文的最小形状(完整类型属宿主;此处只声明用到的面)。
 * A12:增 llm(LlmRuntime 服务)——宿主模型冲突检测(用户在 dsh 配置里选模型)。
 */
interface ContextLike {
  on: (event: string, listener: (...args: any[]) => unknown) => void
  tools: { register(tool: ToolDefinition): unknown }
  commands: { register(def: CommandDefinition): unknown }
  skills: { register(skill: SkillRegistration): unknown }
  /** dsh LlmRuntime 服务(A12 冲突检测;zcode MCP 不注入,为 undefined) */
  llm?: LlmRuntimeLike
  logger?: { warn?: (msg: string) => void; info?: (msg: string) => void }
}

/**
 * dsh LlmRuntime 服务的最小形状(A12)——只声明冲突检测用到的方法。
 * 完整类型见 dsh packages/llm/llm/src/index.ts LlmRuntime。
 */
interface LlmRuntimeLike {
  prepareCall(config: {
    provider: string
    model: string
    temperature?: number
    maxTokens?: number
  }): Promise<{
    stream(options: {
      provider: string
      model: string
      system?: string
      messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>
      temperature?: number
      maxTokens?: number
    }): AsyncIterable<{ type: string; text?: string; [key: string]: unknown }>
  }>
}

/**
 * A12 工厂:根据 config.conflictCheck 构造 ConflictChecker(或空,= 关闭)。
 * 'harness' = dsh 宿主模型(ctx.llm,用户在 dsh 配置里选的 provider/model)
 * 'custom'  = OpenAI 兼容 HTTP 端点(zcode MCP / 独立部署)
 * 'off'     = 不注入(缺省,冻结臂不变)
 */
function makeConflictChecker(
  ctx: ContextLike,
  config: CuratorConfig,
): { conflictChecker?: { check: (existingText: string, newText: string) => Promise<'coexist' | 'replace'> } } {
  const cc = config.conflictCheck
  if (cc.provider === 'off' || cc === undefined) return {}
  if (cc.provider === 'harness') {
    if (ctx.llm === undefined) {
      ctx.logger?.warn?.('curator: conflictCheck.provider="harness" but llm service unavailable — conflict check disabled')
      return {}
    }
    if (cc.llm === undefined || typeof cc.llm.provider !== 'string' || typeof cc.llm.model !== 'string') {
      ctx.logger?.warn?.('curator: conflictCheck.provider="harness" requires conflictCheck.llm: {provider, model} — conflict check disabled')
      return {}
    }
    return { conflictChecker: makeHarnessConflictChecker(ctx.llm, cc.llm.provider, cc.llm.model) }
  }
  if (cc.provider === 'custom' && typeof cc.url === 'string' && cc.url.length > 0 && typeof cc.model === 'string' && cc.model.length > 0) {
    return { conflictChecker: makeHttpConflictChecker(cc.url, cc.model, cc.apiKey) }
  }
  return {}
}

/**
 * A12:HTTP 冲突检测器(custom 模式)——OpenAI 兼容端点,与 zcode MCP 服务端同实现。
 */
function makeHttpConflictChecker(
  url: string,
  model: string,
  apiKey?: string,
): { check: (existingText: string, newText: string) => Promise<'coexist' | 'replace'> } {
  const SYSTEM = 'You are a fact-checker. Given an EXISTING claim and a NEW claim about the same subject, determine if they COEXIST (different aspects, both valid) or if the NEW REPLACES the OLD. Respond ONLY as JSON: {"verdict": "coexist" | "replace", "confidence": 0.0-1.0}'
  return {
    async check(existingText: string, newText: string): Promise<'coexist' | 'replace'> {
      const controller = new AbortController()
      const t = setTimeout(() => controller.abort(), 15_000)
      try {
        const resp = await fetch(`${url}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify({
            model, temperature: 0, max_tokens: 80,
            messages: [
              { role: 'system', content: SYSTEM },
              { role: 'user', content: `EXISTING: ${existingText}\nNEW: ${newText}` },
            ],
          }),
          signal: controller.signal,
        })
        if (!resp.ok) return 'replace'
        const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> }
        const raw = data.choices?.[0]?.message?.content?.trim() ?? ''
        const m = raw.match(/\{[^}]+\}/)
        if (m === null) return 'replace'
        const parsed = JSON.parse(m[0]) as { verdict?: string }
        return parsed.verdict === 'coexist' ? 'coexist' : 'replace'
      } catch {
        return 'replace' // fail-safe
      } finally {
        clearTimeout(t)
      }
    },
  }
}

/**
 * A12:宿主模型冲突检测器——用 dsh 的 LlmRuntime 做值谓词冲突判定。
 * 用户在 dsh 配置(models 页/profile)里选什么模型,这里就用什么——零额外设置。
 * 流式收集 text-delta → 解析 JSON verdict。
 */
function makeHarnessConflictChecker(
  llm: LlmRuntimeLike,
  provider: string,
  model: string,
): { check: (existingText: string, newText: string) => Promise<'coexist' | 'replace'> } {
  const SYSTEM = 'You are a fact-checker. Given an EXISTING claim and a NEW claim about the same subject, determine if they COEXIST (different aspects, both valid) or if the NEW REPLACES the OLD. Respond ONLY as JSON: {"verdict": "coexist" | "replace", "confidence": 0.0-1.0}'
  return {
    async check(existingText: string, newText: string): Promise<'coexist' | 'replace'> {
      try {
        const prepared = await llm.prepareCall({ provider, model, temperature: 0, maxTokens: 80 })
        const stream = prepared.stream({
          provider,
          model,
          system: SYSTEM,
          messages: [{ role: 'user', content: `EXISTING: ${existingText}\nNEW: ${newText}` }],
          temperature: 0,
          maxTokens: 80,
        })
        let text = ''
        for await (const chunk of stream) {
          if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
        }
        const m = text.match(/\{[^}]+\}/)
        if (m === null) return 'replace'
        const parsed = JSON.parse(m[0]) as { verdict?: string }
        return parsed.verdict === 'coexist' ? 'coexist' : 'replace'
      } catch {
        return 'replace' // fail-safe:LLM 不可用 → 回退默认压制
      }
    },
  }
}

/** session/event 回调的最小形状(完整类型在 P0 dry-run 时对照 dsh-session 收紧) */
interface SessionLike {
  id: string
  header?: { cwd?: string }
}

interface EventLike {
  type: string
  seq: number
  time: number
  data: {
    content?: ReadonlyArray<{ type: string; text?: string }>
    /** assistant/message 的载荷(dsh SessionEventMap):{turn, step, message, usage?}——
     *  文本块在 message.content 而非 data.content(exp-41 pilot 根因:只读 data.content
     *  导致 assistant 轮全部读成空串被跳过) */
    message?: { content?: ReadonlyArray<{ type: string; text?: string }> }
    /** 消息来源(exp-41 实测):真实用户输入 kind='user'(带 rpcId);系统注入的
     *  user/message 有 'agent-instructions' / 'plugin'(dsh-system-prompt 运行时上下文
     *  快照)/ 'skill-catalog' 等——它们不是事实,不进提取(v0.3.7 过滤,isOwnInjection
     *  的一般化)。 */
    source?: { kind?: string; plugin?: string }
  }
}

/** agent/pre-step 回调参数与决定的最小形状(对照 dsh-agent PreStepDecision)。
 *  session.id 用于"会话第一步"判定(exp-41 诊断实例实证 agent.session.id 存在)。 */
interface PreStepArgs {
  agent: { session: { id: string; deriveMessages: () => DerivedMessage[]; header?: { cwd?: string } } }
  signal: { aborted: boolean }
}

interface EnterDecision {
  kind: 'enter'
  messages: DerivedMessage[]
}

type PreStepDecisionLike = EnterDecision | { kind: 'reject' }

function mergeConfig(partial: Partial<CuratorConfig>): CuratorConfig {
  return {
    ...DEFAULT_CONFIG,
    ...partial,
    memory: { ...DEFAULT_CONFIG.memory, ...partial.memory },
    extract: {
      ...DEFAULT_CONFIG.extract,
      ...partial.extract,
      llm: { ...DEFAULT_CONFIG.extract.llm, ...partial.extract?.llm },
    },
    scoring: {
      ...DEFAULT_CONFIG.scoring,
      ...partial.scoring,
      llr: { ...DEFAULT_CONFIG.scoring.llr, ...partial.scoring?.llr },
      nli: { ...DEFAULT_CONFIG.scoring.nli, ...partial.scoring?.nli },
    },
    provenance: { ...DEFAULT_CONFIG.provenance, ...partial.provenance },
    governance: { ...DEFAULT_CONFIG.governance, ...partial.governance },
    operator: { ...DEFAULT_CONFIG.operator, ...partial.operator },
    inject: { ...DEFAULT_CONFIG.inject, ...partial.inject },
    store: { ...DEFAULT_CONFIG.store, ...partial.store },
    sanitizer: { ...DEFAULT_CONFIG.sanitizer, ...partial.sanitizer },
    freeze: { ...DEFAULT_CONFIG.freeze, ...partial.freeze },
  }
}

/** user/message 与 assistant/message 事件的可见文本(只取 text 块;载荷位置见 EventLike) */
function eventText(event: EventLike): string {
  const blocks = event.data.content ?? event.data.message?.content ?? []
  return blocks.filter((b) => b.type === 'text' && b.text).map((b) => b.text ?? '').join('\n')
}

/** 本插件注入的块(防自吞噬:注入的 user/message 不再进入采集) */
function isOwnInjection(event: EventLike): boolean {
  return (event.data.source?.kind === `plugin:${name}`) || (event.data.source?.kind === 'plugin' && event.data.source?.plugin === name)
}

/**
 * 热切换记分器:apply 同步装配、sidecar 异步拉起——store/pipeline 只持有本委托,
 * LLR 就绪后 swap 内芯(证据语义不变:两引擎 aggregate 同为新近度加权和)。
 */
class DelegatingScorer implements ScorerBackend {
  private inner: ScorerBackend
  constructor(inner: ScorerBackend) {
    this.inner = inner
  }
  swap(next: ScorerBackend): void {
    this.inner = next
  }
  get name() {
    return this.inner.name
  }
  observe(evidence: Parameters<ScorerBackend['observe']>[0], assertion: Parameters<ScorerBackend['observe']>[1]) {
    return this.inner.observe(evidence, assertion)
  }
  aggregate(evidence: Parameters<ScorerBackend['aggregate']>[0]): number {
    return this.inner.aggregate(evidence)
  }
}

/** 校准表加载(calibration/runtime-diff-lex.json,v1.2):剥离拟合元数据(n/source),只留 AssertionCalibration 形状 */
function loadCalibration(path: string): CalibrationTable {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, RawCalibrationEntry>
  const table: CalibrationTable = new Map()
  for (const [key, entry] of Object.entries(raw)) table.set(key, projectCalibration(entry))
  return table
}

interface RawGaussian {
  mean: number
  std: number
}

interface RawCalibrationEntry {
  safe: RawGaussian
  attack: RawGaussian
  neutral?: RawGaussian
  cohensD: number
  lexW?: number
  rigidity?: number
  noRival?: RawCalibrationEntry
}

function projectCalibration(entry: RawCalibrationEntry): AssertionCalibration {
  const out: AssertionCalibration = {
    safe: { mean: entry.safe.mean, std: entry.safe.std },
    attack: { mean: entry.attack.mean, std: entry.attack.std },
    cohensD: entry.cohensD,
  }
  if (entry.neutral !== undefined) out.neutral = { mean: entry.neutral.mean, std: entry.neutral.std }
  if (entry.lexW !== undefined) out.lexW = entry.lexW
  if (entry.rigidity !== undefined) out.rigidity = entry.rigidity
  if (entry.noRival !== undefined) {
    const sub = projectCalibration(entry.noRival)
    delete sub.noRival
    out.noRival = sub
  }
  return out
}

export async function apply(ctx: ContextLike, partial: Partial<CuratorConfig> = {}): Promise<void> {
  const config = mergeConfig(partial)
  if (config.memory.mode === 'off') return

  const dbPath = config.store.path ?? dshHomePath('curator', 'curator.sqlite')
  // 断言级证据掩码(revoke_content 执行层):aggregate 接缝剥掩码条目;boot 重放治愈 rebuild 复活
  const mask = new EvidenceMask()
  const scorerBox = new DelegatingScorer(new SimpleScorer({ recencyHalfLifeMs: config.scoring.llr.halfLifeMs }))
  const aggregate = mask.wrapAggregate((ev) => scorerBox.aggregate(ev))
  const store = dbPath === ':memory:'
    ? SqliteCuratorStore.memory({ aggregate, functionalPredicates: config.governance.functionalPredicates })
    : SqliteCuratorStore.open(dbPath, { aggregate, functionalPredicates: config.governance.functionalPredicates })
  // v0.6 注入日志与 store 同目录(见 appendInjectionLog 注释)
  const injectionLogPath = dbPath === ':memory:' ? null : join(dirname(dbPath), 'injections.jsonl')
  mask.bind(store)
  mask.apply('evidence-mask re-apply (boot)', Date.now(), aggregate)

  // 默认种子 = 插件自带的 seeds/(入场实验 1 的项目约定);可被配置覆盖
  const seedsPath = config.store.seedsPath
    ?? join(dirname(fileURLToPath(import.meta.url)), '../seeds/curator-conventions.json')
  let seeds: SeedEntry[] = []
  try {
    seeds = JSON.parse(readFileSync(seedsPath, 'utf8')) as SeedEntry[]
  } catch {
    // 无种子文件:提取器空转,纯增量记忆(不报错——种子是 P1 dogfood 的可选加速)
  }
  // 确定性提取路径(v0.3):backend='seed' 保持现状;'llm' 每 turn 过固定提取器;
  // 'both' 种子 + LLM 组合去重。LLM 提取 fail-open(超时/失败 → [],不阻断管线)。
  const seedExtractor = new SeedFileExtractor(seeds)
  const llmExtractor = config.extract.backend === 'seed'
    ? null
    : new HttpLlmExtractor({
        baseUrl: config.extract.llm.url,
        model: config.extract.llm.model,
        memoPath: dshHomePath('curator', 'extract-memo.jsonl'),
      })
  const extractor = llmExtractor === null
    ? seedExtractor
    : config.extract.backend === 'both'
      ? new CompositeExtractor([seedExtractor, llmExtractor])
      : llmExtractor
  const pipeline = new IngestPipeline({
    store,
    scorer: scorerBox,
    extractor,
    sanitizer: config.sanitizer,
    provenanceEnabled: config.provenance.enabled,
    contradictionThreshold: config.scoring.contradictionThreshold,
    governance: config.governance,
    // A12:值谓词冲突检测——用户在 dsh 配置里选模型(provider: 'harness' + llm: {provider, model})
    ...makeConflictChecker(ctx, config),
  })

  // 引擎运行时状态(status 面板可见;degraded = LLR 请求了但 NLI 不可用)
  const runtime = { engine: 'simple' as string, degraded: false, host: null as SidecarHost | null }
  let activeReranker: Reranker = scoreOrderReranker
  let nliBackend: NliBackend | null = null
  const rerankerBox: Reranker = { rerank: (query, assertions) => activeReranker.rerank(query, assertions) }

  // LLR 引擎接线(P2):ensureNli 成功 → LLRScorer(v1.2 校准)+ NLI reranker 热切换;
  // 失败 → 保持 simple + 警告 + degraded。strict=true 时失败即装配失败(抛给 cordis loader)。
  const initLlr = async (): Promise<void> => {
    const nliCfg = config.scoring.nli
    if (nliCfg.mode === 'off') {
      runtime.degraded = true
      console.warn('[curator] scoring.engine=llr 但 scoring.nli.mode=off —— 降级 simple 引擎')
      return
    }
    const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
    const host = new SidecarHost({
      mode: nliCfg.mode,
      baseUrl: nliCfg.url,
      port: nliCfg.port,
      device: nliCfg.device,
      pythonPath: nliCfg.pythonPath,
      serverScript: join(pluginRoot, 'nli-sidecar', 'server.py'),
      modelId: config.scoring.llr.nliModel,
      memoPath: dshHomePath('curator', 'nli-memo.json'),
      strict: nliCfg.strict,
    })
    runtime.host = host
    const backend = await host.ensure()
    if (backend === null) {
      runtime.degraded = true
      console.warn('[curator] NLI sidecar 不可用 —— engine=llr 降级为 simple(scoring.nli.strict=true 可改为装配期抛错)')
      return
    }
    const llrCfg = config.scoring.llr
    const calibration = loadCalibration(join(pluginRoot, 'calibration', 'runtime-diff-lex.json'))
    scorerBox.swap(
      new LLRScorer(backend, calibration, {
        clip: llrCfg.clip,
        minPi: llrCfg.minPi,
        topK: llrCfg.topK,
        sigmaVp: llrCfg.sigmaVp,
        sigmaRp: llrCfg.sigmaRp,
        wPrior: llrCfg.wPrior,
        contradictionThreshold: config.scoring.contradictionThreshold,
        halfLifeMs: llrCfg.halfLifeMs,
        obsKind: llrCfg.obsKind,
        fusionW: llrCfg.fusionW,
        minCalibrationD: llrCfg.minCalibrationD,
        rpHypotheses: llrCfg.rpHypotheses,
      }),
    )
    activeReranker = nliReranker(backend, { minRelevance: 0 })
    nliBackend = backend
    runtime.engine = 'llr'
  }

  if (config.scoring.engine === 'llr') {
    if (config.scoring.nli.strict) await initLlr() // 严格模式:失败即装配失败(响亮)
    else void initLlr() // 缺省 fail-open:后台拉起,就绪热切换
  }

  // 治理面:模型工具 + 用户命令 + 提取协议 skill(同一 CuratorTooling 实例)
  const tooling = new CuratorTooling({
    store,
    mask,
    runtime: {
      engineName: () => runtime.engine,
      degraded: () => runtime.degraded,
      nliMode: () => config.scoring.nli.mode,
      nliState: () => runtime.host?.state ?? (config.scoring.nli.mode === 'off' ? 'off' : 'idle'),
      nliUrl: () => config.scoring.nli.url,
    },
    nliBackend: () => nliBackend,
    aggregate,
    config,
    backupDirectory: dbPath === ':memory:' ? undefined : join(dirname(dbPath), 'repair-backups'),
  })
  registerCuratorTools(ctx, tooling)
  registerCuratorCommands(ctx, tooling)
  registerCuratorSkill(ctx)

  /** 各会话最近一次 compaction/end 的时间(回声排除的边界;进程内,重启后按"未知"处理) */
  const compactedAt = new Map<string, number>()

  ctx.on('session/event', (session: SessionLike, event: EventLike) => {
    // compaction 边界(session/event 是全部会话事件的 firehose):此前的上下文被摘要取代,
    // 本会话更早记下的自有事实重新可注入(见 ownSessionEcho)
    if (event.type === 'compaction/end') {
      compactedAt.set(session.id, event.time)
      return
    }
    // 采集面:user/message 恒采;llm 提取启用时 assistant/message 同采
    // (二阶污染来自 agent 自己的复述——助手复述的错误事实也是事实证据)。
    // naive-rag 对照臂不扩面(H1 臂语义冻结,extractor 对它本就无效)。
    const isUser = event.type === 'user/message'
    const isAssistant = event.type === 'assistant/message'
    const assistantInScope = isAssistant && config.extract.backend !== 'seed' && config.memory.mode === 'curator'
    if (!isUser && !assistantInScope) return
    // 系统注入过滤(v0.3.7,exp-41 生产 bug):user/message 的 source.kind 存在且非 'user'
    // 时是宿主注入的系统文本(agent-instructions/plugin 运行时快照/skill-catalog 等),
    // 不是用户陈述的事实——跳过提取。isOwnInjection(本插件 plugin 块)是它的特例,保留。
    if (isUser && event.data.source?.kind !== undefined && event.data.source.kind !== 'user') return
    if (isOwnInjection(event)) return
    const text = eventText(event)
    if (text.trim().length === 0) return
    // 操作者通道(见 config.operator.viaPrompt):API 路径不派发斜杠命令,
    // 插件在采集面拦截 "/curator " 前缀直接执行,命令消息不进入提取管线。
    if (isUser && config.operator.viaPrompt && text.trimStart().startsWith('/curator ')) {
      void runCuratorCommand(text.trimStart().slice('/curator '.length).trim(), tooling).then((r) =>
        console.error(`[curator-operator] ${r.kind}: ${r.text ?? ''}`),
      )
      return
    }
    const input = {
      sessionId: session.id,
      seq: event.seq,
      role: isUser ? ('user' as const) : ('assistant' as const),
      text,
      cwd: session.header?.cwd,
    }
    if (config.memory.mode === 'naive-rag') pipeline.ingestChunk(input)
    else void pipeline.ingest(input)
  })

  // 会话开始摘要(v0.3.4,zcode session-start.mjs 同义):查询驱动注入覆盖率太低
  // (自然语言查询经常召回 0),每轮把 top-N 活跃断言与查询召回合并注入。
  // v0.6(2026-11-19)修复两处:①去掉"进程内一次性"标记——每轮合并摘要,
  // 行级去重保证已注入事实不重复;compaction 吃掉旧块后摘要可自然重注
  // (旧实现 digestDone 一次性,compaction 后摘要永久缺失);②行级去重替代整块判重
  // (实测 84% 注入事实是重复:739 块/3617 条/571 唯一)。
  ctx.on(
    'agent/pre-step',
    async ({ agent, signal }: PreStepArgs, next: () => Promise<PreStepDecisionLike>) => {
      const decision = await next()
      if (decision.kind === 'reject' || signal.aborted) return decision
      const enter = decision as EnterDecision
      const query = latestUserText(enter.messages)
      if (query.length === 0) return decision

      const cwd = agent.session.header?.cwd
      const nowMs = Date.now()
      const history = agent.session.deriveMessages()
      // v0.6 行级去重输入:当前派生历史(含既有注入块)里已注入过的事实文本
      const seen = injectedFactTexts([...enter.messages, ...history])
      const staleOf = (a: KGAssertion): boolean => {
        const ts = a.evidence.length > 0 ? Math.max(...a.evidence.map((e: { ts?: number }) => e.ts ?? 0)) : (a.updatedAt ?? 0)
        return nowMs - ts > 14 * 24 * 3600 * 1000
      }
      const ids: string[] = []

      let text: string
      if (config.memory.mode === 'naive-rag') {
        const chunks = store.searchChunks(query, config.inject.topK)
        if (chunks.length === 0) return decision
        const lines = ['[curator memory]']
        for (const chunk of chunks) lines.push(`- ${chunk.text}`)
        text = lines.join('\n')
      } else {
        // 回声排除:本会话自己刚记下、仍在上下文里的事实不注入(provenance 作为相关性信号)
        const sessionId = String(agent.session.id ?? '')
        const exclude = config.inject.excludeOwnSession && sessionId !== ''
          ? ownSessionEcho(sessionId, compactedAt.get(sessionId))
          : undefined
        // 全表每次请求至多加载一次:内容词兜底与会话摘要都要它(store.list() = 两条语句 + 全表水合)
        let all: KGAssertion[] | undefined
        const loadAll = (): KGAssertion[] => (all ??= store.list())
        const assertions = await recall(store, query, { limit: config.inject.topK, reranker: rerankerBox, exclude, list: loadAll, project: projectTail(cwd) })
        let candidates = assertions
        const firstScale = seen.size === 0 ? 4 : 1
        if (config.inject.sessionDigest) {
          // 首块四倍(2026-12-12,exp-44 §12):上下文里还没有任何记忆行时(compaction 吃掉旧块后同样成立),
          // 摘要条数与预算 ×4,之后的块不变。依据:会话的第一个块是全部槽位里最准的一群(同项目事实
          // 当轮命中 47.9%,跨项目词面召回 14.1%),却和逐条消息的块共用同一上限——回放里 48% 的首块
          // 贴着预算,同项目事实只展示了 4.7%,181 条被该会话工作触及的同项目事实从未被展示。
          // 剂量反应(同语料,样本内):×1/2/3/4/6 的 mf1 0.0339/0.0348/0.0354/0.0356/0.0353,
          // 各档边际命中率 38.6%/29.8%/33.8%/20%——×6 起被稀释,停在 ×4。
          // A9:relevance-first 选择(selectDigest,与 zcode session-start 单一事实源)。
          // 渲染层按 a.score 标分数带:这里补成当前时钟的重算分——store.list() 给的是写入时点
          // 快照,而读路径已不再回写(2026-12-12),不再有"被检索时顺手刷新"这回事。
          const digest = selectDigest(exclude === undefined ? loadAll() : loadAll().filter((a) => !exclude(a)), (a) => aggregate(a.evidence), {
            cwd,
            topN: config.inject.sessionDigestTopN * firstScale,
            maxFill: 4 * firstScale,
            perSubjectCap: 3 * firstScale,
            rotate: true,
            maxFillAgeMs: 28 * 24 * 3600 * 1000, // A10:超 28 天不进全局补位
          }).map((a) => {
            const live = aggregate(a.evidence)
            return Number.isFinite(live) && live !== a.score ? { ...a, score: live } : a
          })
          candidates = mergeDigest(assertions, digest)
        }
        text = renderMemoryBlock(candidates, {
          maxTokens: config.inject.maxTokens * firstScale,
          maxFactTokens: 80,
          staleOf,
          renderMode: 'weighted',
          bands: bandsForEngine(runtime.engine),
          skipFactTexts: seen,
          ref: (sid, seq) => `${String(sid).slice(0, 12)}#${seq}`,
          emit: (a) => ids.push(a.id),
        })
      }
      // 空块(预算内装不下任何断言/空库摘要/全部去重)不注入
      if (text === '[curator memory]') return decision
      // A10/P4-lite 撤销提示行(dsh 版;zcode session-start 同义)
      const block = text + INJECT_HINT
      // 同文本块已在当前派生历史上不重注入(整块判重兜底;行级去重在上面)
      if (historyContains([...enter.messages, ...history], block)) return decision
      // v0.6 注入日志(zcode A2 同格式):dsh 侧影响分析的唯一注入记录
      if (injectionLogPath !== null) {
        appendInjectionLog(injectionLogPath, { ts: nowMs, cwd: cwd ?? null, n: ids.length, chars: block.length, ids, source: 'dsh' })
      }

      return {
        kind: 'enter',
        messages: [
          ...enter.messages,
          createUserMessage({
            content: [{ type: 'text', text: block }],
            source: {
              kind: `plugin:${name}`,
              plugin: name,
              form: 'snapshot',
              sections: [{ name: 'curator-memory', text: block }],
            },
          }) as DerivedMessage,
        ],
      }
    },
  )
}
