// ScorerBackend —— H2 消融的接缝:llr 与 simple 同接口、同聚合语义,只切配置。
// LLRScorer.observe 内部还负责"证据是否推翻断言"的判断(fuseSignals 的通道级融合用于决策),
// 断言自身分数仍走 aggregate(断言级折叠)——两级融合对应 DEG 的结构,勿混。
import type { EvidenceContribution, KGAssertion, ProvenanceRef, ScoringEngine } from '../model.ts'

export interface EvidenceInput {
  text: string
  ref: ProvenanceRef
  ts: number
  extractor: string
  /**
   * 正在整合的候选断言(integrate 的 (s,p,o);同 id 既有断言为 null 时的新建路径)。
   * 加性可选字段:SimpleScorer 忽略;LLRScorer 用它定位标定族与矛盾判定。记 DEVIATIONS(2026-10-01)。
   */
  candidate?: { id: string; s: string; p: string; o: string; schemaId: string; text: string }
  /** 同 (s,p) 异 o 邻域(矛盾判定的对象);pipeline 在 observe 前算好注入。加性可选,同上。 */
  neighbors?: readonly KGAssertion[]
}

export interface ScoredEvidence {
  lambda: number
  pi: number
  /** 原始观测(NLI P(entail);SimpleScorer 恒 1) */
  obs: number
  /**
   * 矛盾判定(LLRScorer:融合分超阈值 → 该证据与断言矛盾,双保留 + contradicts 链)。
   * SimpleScorer 不设此位(朴素语义:不做矛盾判别,冲突走分数比较压制)——这正是 H2 的行为差异。
   */
  contradicts?: boolean
  /**
   * 逐邻域攻击信号(可选,迭代 4 加性):矛盾触发时按 neighbors 顺序给出
   * { id, lambda(DEG 方向,攻击为正,含 clip/中性门), pi(邻居族 π_k), obs(对邻居的观测) }。
   * 证据加权降级(pipeline contradictionDemotion)消费它;SimpleScorer/UncalibratedLLRScorer
   * 不设(缺省 [] 语义,降级不生效)。记 DEVIATIONS 口径:加性可选字段,同接口单变量纪律。
   */
  attackSignals?: Array<{ id: string; lambda: number; pi: number; obs: number }>
}

export interface ScorerBackend {
  readonly name: ScoringEngine
  /**
   * 新证据 vs 既有断言(assertion = null → 冷启动,无邻域)。
   * 返回将写入 evidence 列表的贡献。
   */
  observe(evidence: EvidenceInput, assertion: KGAssertion | null): Promise<ScoredEvidence>
  /** 断言分数 = aggregate(evidence)。撤销后对过滤列表重调用。 */
  aggregate(evidence: readonly EvidenceContribution[]): number
}
