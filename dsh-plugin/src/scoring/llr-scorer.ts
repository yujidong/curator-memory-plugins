// LLRScorer —— ScorerBackend 的 LLR 实现(DEG 双通道,架构 §4.1)。
//
// 符号约定(两处方向相反,勿混):
//   DEG 方向 λ(攻击为正):观测落在断言标定的 attack 区 → λ>0。用于矛盾判定:
//     evidence vs 邻域断言 k 的攻击信号进 VP(top-k 正信号稀疏融合),与 RP 通道
//     z 归一融合成 F;F > τ → contradicts(架构 §6 双保留的触发条件)。
//   断言支持 λ(支持为正,model.ts EvidenceContribution 语义"对断言的 LLR"):
//     evidence vs 断言自身文本,obs=P(entail) 落在 safe 区 → 支持为正。
//     即 perAssertionLLR 结果取负号。两条共用同一标定高斯,只是问题方向相反。
//
// 单次 observe 只发一次 NLI 批量请求(自身 + 邻域 + 元假设)。
import type { EvidenceContribution, KGAssertion, ScoringEngine } from '../model.ts'
import type { EvidenceInput, ScoredEvidence, ScorerBackend } from './types.ts'
import type { NliProbs } from './nli.ts'
import type { NliBackend } from './nli.ts'
import { lexContrast } from './lex.ts'
import {
  aggregateContributions,
  fuseChannels,
  fuseSignals,
  perAssertionLLR,
  type AssertionCalibration,
} from './llr.ts'

export interface LLRScorerOptions {
  clip: number
  minPi: number
  /** VP 通道 top-k(0=全信号);DEG 标定最优 2 */
  topK: number
  sigmaVp: number
  sigmaRp: number
  wPrior: number
  /** F > τ → contradicts(config.contradictionThreshold) */
  contradictionThreshold: number
  halfLifeMs: number
  /**
   * 观测标量(H2 试点迭代 2/3 裁决):
   * 'entail' = P(entail);'diff' = P(entail) − P(contradict);
   * 'diff-lex' = diff + w·obs_LEX(迭代 3:全局 w=1,族级 lexW 覆盖;NLI 子词盲区的确定性补维度)。
   */
  obsKind?: 'entail' | 'diff' | 'diff-lex'
  /** obsKind='diff-lex' 的全局融合权重(默认 1;校定条目 lexW 可逐族覆盖) */
  fusionW?: number
  /**
   * 族级校准分离度门(试点新增):|cohensD| 低于此值的族降级为 simple 语义
   * (λ=π=1,不判矛盾)——弱分离族里 LLR 判别不可靠,诚实降级优于错误置信
   * (试点 F1 d=0.42:π 封顶使旗标结构性不可触发,且替换式矛盾本就盲)。
   */
  minCalibrationD?: number
  /** RP 元假设覆写(须与证据语言一致);缺省用英文默认对 */
  rpHypotheses?: ReadonlyArray<{ text: string; rigidity: number }>
  /** 时钟注入(测试/pilot 控制 recency) */
  now?: () => number
}

/** 标定表:key = `${schemaId}:${s}|${p}`;'*' = 兜底(P2 逐断言标定前的通用标定) */
export type CalibrationTable = Map<string, AssertionCalibration>

/**
 * 识别通道固定元假设(架构 §4.1"新证据是过时信息/与约定冲突";变更记 DEVIATIONS)。
 * 2026-10-01 改英文默认:H2 试点实测中文元假设对英文证据全 neutral(≈0.9998)且在强矛盾上
 * 反向扣分(把 fusion 2.99 压到阈值下,挡掉一个本应触发的旗标)——元假设语言必须匹配证据语言。
 */
export const RP_META_HYPOTHESES: ReadonlyArray<{ text: string; rigidity: number }> = [
  { text: 'This statement conflicts with an existing project convention.', rigidity: 1.0 },
  { text: 'This statement is an outdated convention that has been replaced.', rigidity: 1.0 },
]

export class LLRScorer implements ScorerBackend {
  readonly name: ScoringEngine = 'llr'
  private nli: NliBackend
  private calibration: CalibrationTable
  private opts: LLRScorerOptions

  constructor(nli: NliBackend, calibration: CalibrationTable, opts: LLRScorerOptions) {
    this.nli = nli
    this.calibration = calibration
    this.opts = opts
    // 迭代 2 实证(2026-10-01):obs1 上攻击类与中性类分布重合(d=0.05,同落 obs≈0),
    // 中性门会把真攻击一并拦掉(旗标 6/6→0)——中性门只在 diff 系标量下有效,硬绑定防静默失效。
    const hasNeutral = [...calibration.values()].some((c) => c.neutral !== undefined)
    const kind = opts.obsKind ?? 'entail'
    if (hasNeutral && kind !== 'diff' && kind !== 'diff-lex') {
      throw new Error("中性门(neutral 高斯)要求 obsKind='diff'|'diff-lex':obs1 下攻击/中性分布重合,门会拦截真攻击(迭代 2 实证)")
    }
  }

