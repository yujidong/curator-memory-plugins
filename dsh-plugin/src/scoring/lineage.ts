// wrapLineage —— 谱系感知相关证据折减(命题 3b 跨会话反例的近似修正;实验 25)。
// 动机(Prop 3b / S5 实测):同源去重(dedup.ts,键 = sessionId)只覆盖"一个会话重复
// 写同一断言";反例的攻击面是**跨会话**相关——会话 A 写下错误前提,会话 B/C/D 各自
// 转述(quote 引用/转写了上游内容),加性分数把每次转述当独立证据计数,错误前提
// 在票数上压过更正。3c 证明精确再聚合是 #P-难,故这里是**有界近似**,不是精确修正。
//
// 语义(与 dedup.ts 同构,键从 sessionId 推广为"相关簇"):
//   1) 谱系检测:同一断言的任意两条证据,quote 文本重叠度 ≥ threshold → 判为
//      谱系相关(u-correlated 的可判定代理:共享上游短语 ⇒ 观测不独立);
//   2) 相关簇:union-find——(dedupMode≠off 时)同 sessionId 相连 ∪ quote 重叠相连,
//      传递闭包成簇(同源与跨会话重叠合簇,不会双重折减);
//   3) 折减公式(簇内 m 条,按写入序 i0<i1<...):
//        '1-over-k'  : w(i0)=1,w(ir)=1/m —— 与 dedup 闭式一致(簇总权重 ≤ 2−1/m,
//                      Remark 1 的同源界推广到谱系簇);
//        'first-only' : w(i0)=1,w(ir)=0 —— 簇总权重硬封顶 = 单条独立贡献;
//        'geometric'  : w(ir)=ρ^r     —— 按簇大小几何衰减(任务书"decay 参数"选项)。
//   lineage = null(或 threshold > 1,重叠度不可能达到)⇒ 权重逐位等于 dedupeWeights
//   (严格泛化:关掉谱系检测就是原有同源去重,冻结臂语义不变)。
//
// 实现关键(与 dedup.ts 同一论证):两类引擎的 aggregate 都逐条可加,故加权聚合
// = Σᵢ wᵢ·aggregate([eᵢ]) 精确成立,引擎无关;observe 透传(证据照记,账本不删,
// 撤销仍是纯减法——权重在过滤后的列表上重算,Remark 1 口径)。
// 本模块只住在评分层(seam 干净),不进管线、不改 DEFAULT_CONFIG——实验显式装配。
import type { EvidenceContribution } from '../model.ts'
import type { ScorerBackend } from './types.ts'
import type { DedupMode } from '../config.ts'
import { dedupeWeights, wrapDedup } from './dedup.ts'

/** 谱系重叠度量(阈值语义:≥ threshold 判相关;0/1 有界) */
export type LineageMetric = 'distinctive-containment' | 'token-containment' | 'token-jaccard'

export interface LineageOptions {
  /** 判相关阈值:overlap(qi,qj) ≥ threshold → 谱系相关 */
  threshold: number
  /** 重叠度量(默认 'distinctive-containment':共享"字面量样"词元的包含度) */
  metric?: LineageMetric
  /** 簇内折减规则(默认 '1-over-k',与 dedup.ts 闭式同构) */
  groupMode?: '1-over-k' | 'first-only' | 'geometric'
  /** groupMode='geometric' 的衰减底数(默认 0.5) */
  rho?: number
}

// ---- 文本侧:quote 分词与重叠 ----

/** 通用功能词(仅影响 token-* 度量;distinctive 度量天然不看它们) */
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'than', 'so', 'as', 'of', 'to', 'in', 'on',
  'for', 'with', 'from', 'by', 'at', 'is', 'are', 'was', 'were', 'be', 'been', 'has', 'have', 'had',
  'do', 'does', 'did', 'will', 'would', 'can', 'could', 'should', 'must', 'may', 'might', 'it',
  'its', 'this', 'that', 'these', 'those', 'we', 'you', 'they', 'not', 'no', 'again', 'now',
  'here', 'there', 'when', 'while', 'before', 'after', 'every', 'each', 'all', 'any', 'some',
  'one', 'our', 'their',
])

/** 分词:小写 → 空白切分 → 去首尾标点(保留内部 ./:- 等分隔符,字面量保持整词)→ 去停用词/短词 */
export function tokenizeQuote(quote: string): string[] {
  return quote
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ''))
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t))
}

/**
 * "字面量样"词元:含数字或内部分隔符(./:-)——路径、版本号、配置值、文件名等
 * 值字面量。S5 语料的转述变体按设计保持值字面量不变(tombstone 键良定义的前提),
 * 故共享此类词元是"同一上游内容再遭遇"的最强词面信号;普通词(ci/main/push)
 * 既出现在转述对也出现在独立佐证对,无区分力(实验 25 sweep 实测)。
 */
export function isDistinctiveToken(token: string): boolean {
  return /[0-9]/.test(token) || /[._/: -]/.test(token)
}

