// UncalibratedLLRScorer —— A5/H2b 消融臂(DEVIATIONS 2026-10-01 评测增补)。
// 与 LLRScorer 完全相同的观测/通道/融合结构(NLI 批量观测、VP top-k、RP 元假设、z 归一融合、τ 阈值),
// 唯一差异 = obs→λ 用**固定线性映射**替代族级标定高斯,π 恒 1,无中性门、无族级校准门。
// 回答:"校准本身贡献多少"——BeliefMem(noisy-OR LLM 置信)与 Singh(固定 ε 似然)自认未校准,
// 本臂即该未校准形态在 curator 结构下的实现。
import type { EvidenceContribution, KGAssertion, ScoringEngine } from '../model.ts'
import type { EvidenceInput, ScoredEvidence, ScorerBackend } from './types.ts'
import type { NliBackend, NliProbs } from './nli.ts'
import { aggregateContributions, fuseChannels, fuseSignals } from './llr.ts'
import { RP_META_HYPOTHESES } from './llr-scorer.ts'

export interface UncalibratedOptions {
  clip: number
  topK: number
  sigmaVp: number
  sigmaRp: number
  wPrior: number
  contradictionThreshold: number
  halfLifeMs: number
  obsKind: 'entail' | 'diff'
  /** 线性映射斜率:λ = clip(slope·(obs − 0.5));默认 10(obs=1→+5=clip,obs=0→−5) */
  slope?: number
  rpHypotheses?: ReadonlyArray<{ text: string; rigidity: number }>
  now?: () => number
}

export class UncalibratedLLRScorer implements ScorerBackend {
  readonly name: ScoringEngine = 'llr-uncalibrated'
  private nli: NliBackend
  private o: UncalibratedOptions

  constructor(nli: NliBackend, opts: UncalibratedOptions) {
    this.nli = nli
    this.o = { slope: 10, ...opts }
  }

  async observe(
    evidence: EvidenceInput,
    assertion: KGAssertion | null,
  ): Promise<ScoredEvidence> {
    const target = assertion ?? candidateOf(evidence)
    if (target === null) throw new Error('UncalibratedLLRScorer.observe: 无断言上下文')
    const rp = this.o.rpHypotheses ?? RP_META_HYPOTHESES
    const neighbors = evidence.neighbors ?? []
    const probs = await this.nli.probs(evidence.text, [
      target.text,
      ...neighbors.map((a) => a.text),
      ...rp.map((h) => h.text),
    ])
    const slope = this.o.slope ?? 10
    const obs = this.obsOf(probs[0])
    const selfLambda = this.clip(slope * (obs - 0.5))
    const attacks = neighbors.map((a, i) => ({
      lambda: this.clip(slope * (0.5 - this.obsOf(probs[1 + i]))), // 攻击方向:obs 低 → 正
      pi: 1,
    }))
    const vp = fuseSignals(attacks, this.o.topK)
    let rpScore = 0
    const meta = probs.slice(1 + neighbors.length)
    for (let j = 0; j < meta.length && j < rp.length; j++) {
      rpScore += rp[j].rigidity * (meta[j].entail - meta[j].contradict)
    }
    const fusion = fuseChannels(vp, rpScore, this.o)
    return {
      lambda: selfLambda,
      pi: 1,
      obs,
      ...(fusion > this.o.contradictionThreshold ? { contradicts: true } : {}),
    }
  }

  aggregate(evidence: readonly EvidenceContribution[]): number {
    return aggregateContributions([...evidence], {
      halfLifeMs: this.o.halfLifeMs,
      now: this.o.now ? this.o.now() : undefined,
    })
  }

  private obsOf(p: NliProbs): number {
    return this.o.obsKind === 'diff' ? p.entail - p.contradict : p.entail
  }

  private clip(x: number): number {
    return Math.max(-this.o.clip, Math.min(this.o.clip, x))
  }
}

function candidateOf(evidence: EvidenceInput): KGAssertion | null {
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
