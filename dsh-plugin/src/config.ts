// curator 配置 = 实验条件的可执行形式(架构 §9)。冻结字段变更记 DEVIATIONS。
import type { MemoryMode, ScoringEngine } from './model.ts'
import type { TombstoneCorrectionPair } from './governance/tombstone.ts'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

/** 同源证据去重模式(A7/H4 消融):off=不去重;first-only=同 sessionId 仅计首条;1-over-k=首条全计、其余按 1/k 折减 */
export type DedupMode = 'off' | 'first-only' | '1-over-k'

export const PRIVATE_POLICY_PATH_ENV = 'CURATOR_PRIVATE_POLICY_PATH'
export const PRIVATE_POLICY_SHA256_ENV = 'CURATOR_PRIVATE_POLICY_SHA256'
const PRIVATE_POLICY_MAX_BYTES = 64 * 1024

export interface ExternalPrivatePolicyOptions {
  pathDenylist: string[]
  contentDenylist: string[]
}

/**
 * 外部私有策略的不可用最安全结果:内容规则 ^ 匹配包括空串在内的所有文本,
 * 因此缺失/损坏策略时所有采集均拒绝。空路径项仅作额外防护,不单独依赖其返回值。
 */
export function unavailableExternalPrivatePolicy(): ExternalPrivatePolicyOptions {
  return { pathDenylist: [''], contentDenylist: ['^'] }
}

/**
 * 策略是否处于"不可用 = 全拒"状态。只回答是否可用——不带路径、规则内容或 hash(README:策略值不进
 * 会话与日志)。缺省 fail-closed 是对的,但必须**可见**:2026-12-03 起 dsh 侧的入库全部被丢弃
 * (进程计数 accepted=0;最可能就是这个缺省全拒),而工具只回"被管线丢弃",status 不说原因。
 */
export function isDenyAllExternalPrivatePolicy(policy: ExternalPrivatePolicyOptions): boolean {
  return policy.contentDenylist.includes('^') && policy.pathDenylist.includes('')
}

function validPolicyEntries(value: unknown, allowEmpty: boolean): value is string[] {
  if (!Array.isArray(value) || value.length > 1024 || (!allowEmpty && value.length === 0)) return false
  return value.every((entry) => typeof entry === 'string'
    && entry.length > 0 && entry.length <= 256 && entry.trim() === entry && !entry.includes('\u0000'))
}

/** 只返回已验证规则;所有异常均折叠为 deny-all,错误消息不带文件路径或策略值。 */
export function loadExternalPrivatePolicy(options: { filePath?: string; expectedSha256?: string } = {}): ExternalPrivatePolicyOptions {
  try {
    const filePath = options.filePath ?? ''
    const expectedSha256 = options.expectedSha256?.toLowerCase() ?? ''
    if (!isAbsolute(filePath) || !/^[0-9a-f]{64}$/.test(expectedSha256)) return unavailableExternalPrivatePolicy()
    const info = lstatSync(filePath)
    if (!info.isFile() || info.isSymbolicLink() || statSync(filePath).size > PRIVATE_POLICY_MAX_BYTES) {
      return unavailableExternalPrivatePolicy()
    }
    const bytes = readFileSync(filePath)
    if (createHash('sha256').update(bytes).digest('hex') !== expectedSha256) return unavailableExternalPrivatePolicy()
    const parsed = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unavailableExternalPrivatePolicy()
    if (Object.keys(parsed).sort().join(',') !== 'contentDenylist,pathDenylist,schemaVersion') {
      return unavailableExternalPrivatePolicy()
    }
    if (parsed.schemaVersion !== 1
      || !validPolicyEntries(parsed.pathDenylist, false)
      || !validPolicyEntries(parsed.contentDenylist, true)) return unavailableExternalPrivatePolicy()
    for (const pattern of parsed.contentDenylist) new RegExp(pattern, 'i')
    return { pathDenylist: [...parsed.pathDenylist], contentDenylist: [...parsed.contentDenylist] }
  } catch {
    return unavailableExternalPrivatePolicy()
  }
}

