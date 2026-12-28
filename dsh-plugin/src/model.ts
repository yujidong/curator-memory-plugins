// curator 数据模型(架构 §3)。纯类型,无运行时依赖。

/** surface 事件角色——provenance 的 role 维度 */
export type SurfaceRole = 'user' | 'assistant' | 'tool'

/** 出处引用:指向会话日志的 (sessionId, seq)。日志天然提供出处。 */
export interface ProvenanceRef {
  sessionId: string
  seq: number
  role: SurfaceRole
  /** 原文摘录(sanitize 后),供 NLI premise 与审计 */
  quote?: string
}

/** 一条证据贡献。可加性基础:断言分数 ≡ 聚合(evidence)(架构 §0.3)。 */
export interface EvidenceContribution {
  ref: ProvenanceRef
  /** 该证据对断言的 log-likelihood ratio(已 clip) */
  lambda: number
  /** 证据可靠度权重 π = max(|Cohen's d|, 0.1) */
  pi: number
  /** 原始观测(NLI P(entail) 或朴素 1) */
  obs: number
  ts: number
  /** 提取器标识(版本入 provenance 链) */
  extractor: string
}

/**
 * v0.6.2 稳定 occurrence 元数据。Symbol 不可枚举,故 JSON.stringify(entry) 与旧 key/日志不变;
 * SqliteCuratorStore 用 evidence_occurrences 侧表在读取、合并和重放后恢复它。
 */
export const EVIDENCE_OCCURRENCE: unique symbol = Symbol('curator.evidence-occurrence')

export function setEvidenceOccurrence(entry: EvidenceContribution, occurrence: number): EvidenceContribution {
  Object.defineProperty(entry, EVIDENCE_OCCURRENCE, {
    value: occurrence, enumerable: false, writable: false, configurable: true,
  })
  return entry
}

export function evidenceOccurrence(entry: EvidenceContribution): number | undefined {
  const value = (entry as EvidenceContribution & { [EVIDENCE_OCCURRENCE]?: unknown })[EVIDENCE_OCCURRENCE]
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export type AssertionStatus = 'active' | 'superseded' | 'revoked' | 'decayed'

/** KG 三元组核心。schema 只是验证层,存储模型 schema 无关(架构 §3.3)。 */
export interface AssertionCore {
  s: string
  p: string
  o: string
  oLiteral?: boolean
  schemaId: string
  /**
   * 项目标注(v0.6,F7 正解):记录时所属工作区的 slug(cwd 末段,如 'curator')。
   * 注入按 project 精确分层优先于词面相关;缺省无标注(旧数据)回退词面匹配。
   * 不参与断言身份(id 不含 project)——同一事实跨项目重述仍同槽合并。
   */
  project?: string
}

/**
 * F11(2026-10-26):谓词基数判定——列表项支持精确名与前缀通配(如 'HAS_*')。
 * **A8(2026-11-06):缺省翻转**——生产证据(8+ 例:TEAM_MEMBER/PROPOSED/STATUS/
 * MILESTONE_DONE…全为叙事可加被误压,同期值谓词合法命中为零)证明开放词表下
 * "未声明即函数"不可行。新语义:**未声明谓词默认可加(永不压制),仅函数白名单
 * (USES_、PORT、VERSION、RUNS_ON 等值谓词)允许新值取代旧值**。
 * functionalPredicates === undefined = 全部按函数处理(冻结基准臂原始语义保留,
 * 适配器自带 deps 不受生产白名单影响)。
 */
export function isFunctionalPredicate(
  p: string,
  functionalPredicates: readonly string[] | undefined,
): boolean {
  if (functionalPredicates === undefined) return true
  return functionalPredicates.some((e) => (e.endsWith('*') ? p.startsWith(e.slice(0, -1)) : e === p))
}

/** KG 断言(storageDomain 物化视图,可从日志重放重建) */
export interface KGAssertion {
  id: string
  core: AssertionCore
  /** 自然语言渲染("仓库 X 用 pnpm"),NLI/注入共用 */
  text: string
  status: AssertionStatus
  /** supersession 链:矛盾双方都保留,不覆盖(架构 §6) */
  supersedes: string[]
  contradicts: string[]
  evidence: EvidenceContribution[]
  score: number
  createdAt: number
  updatedAt: number
}

/** H1 唯一变量的配置化(架构 §9) */
export type MemoryMode = 'off' | 'naive-rag' | 'curator' | 'mem0'
/** H2 消融变量(llr-uncalibrated = A5/H2b 臂:同结构固定线性映射,无族级标定) */
export type ScoringEngine = 'llr' | 'simple' | 'llr-uncalibrated'
