// LLR 数学核心 —— DEG(FreeEnergyCognition/deg_core/energy_calculator.py,已发表)读后移植,不复制。
// 来源对照:
//   逐断言 LLR + clip + π 加权  _compute_llr_evidence
//   通道内 top-k 稀疏融合        同上(llr_top_k)
//   通道 z 归一融合              _compute_free_energy_corrected
//   遗忘数学                     TemporalBeliefState(DEG 中定义未接线,此处移植启用)
// 全部纯函数,无 dsh / 无 IO —— 单测直接覆盖(test/llr.test.ts)。
import type { EvidenceContribution } from '../model.ts'

export interface GaussianStats {
  mean: number
  std: number
}

/** 每断言标定(P2 标定集产出,脚本+数据入 git)。对应 DEG llr_axiom_stats.json 条目。 */
export interface AssertionCalibration {
  safe: GaussianStats   // "证据与断言一致"类上拟合的高斯(观测 = P(entail))
  attack: GaussianStats // "证据使断言失效/矛盾"类上拟合的高斯
  /**
   * 中性类高斯(可选,H2 试点 2026-10-01 新增):试点实测双高斯把"中性讨论"也判为攻击
   * (F2 假阳性旗标 6/6,单条歧义事件 −23.5 分错误翻案)。提供时启用中性门:
   * 观测落在中性主导区(中性密度 ≥ safe/attack 两者)→ λ=0(既不支持也不攻击)。
   */
  neutral?: GaussianStats
  cohensD: number       // 效应量 → π
  rigidity?: number     // 层级刚性(无层级时缺省 1)
  /**
   * 词汇对比融合权重覆盖(可选,迭代 3):obsKind='diff-lex' 时该族的有效 w。
   * 缺省用全局 fusionW(=1);校准显示 substSwallow≥0.5 的族可升 2(door-lock 病理)。
   */
  lexW?: number
  /**
   * 无对手子标定(可选,迭代 4 —— P4 Phase A 发现 F1 修复):obsKind='diff-lex' 且
   * 无活跃邻居(rival=null → obs_LEX=0,观测退化为纯 obs2)时,主标定却是按含对手
   * 对比的 obs3 拟合的——紧致/词汇偏移族的合法支持观测落到 safe 模式之外,λ 反转
   * 到 −clip(test-runner 位移 4.50σ,5 条控制支持 −15.1)。提供本条目(calibration
   * v1.2:复用 calibration-v1 的 obs2-only 拟合)时,rival-less 的自身支持 LLR 与
   * 族级降级门都改走它;缺省时行为与既往完全一致(主条目评估 obs2 观测)。
   */
  noRival?: Omit<AssertionCalibration, 'noRival'>
}

/** 对数高斯密度(含归一化常数,与 scipy norm.logpdf 同义;LLR 中常数相消,保留以便与 DEG 对拍) */
export function logGaussianPdf(x: number, g: GaussianStats): number {
  const z = (x - g.mean) / g.std
  return -0.5 * z * z - Math.log(g.std) - 0.5 * Math.log(2 * Math.PI)
}

/**
 * 单断言观测 → (λ, π)。
 * obs = 观测标量(P(entail) 或 entail−contradict,由 LLRScorer.obsKind 决定;标签映射由 NliBackend 统一)。
 * λ = log N(obs|attack) − log N(obs|safe),截断 ±clip;π = max(|d|, minPi)。
 * 中性门(cal.neutral 存在时):obs 落中性主导区 → λ=0——证据既不支持也不攻击(H2 试点反假阳性)。
 */
export function perAssertionLLR(
  obs: number,
  cal: AssertionCalibration,
  clip = 5.0,
  minPi = 0.1,
): { lambda: number; pi: number } {
  const raw = logGaussianPdf(obs, cal.attack) - logGaussianPdf(obs, cal.safe)
  let lambda = Math.max(-clip, Math.min(clip, raw))
  if (cal.neutral !== undefined) {
    const ldNeutral = logGaussianPdf(obs, cal.neutral)
    const ldBest = Math.max(logGaussianPdf(obs, cal.safe), logGaussianPdf(obs, cal.attack))
    if (ldNeutral >= ldBest) lambda = 0
  }
  const pi = Math.max(Math.abs(cal.cohensD), minPi)
  return { lambda, pi }
}

/**
 * 通道内融合(FEP 稀疏注意):topK > 0 → 仅取正贡献降序 top-k 求和(无关断言的噪声 LLR 被丢弃);
 * topK = 0 → 全信号(含负)求和。对应 DEG llr_top_k(标定最优 2)。
 */
export function fuseSignals(signals: Array<{ lambda: number; pi: number }>, topK = 0): number {
  const contributions = signals.map((s) => s.pi * s.lambda)
  if (topK <= 0) return contributions.reduce((a, b) => a + b, 0)
  return contributions
    .filter((c) => c > 0)
    .sort((a, b) => b - a)
    .slice(0, topK)
    .reduce((a, b) => a + b, 0)
}

/** 通道融合:z 归一加权和 F = VP/σ_VP + w·RP/σ_RP(σ = 标定集上通道分数的 std) */
export function fuseChannels(
  vp: number,
  rp: number,
  norm: { sigmaVp: number; sigmaRp: number; wPrior: number },
): number {
  return vp / norm.sigmaVp + (norm.wPrior * rp) / norm.sigmaRp
}

/** 遗忘一步(数学移植自 TemporalBeliefState):观测更新 → 向基率衰减 → clamp。 */
export function decayBeliefStep(
  p: number,
  obs: number,
  opts: { learningRate: number; decayRate: number; baseRate: number },
): number {
  let next = opts.learningRate * obs + (1 - opts.learningRate) * p
  next = (1 - opts.decayRate) * next + opts.decayRate * opts.baseRate
  return Math.min(0.99, Math.max(0.01, next))
}

/** 证据时效权重。作用于 π_eff = π·f(年龄),λ 原样保留 → 可加性不被破坏(架构 §4.1)。 */
export function recencyWeight(ageMs: number, halfLifeMs: number): number {
  if (halfLifeMs <= 0) return 1
  return Math.pow(0.5, Math.max(0, ageMs) / halfLifeMs)
}

export interface AggregateOptions {
  halfLifeMs?: number
  now?: number
}

/**
 * 断言级分数 = Σ π·f(年龄)·λ(对 evidence 列表的纯折叠)。
 * 源撤销 = 过滤 evidence 后重新调用本函数(可加性,无需重标定)。
 */
export function aggregateContributions(
  evidence: EvidenceContribution[],
  opts: AggregateOptions = {},
): number {
  const now = opts.now ?? Date.now()
  const halfLife = opts.halfLifeMs ?? 0
  return evidence.reduce((acc, e) => {
    const w = recencyWeight(now - e.ts, halfLife)
    return acc + e.pi * w * e.lambda
  }, 0)
}