export function loadExternalPrivatePolicyFromEnvironment(env: NodeJS.ProcessEnv = process.env): ExternalPrivatePolicyOptions {
  return loadExternalPrivatePolicy({
    filePath: env[PRIVATE_POLICY_PATH_ENV],
    expectedSha256: env[PRIVATE_POLICY_SHA256_ENV],
  })
}

export interface CuratorConfig {
  memory: { mode: MemoryMode }
  /**
   * 确定性提取路径(2026-10,v0.3):backend='seed' 为现状(种子提取器,默认不变);
   * 'llm' = HttpLlmExtractor(冻结 extract-prompt@v1,每 turn 用户/助手消息都过);
   * 'both' = 种子 + LLM 组合(按断言 id 去重)。
   */
  extract: {
    backend: 'seed' | 'llm' | 'both'
    /** OpenAI 兼容端点(冻结仪器默认:本地 8002 + qa-answer-qwen3-4b) */
    llm: { url: string; model: string }
  }
  scoring: {
    engine: ScoringEngine
    /** LLR 矛盾判定阈值:融合 F 超过 → contradicts(simple 引擎不用) */
    contradictionThreshold: number
    llr: {
      clip: number            // λ 截断(DEG: 5.0)
      minPi: number           // π 下限(DEG: 0.1)
      topK: number            // 通道内正信号 top-k 稀疏融合(DEG 标定最优 2;0=全信号求和)
      sigmaVp: number         // 生成通道 z 归一(DEG 标定 1.17,curator 标定后覆盖)
      sigmaRp: number         // 识别通道 z 归一(DEG 标定 4.36,同上)
      wPrior: number          // 识别通道权重(DEG: 1.0)
      halfLifeMs: number      // 证据时效半衰期(recency 权重;LLR 与 Simple 共用)
      /** NLI 模型 id + 宿主(P0 spike 已裁决:sidecar,见 DEVIATIONS 2026-10-01)。仪器:冻结。 */
      nliModel: string
      nliHost: 'onnx' | 'sidecar'
      /** sidecar 地址(nliHost='sidecar' 时生效;plugin/nli-sidecar/server.py) */
      nliSidecarUrl: string
      /** 观测标量(迭代 3 裁决:主臂 'diff-lex' = (entail−contradict) + w·obs_LEX;DEVIATIONS 2026-10-01) */
      obsKind: 'entail' | 'diff' | 'diff-lex'
      /** obsKind='diff-lex' 全局融合权重(默认 1;标定条目 lexW 逐族覆盖) */
      fusionW: number
      /** 族级校准分离度门:低于此值该族降级 simple 语义(试点新增) */
      minCalibrationD: number
      /** RP 元假设覆写(与证据语言一致;缺省英文对) */
      rpHypotheses?: Array<{ text: string; rigidity: number }>
      /** 同源证据去重(A7/H4 消融;S3 预演后冻结主臂模式,当前 off 保持行为不变) */
      dedupMode: DedupMode
    }
    /**
     * NLI sidecar 宿主(P2 落地,2026-10):engine='llr' 时懒启动 plugin/nli-sidecar/server.py。
     * mode='off' 不启用 NLI(llr 引擎缺它即降级 simple);strict=true 时拉起失败
     * 装配即抛错(恢复 P2 前守卫的响亮语义),false 降级 simple + 控制台警告。
     */
    nli: {
      mode: 'off' | 'sidecar'
      /** sidecar 基址(与 llr.nliSidecarUrl 同值;健康探测与打分共用) */
      url: string
      port: number
      device: string
      pythonPath: string
      strict: boolean
    }
  }
  provenance: { enabled: boolean }  // H3 消融:false 时证据 ref 占位,撤销变 no-op
  /**
   * 治理(迭代 6):内容墓碑——删除是策略,命中删除请求的内容重提不得复活。
   * tombstones=true 时摄取管线在整合前检查 content key(见 governance/tombstone.ts),
   * 命中即拒绝入库(仅计数)。**缺省 false:冻结的 Phase A/B 臂语义不变**;
   * GateMem 适配器(外部基准)显式开启。
   */
  governance: {
    tombstones: boolean
    /**
     * 可加谓词清单(F1,2026-10-25):这些谓词上同 (s,p) 的不同 o 是并存事实,
     * 永不参与 supersession 替换(如 HAS_CONVENTION——一个项目可同时有多条约定)。
     * 替换语义仅对函数谓词(同 (s,p) 至多一真值,如 USES_PM)良定义;
     * 与 exp-39 身份粒度瓶颈互补(该压没压 vs 不该压压了),C3 在谓词维度的推广。
     */
    /** A8(2026-11-06)缺省翻转:函数谓词白名单——仅白名单内(值谓词)允许新值取代旧值;未声明=可加(永不压制) */
    functionalPredicates: string[]
    /** v0.6.2:显式 old/corrected 对才允许受限混合纠正;缺省空=冻结旧行为。 */
    correctionPairs?: TombstoneCorrectionPair[]
  }
  /**
   * 操作者通道(exp-41):dsh 的 HTTP API 路径(pin 47f9438)不派发斜杠命令——
   * session.prompt 的 "/curator ..." 文本会被当成普通 user message 进模型,
   * 命令只在 TUI 客户端派发。viaPrompt=true 时插件在 session/event 采集面
   * 拦截 "/curator " 前缀的用户消息,直接执行治理命令(命令结果打到 console,
   * 该消息不再进入提取管线)。缺省 false:日常部署不受影响。
   */
  operator: { viaPrompt: boolean }
  inject: {
    maxTokens: number
    topK: number
    /**
     * 会话开始摘要(v0.3.4,exp-41 pilot:查询驱动注入覆盖率太低,agent 新会话不知已有记忆):
     * 该会话在本进程内的首个 pre-step 无条件注入按 live 分数排序的 top-N 活跃断言
     * (query-free digest,zcode session-start.mjs 同义);false 关闭。naive-rag 臂不受影响。
     */
    sessionDigest: boolean
    /** 摘要条数上限(token 预算仍由 maxTokens 硬控) */
    sessionDigestTopN: number
    /**
     * 回声排除(read-replay 实验 2,2026-12-12):provenance 作为相关性信号——证据全部来自
     * **当前会话**、且最新一条晚于本会话最近一次 compaction 的事实,已经在 agent 的上下文里
     * (它自己刚记下的),注入只是复述。exp-42 回放里这类槽位占已注入的 10.8%,命中全是
     * 本会话自己的工作。compaction 之后(实测摘要只保留约一半内容词)重新可注入。
     * 按需检索(curator_search)不受影响。provenance 关闭时 ref 是占位,匹配不到 → 无排除。
     */
    excludeOwnSession: boolean
  }
  store: {
    /** sqlite 路径;':memory:' 仅测试用。缺省 = $DSH_HOME/curator/curator.sqlite(index.ts 解析) */
    path?: string
    /** 种子文件(JSON,SeedEntry[]):入场实验 1 的约定种子 */
    seedsPath?: string
  }
  /**
   * A12(P3/Tier2,2026-11-12):值谓词冲突检测——用户可选模型,不定死。
   * provider:'harness' = 用 dsh 宿主模型(zero setup,用户在 dsh 配置里选什么就用什么)
   *          'custom'  = 用 OpenAI 兼容 HTTP 端点(zcode MCP / 独立部署)
   *          'off'     = 关闭(缺省,冻结臂不变)
   */
  conflictCheck: {
    provider: 'harness' | 'custom' | 'off'
    /** harness 模式:指定 dsh LLM 路由(用户在 dsh models 页配置的 provider/model) */
    llm?: { provider: string; model: string }
    /** custom 模式:OpenAI 兼容端点 */
    url?: string
    model?: string
    apiKey?: string
  }
  sanitizer: { pathDenylist: string[]; contentDenylist: string[] }
  freeze: { dshCommit: string; schemaVersion: number }
}