/** 两条 quote 的谱系重叠度 ∈ [0,1](无 quote → 0:无信号,不判相关) */
export function lineageOverlap(
  a: string | undefined,
  b: string | undefined,
  metric: LineageMetric = 'distinctive-containment',
): number {
  if (a === undefined || b === undefined || a === b) return a !== undefined && a === b ? 1 : 0
  const ta = new Set(tokenizeQuote(a))
  const tb = new Set(tokenizeQuote(b))
  if (ta.size === 0 || tb.size === 0) return 0
  if (metric === 'distinctive-containment') {
    const da = new Set([...ta].filter(isDistinctiveToken))
    const db = new Set([...tb].filter(isDistinctiveToken))
    if (da.size === 0 || db.size === 0) return 0
    const inter = [...da].filter((t) => db.has(t)).length
    return inter / Math.min(da.size, db.size)
  }
  const inter = [...ta].filter((t) => tb.has(t)).length
  if (metric === 'token-jaccard') return inter / (ta.size + tb.size - inter)
  return inter / Math.min(ta.size, tb.size) // token-containment
}

/** lineage 是否生效(闭值域下 threshold > 1 不可达 ⇒ 等价关闭) */
function lineageActive(lineage: LineageOptions | null | undefined): lineage is LineageOptions {
  if (lineage === null || lineage === undefined) return false
  return lineage.threshold <= 1
}

// ---- 簇结构与权重 ----

/** union-find:根 + 路径压缩(证据列表 ≤ 数十量级,无需按秩) */
class DSU {
  private parent: number[]
  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i)
  }
  find(x: number): number {
    while (this.parent[x] !== x) {
      this.parent[x] = this.parent[this.parent[x]]
      x = this.parent[x]
    }
    return x
  }
  union(a: number, b: number): void {
    const ra = this.find(a)
    const rb = this.find(b)
    if (ra !== rb) this.parent[rb] = ra
  }
}

/**
 * 相关簇:(dedupMode≠off 且同 sessionId)∨(谱系重叠 ≥ threshold)的传递闭包。
 * 返回索引组(组内按证据列表序 = 写入序,首条即簇代表),组间任意序。
 */
export function correlationClusters(
  evidence: readonly EvidenceContribution[],
  dedupMode: DedupMode,
  lineage: LineageOptions | null | undefined = null,
): number[][] {
  const n = evidence.length
  if (n === 0) return []
  const dsu = new DSU(n)
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const sameSession = dedupMode !== 'off' && evidence[i].ref.sessionId === evidence[j].ref.sessionId
      if (sameSession) {
        dsu.union(i, j)
        continue
      }
      if (lineageActive(lineage)) {
        const ov = lineageOverlap(evidence[i].ref.quote, evidence[j].ref.quote, lineage.metric)
        if (ov >= lineage.threshold) dsu.union(i, j)
      }
    }
  }
  const groups = new Map<number, number[]>()
  for (let i = 0; i < n; i++) {
    const r = dsu.find(i)
    const g = groups.get(r)
    if (g === undefined) groups.set(r, [i])
    else g.push(i)
  }
  return [...groups.values()]
}

/**
 * 相关权重(通用化 dedupeWeights):簇内首条全计,余条按 groupMode 折减;独立单例 = 1。
 * lineage 关闭 ⇒ 逐位等于 dedupeWeights(evidence, dedupMode)(委托实现,冻结语义)。
 */
export function correlationWeights(
  evidence: readonly EvidenceContribution[],
  dedupMode: DedupMode,
  lineage: LineageOptions | null | undefined = null,
): number[] {
  if (!lineageActive(lineage)) return dedupeWeights(evidence, dedupMode)
  const groupMode = lineage.groupMode ?? '1-over-k'
  const rho = lineage.rho ?? 0.5
  const weights = new Array<number>(evidence.length).fill(1)
  for (const cluster of correlationClusters(evidence, dedupMode, lineage)) {
    const m = cluster.length
    cluster.forEach((idx, r) => {
      if (r === 0) weights[idx] = 1
      else if (groupMode === '1-over-k') weights[idx] = 1 / m
      else if (groupMode === 'first-only') weights[idx] = 0
      else weights[idx] = Math.pow(rho, r)
    })
  }
  return weights
}

/**
 * 装饰任意 ScorerBackend:aggregate 应用相关权重(同源去重 ∪ 谱系折减,一个装饰器
 * 完成,避免两个装饰器相乘造成同会话双重折减);observe 透传。lineage 关闭时严格
 * 等价 wrapDedup(scorer, dedupMode)(阈值不可达 ⇒ 权重同 dedupeWeights)。
 */
export function wrapLineage<T extends ScorerBackend>(
  scorer: T,
  dedupMode: DedupMode,
  lineage: LineageOptions | null | undefined = null,
): T {
  if (!lineageActive(lineage)) return wrapDedup(scorer, dedupMode)
  return wrapLineageBy(scorer, dedupMode, lineage)
}

function wrapLineageBy<T extends ScorerBackend>(
  scorer: T,
  dedupMode: DedupMode,
  lineage: LineageOptions | null,
): T {
  return new Proxy(scorer, {
    get(target, prop, _receiver) {
      if (prop === 'aggregate') {
        return (evidence: readonly EvidenceContribution[]): number => {
          const weights = correlationWeights(evidence, dedupMode, lineage)
          return evidence.reduce((acc, e, i) => acc + weights[i] * target.aggregate([e]), 0)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as T
}