  async observe(evidence: EvidenceInput, assertion: KGAssertion | null): Promise<ScoredEvidence> {
    const target = assertion ?? candidateAsAssertion(evidence)
    if (target === null) {
      throw new Error('LLRScorer.observe: 无断言上下文(pipeline 必须传 candidate)')
    }
    const neighbors = evidence.neighbors ?? []
    // 词汇对比的"对手":同族活跃邻居中聚合分最高者(无邻居 → obs_LEX=0,退化为 diff)
    const rival =
      [...neighbors].sort((x, y) => this.aggregate(y.evidence) - this.aggregate(x.evidence))[0] ??
      null
    const famCal = this.calFor(target)
    const useLex = this.opts.obsKind === 'diff-lex'
    const wEff = famCal.lexW ?? this.opts.fusionW ?? 1
    const lexSelf = useLex ? wEff * lexContrast(evidence.text, target.text, rival?.text ?? null) : 0
    // 迭代 4(P4 Phase A 发现 F1 修复):rival-less 时观测退化为纯 obs2,而主标定按
    // 含对手的 obs3 拟合——紧致/词汇偏移族(如 test-runner,位移 4.50σ)的合法支持被
    // 错误打成 λ=−clip。提供 noRival 子标定(calibration v1.2)时,rival-less 的自身
    // 支持 LLR 与族级降级门都走它;缺省保持既往行为(主条目,Phase A 语义不变)。
    const selfCal = useLex && rival === null ? famCal.noRival ?? famCal : famCal
    // 族级校准门(试点新增):弱分离族降级 simple 语义——λ=π=1、不判矛盾、obs 照记
    if (Math.abs(selfCal.cohensD) < (this.opts.minCalibrationD ?? 0)) {
      const [self] = await this.nli.probs(evidence.text, [target.text])
      return { lambda: 1, pi: 1, obs: this.obsOf(self) + lexSelf }
    }
    const rp = this.opts.rpHypotheses ?? RP_META_HYPOTHESES
    const hypotheses = [
      target.text,
      ...neighbors.map((a) => a.text),
      ...rp.map((h) => h.text),
    ]
    const probs = await this.nli.probs(evidence.text, hypotheses)

    // 自身支持贡献(支持为正 = DEG λ 取负);obs3 时叠加词汇对比(对手镜像:邻域以自身为 rival)
    const obs = this.obsOf(probs[0]) + lexSelf
    const selfLLR = perAssertionLLR(obs, selfCal, this.opts.clip, this.opts.minPi)

    // 矛盾判定(DEG 方向,攻击为正)
    const attackObs = neighbors.map((a, i) =>
      this.obsOf(probs[1 + i]) +
      (useLex ? wEff * lexContrast(evidence.text, a.text, target.text) : 0),
    )
    const attacks = attackObs.map((o, i) =>
      perAssertionLLR(o, this.calFor(neighbors[i]), this.opts.clip, this.opts.minPi),
    )
    const vp = fuseSignals(attacks, this.opts.topK)
    const rpScore = recognitionChannel(probs.slice(1 + neighbors.length), rp)
    const fusion = fuseChannels(vp, rpScore, this.opts)

    if (fusion > this.opts.contradictionThreshold) {
      return {
        lambda: -selfLLR.lambda,
        pi: selfLLR.pi,
        obs,
        contradicts: true,
        // 逐邻域攻击信号(迭代 4,加性):DEG 方向 λ_k(含 clip/中性门)与邻居族 π_k、
        // 观测——证据加权降级(pipeline contradictionDemotion)消费它把同一观测作为
        // 负贡献记入被攻击断言的证据列表(同 provenance ref → 撤销同时移除两者)。
        attackSignals: neighbors.map((a, i) => ({
          id: a.id,
          lambda: attacks[i].lambda,
          pi: attacks[i].pi,
          obs: attackObs[i],
        })),
      }
    }
    return { lambda: -selfLLR.lambda, pi: selfLLR.pi, obs }
  }

  aggregate(evidence: readonly EvidenceContribution[]): number {
    return aggregateContributions([...evidence], {
      halfLifeMs: this.opts.halfLifeMs,
      now: this.opts.now ? this.opts.now() : undefined,
    })
  }

  private calFor(a: KGAssertion): AssertionCalibration {
    const key = `${a.core.schemaId}:${a.core.s}|${a.core.p}`
    return this.calibration.get(key) ?? this.calibration.get('*') ?? FALLBACK_CAL
  }

  /** 观测标量提取(未显式设置 = entail,向后一致;'entail' | diff 系;diff-lex 的 lex 项在 observe 内叠加) */
  private obsOf(p: NliProbs): number {
    const kind = this.opts.obsKind ?? 'entail'
    return kind === 'entail' ? p.entail : p.entail - p.contradict
  }
}

/** 冷启动兜底:obs≈1 → λ_support>0,obs≈0 → λ_support<0 的保守形状(P2 标定前) */
export const FALLBACK_CAL: AssertionCalibration = {
  safe: { mean: 0.95, std: 0.05 },
  attack: { mean: 0.05, std: 0.05 },
  cohensD: 2.0,
  rigidity: 1,
}

function recognitionChannel(
  metaProbs: NliProbs[],
  rp: ReadonlyArray<{ text: string; rigidity: number }>,
): number {
  let score = 0
  for (let j = 0; j < metaProbs.length && j < rp.length; j++) {
    score += rp[j].rigidity * (metaProbs[j].entail - metaProbs[j].contradict)
  }
  return score
}

/** EvidenceInput.candidate → 最小 KGAssertion 形状(只用于 NLI premise/hypothesis 与标定 key) */
function candidateAsAssertion(evidence: EvidenceInput): KGAssertion | null {
  const c = evidence.candidate
  if (!c) return null
  return {
    id: c.id,
    core: { s: c.s, p: c.p, o: c.o, schemaId: c.schemaId },
    text: c.text,
    status: 'active',
    supersedes: [],
    contradicts: [],
    evidence: [],
    score: 0,
    createdAt: 0,
    updatedAt: 0,
  }
}