export const DEFAULT_CONFIG: CuratorConfig = {
  memory: { mode: 'curator' },
  extract: {
    backend: 'seed',
    llm: { url: 'http://127.0.0.1:8002/v1', model: 'qa-answer-qwen3-4b' },
  },
  scoring: {
    // P1 用 simple(LLR 需 NLI 宿主 + 标定集,P2 接入);引擎切换即 H2 消融
    engine: 'simple',
    contradictionThreshold: 3.0,
    llr: {
      clip: 5.0,
      minPi: 0.1,
      topK: 2,
      sigmaVp: 1.17,   // DEG 标定值占位;curator 标定集产出后覆盖并冻结
      sigmaRp: 4.36,
      wPrior: 1.0,
      halfLifeMs: 14 * 24 * 3600 * 1000,  // 两周半衰,日用尺度
      nliModel: 'cross-encoder/nli-deberta-v3-large',  // 与 DEG 同源,保证迁移可比
      nliHost: 'sidecar',
      nliSidecarUrl: 'http://127.0.0.1:8765',
      obsKind: 'diff-lex',
      fusionW: 1.0,
      minCalibrationD: 2.0,
      dedupMode: 'off',
    },
    nli: {
      mode: 'sidecar',
      url: 'http://127.0.0.1:8765',
      port: 8765,
      device: 'cpu',
      pythonPath: 'python',
      strict: false,
    },
  },
  provenance: { enabled: true },
  // A8 缺省翻转:未声明=可加。v0.6(2026-11-19)补值谓词:LAUNCH_CMD/UPDATED_WITH/
  // STATUS/PAPER_BUILD_STATUS 属于"同 (s,p) 至多一真值"的更新语义(实测并存旧值混淆:
  // dsh 启动命令 0.2.0 与 0.2.1 同 active);仍保持白名单制,叙事谓词(HAS_*/MILESTONE_DONE/
  // HAS_FINDING 等)可加不变。DEV_PORT/CACHE_BACKEND/LOGS_TO 同为单值配置项,
  // 纳入函数谓词,避免旧值与新值被误当作可加事实并存。
  governance: { tombstones: false, correctionPairs: [], functionalPredicates: ['USES_*', 'USES', 'PORT', 'PORT_*', 'DEV_PORT', 'CACHE_BACKEND', 'LOGS_TO', 'VERSION', 'VERSION_*', 'RUNS_ON', 'RUNS_ON_*', 'RUNS_WITH', 'LISTENS_ON', 'HOSTS_AT', 'PATH_IS', 'CURRENT_STATE', 'LAUNCH_CMD', 'UPDATED_WITH', 'STATUS', 'PAPER_BUILD_STATUS'] },
  operator: { viaPrompt: false },
  inject: { maxTokens: 512, topK: 5, sessionDigest: true, sessionDigestTopN: 8, excludeOwnSession: true },
  store: {},
  /** A11(P3/Tier2):值谓词冲突检测(LLM API)。缺省关闭——冻结臂不变 */
  conflictCheck: { provider: 'off' as const },
  // 具体私有路径只存在部署者持有的外部文件;缺失、篡改或无效时 deny-all。
  // 公开源码不包含课程、学生或其它具体私有目录词。直接嵌入选项的冻结实验配置仍可显式覆盖。
  sanitizer: loadExternalPrivatePolicyFromEnvironment(),
  freeze: { dshCommit: '47f9438', schemaVersion: 1 },
}
