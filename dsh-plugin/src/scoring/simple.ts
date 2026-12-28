// SimpleScorer —— H2 基线(频率 + 指数新近度)。DEG 式证据判别全部不要:
// 证据即支持(λ=π=1),分数 = Σ 新近度加权计数。同 ScorerBackend 接缝。
import type { EvidenceContribution, KGAssertion, ScoringEngine } from '../model.ts'
import type { EvidenceInput, ScorerBackend } from './types.ts'
import { recencyWeight } from './llr.ts'

export interface SimpleScorerOptions {
  recencyHalfLifeMs: number
  now?: () => number
}

export class SimpleScorer implements ScorerBackend {
  readonly name: ScoringEngine = 'simple'
  private opts: SimpleScorerOptions

  constructor(opts: SimpleScorerOptions) {
    this.opts = opts
  }

  async observe(_evidence: EvidenceInput, _assertion: KGAssertion | null) {
    // 朴素语义:不判一致性,每条证据同权支持
    return { lambda: 1, pi: 1, obs: 1 }
  }

  aggregate(evidence: readonly EvidenceContribution[]): number {
    const now = this.opts.now ? this.opts.now() : Date.now()
    return evidence.reduce((acc, e) => acc + recencyWeight(now - e.ts, this.opts.recencyHalfLifeMs), 0)
  }
}
