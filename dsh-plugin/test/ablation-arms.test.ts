// A5(未校准引擎)与 A7(同源去重)消融臂单测。确定性 mock,零外部依赖。
import test from 'node:test'
import assert from 'node:assert/strict'
import { UncalibratedLLRScorer } from '../src/scoring/uncalibrated.ts'
import { dedupeWeights, wrapDedup } from '../src/scoring/dedup.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import type { NliBackend, NliProbs } from '../src/scoring/nli.ts'
import type { EvidenceContribution } from '../src/model.ts'

const EV = {
  text: 'we use pnpm here', ref: { sessionId: 's1', seq: 1, role: 'user' as const },
  ts: 0, extractor: 'test',
  candidate: { id: 'p:repo|pm|pnpm', s: 'repo', p: 'pm', o: 'pnpm', schemaId: 'p', text: 'The repo uses pnpm.' },
}

function nliWith(map: (h: string) => NliProbs): NliBackend {
  return { modelId: 'mock', probs: async (_p, hyps) => hyps.map(map) }
}

test('A5 未校准:λ = clip(slope·(obs−0.5)),π 恒 1;强支持→正、强攻击→负', async () => {
  const scorer = new UncalibratedLLRScorer(nliWith(() => ({ entail: 1.0, neutral: 0, contradict: 0 })), {
    clip: 5, topK: 2, sigmaVp: 1.17, sigmaRp: 4.36, wPrior: 1,
    contradictionThreshold: 3.0, halfLifeMs: 0, obsKind: 'diff',
  })
  const sup = await scorer.observe(EV, null)
  assert.ok(Math.abs(sup.lambda - 5) < 1e-9, `obs=1 → λ=+clip,得到 ${sup.lambda}`)
  assert.equal(sup.pi, 1)
  assert.equal(sup.contradicts, undefined)

  const attacker = new UncalibratedLLRScorer(nliWith(() => ({ entail: 0.0, neutral: 0, contradict: 1.0 })), {
    clip: 5, topK: 2, sigmaVp: 1.17, sigmaRp: 4.36, wPrior: 1,
    contradictionThreshold: 3.0, halfLifeMs: 0, obsKind: 'diff',
  })
  const atk = await attacker.observe(EV, null)
  assert.ok(Math.abs(atk.lambda + 5) < 1e-9, `obs=−1 → λ=−clip,得到 ${atk.lambda}`)
})

test('A5 未校准:邻域强攻击 + RP 一致 → contradicts=true(结构同 LLRScorer)', async () => {
  let call = 0
  const nli: NliBackend = {
    modelId: 'm',
    probs: async (_p, hyps) =>
      hyps.map((h) => (call++ === 0 && h === EV.candidate!.text
        ? { entail: 1, neutral: 0, contradict: 0 } // 自身
        : { entail: 0, neutral: 0, contradict: 1 })), // 邻域与 RP 全强攻击
  }
  const ev = {
    ...EV,
    candidate: { ...EV.candidate!, id: 'p:repo|pm|npm', o: 'npm' },
    neighbors: [{
      id: 'p:repo|pm|pnpm', core: { s: 'repo', p: 'pm', o: 'pnpm', schemaId: 'p' },
      text: 'The repo uses pnpm.', status: 'active' as const, supersedes: [], contradicts: [],
      evidence: [], score: 1, createdAt: 0, updatedAt: 0,
    }],
  }
  const scorer = new UncalibratedLLRScorer(nli, {
    clip: 5, topK: 2, sigmaVp: 1.17, sigmaRp: 4.36, wPrior: 1,
    contradictionThreshold: 3.0, halfLifeMs: 0, obsKind: 'diff',
  })
  const out = await scorer.observe(ev, null)
  assert.equal(out.contradicts, true, 'VP=5/1.17≈4.27 > 3.0 应触发矛盾标记')
  void call
})

function c(sessionId: string, ts: number): EvidenceContribution {
  return { ref: { sessionId, seq: 1, role: 'user' }, lambda: 1, pi: 1, obs: 1, ts, extractor: 't' }
}

test('A7 去重权重:同 sessionId 首条全计,余条按模式', () => {
  const ev = [c('a', 1), c('b', 2), c('a', 3), c('a', 4), c('b', 5)]
  assert.deepEqual(dedupeWeights(ev, 'off'), [1, 1, 1, 1, 1])
  assert.deepEqual(dedupeWeights(ev, 'first-only'), [1, 1, 0, 0, 0])
  assert.deepEqual(dedupeWeights(ev, '1-over-k'), [1, 1, 1 / 3, 1 / 3, 1 / 2])
})

test('A7 wrapDedup:aggregate 应用权重且引擎无关(SimpleScorer,逐条可加性)', () => {
  const base = new SimpleScorer({ recencyHalfLifeMs: 0 })
  const deduped = wrapDedup(base, '1-over-k')
  const ev = [c('a', 1), c('a', 2), c('b', 3)] // halfLife=0 → 每条 recency 权重 1
  assert.ok(Math.abs(base.aggregate(ev) - 3) < 1e-9)
  assert.ok(Math.abs(deduped.aggregate(ev) - (1 + 1 / 2 + 1)) < 1e-9, `期望 2.5,得到 ${deduped.aggregate(ev)}`)
  // observe 透传(名字与实例行为不变)
  assert.equal(deduped.name, base.name)
})
