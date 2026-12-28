// LLRScorer 单测(node --test,NLI 用 Mock 零 HTTP)。覆盖:
//   支持证据方向(λ_support = −λ_DEG)、邻域攻击 + RP 通道 → contradicts(自身贡献仍为正)、
//   标定 key 选择(族级 → '*' → FALLBACK_CAL)、aggregate 经注入时钟施加 recency 衰减。
// 期望值解析可算:FALLBACK_CAL 两条高斯同 std → λ_raw = −0.5(z_attack² − z_safe²),常数相消。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  LLRScorer,
  RP_META_HYPOTHESES,
  FALLBACK_CAL,
  type CalibrationTable,
  type LLRScorerOptions,
} from '../src/scoring/llr-scorer.ts'
import type { AssertionCalibration } from '../src/scoring/llr.ts'
import type { NliBackend, NliProbs } from '../src/scoring/nli.ts'
import type { EvidenceContribution, KGAssertion } from '../src/model.ts'
import type { EvidenceInput } from '../src/scoring/types.ts'

const TOL = 1e-9

/** Mock NliBackend:hypothesis 文本 → probs 查表,缺省 fallback;记录调用供批量/顺序断言 */
class MockNli implements NliBackend {
  readonly modelId = 'mock-nli'
  readonly calls: Array<{ premise: string; hypotheses: string[] }> = []
  private table: Map<string, NliProbs>
  private fallback: NliProbs
  constructor(table: Map<string, NliProbs>, fallback: NliProbs) {
    this.table = table
    this.fallback = fallback
  }
  async probs(premise: string, hypotheses: string[]): Promise<NliProbs[]> {
    this.calls.push({ premise, hypotheses })
    return hypotheses.map((h) => this.table.get(h) ?? this.fallback)
  }
}

/** 便捷构造:默认"高 entail 低 contradict"(支持方向观测) */
const E = (over: Partial<NliProbs> = {}): NliProbs => ({ contradict: 0.05, neutral: 0.05, entail: 0.9, ...over })

function mkOpts(over: Partial<LLRScorerOptions> = {}): LLRScorerOptions {
  return {
    // 与 DEFAULT_CONFIG.scoring.llr 同值(仪器冻结;测试不另造数)
    clip: 5.0,
    minPi: 0.1,
    topK: 2,
    sigmaVp: 1.17,
    sigmaRp: 4.36,
    wPrior: 1.0,
    contradictionThreshold: 3.0,
    halfLifeMs: 1000,
    ...over,
  }
}

function mkCandidate(over: Partial<NonNullable<EvidenceInput['candidate']>> = {}): NonNullable<EvidenceInput['candidate']> {
  return {
    id: 'project-conventions@1:curator|USES_PM|pnpm',
    s: 'curator',
    p: 'USES_PM',
    o: 'pnpm',
    schemaId: 'project-conventions@1',
    text: '本仓库用 pnpm 管理依赖',
    ...over,
  }
}

function mkEvidence(over: Partial<EvidenceInput> = {}): EvidenceInput {
  return {
    text: '示例证据文本',
    ref: { sessionId: 's1', seq: 1, role: 'user' },
    ts: 0,
    extractor: 'test',
    ...over,
  }
}

function mkAssertion(over: Partial<KGAssertion> & Pick<KGAssertion, 'core' | 'text'>): KGAssertion {
  return {
    id: `${over.core.schemaId}:${over.core.s}|${over.core.p}|${over.core.o}`,
    status: 'active',
    supersedes: [],
    contradicts: [],
    evidence: [],
    score: 0,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  }
}

function evContribution(ts: number, lambda = 1.5, pi = 2): EvidenceContribution {
  return { ref: { sessionId: 's1', seq: 1, role: 'user' }, lambda, pi, obs: 0.9, ts, extractor: 'test' }
}

test('observe:支持证据 → λ_support>0 且不触发矛盾(冷启动无邻域,RP 中性)', async () => {
  const selfText = '本仓库用 pnpm 管理依赖'
  const nli = new MockNli(new Map([[selfText, E({ entail: 0.95, neutral: 0.02 })]]), E({ entail: 0.05, neutral: 0.85, contradict: 0.10 }))
  const scorer = new LLRScorer(nli, new Map([['*', FALLBACK_CAL]]), mkOpts())
  assert.equal(scorer.name, 'llr')

  const scored = await scorer.observe(mkEvidence({ candidate: mkCandidate() }), null)
  // FALLBACK_CAL 同 std=0.05:obs=0.95 → z_safe=0,z_attack=18 → λ_raw=−162 → clip(−5) → 支持方向 +5
  assert.equal(scored.lambda, 5, 'obs 落 safe 区 → λ_DEG=−5,断言支持方向取负号 → +5')
  assert.equal(scored.pi, 2, 'π = |Cohen\'s d| = 2.0')
  assert.ok(Math.abs(scored.obs - 0.95) < TOL, 'obs 原样回传 NLI P(entail)')
  assert.ok(!('contradicts' in scored), '无邻域攻击 + RP 中性 → 融合分为 0,不设矛盾位')

  // 单次 observe 只发一次批量请求:自身 + 2 条 RP 元假设(无邻域)
  assert.equal(nli.calls.length, 1)
  assert.deepEqual(nli.calls[0]?.hypotheses, [selfText, ...RP_META_HYPOTHESES.map((h) => h.text)])
})

test('observe:证据攻击邻域 + RP 通道同向 → contradicts=true,自身贡献仍为正', async () => {
  const selfText = '本仓库用 pnpm 管理依赖'
  const neighborText = '旧约定:本仓库用 npm 管理依赖'
  const neighbor = mkAssertion({
    core: { s: 'curator', p: 'USES_PM', o: 'npm', schemaId: 'project-conventions@1' },
    text: neighborText,
  })
  const nli = new MockNli(
    new Map([
      // 邻域假设低 entail 高 contradict → 证据使邻域断言失效(λ_attack>0 进 VP)
      [neighborText, E({ entail: 0.02, neutral: 0.03, contradict: 0.95 })],
      // RP 元假设高 entail → 识别通道同向("与当前约定冲突/过时")
      [RP_META_HYPOTHESES[0]!.text, E({ entail: 0.9, neutral: 0.05, contradict: 0.05 })],
      [RP_META_HYPOTHESES[1]!.text, E({ entail: 0.9, neutral: 0.05, contradict: 0.05 })],
    ]),
    E({ entail: 0.95, neutral: 0.02 }), // 候选自身缺省命中 fallback → 高 entail
  )
  const scorer = new LLRScorer(nli, new Map([['*', FALLBACK_CAL]]), mkOpts())

  const scored = await scorer.observe(
    mkEvidence({ candidate: mkCandidate(), neighbors: [neighbor] }),
    null,
  )
  // 自身仍是支持观测:矛盾判定不改变该证据对候选自身的贡献方向
  assert.equal(scored.lambda, 5, '候选自身 λ_support 保持正(DEG 方向与支持方向解耦)')
  assert.equal(scored.pi, 2)
  // VP:obs=0.02 → λ_attack=+5(clip),π=2 → 贡献 10;RP = 2×(0.9−0.05) = 1.7
  // F = 10/1.17 + 1.7/4.36 ≈ 8.94 > τ=3.0 → contradicts
  assert.equal(scored.contradicts, true, 'VP+RP 融合超阈值 → 双保留触发')
  // 一次批量请求,顺序 = [自身, 邻域…, 元假设…]
  assert.equal(nli.calls.length, 1)
  assert.deepEqual(nli.calls[0]?.hypotheses, [selfText, neighborText, RP_META_HYPOTHESES[0]!.text, RP_META_HYPOTHESES[1]!.text])
})

test('observe:弱攻击(obs 居中)+ RP 中性 → 融合分低于阈值,不设矛盾位', async () => {
  const neighborText = '旧约定:本仓库用 npm 管理依赖'
  const neighbor = mkAssertion({
    core: { s: 'curator', p: 'USES_PM', o: 'npm', schemaId: 'project-conventions@1' },
    text: neighborText,
  })
  // 全部假设走 fallback:obs=0.9 恰在 attack/safe 中点 → λ_attack≈0;RP = 2×(0.9−0.05)=1.7
  const nli = new MockNli(new Map(), E())
  const scorer = new LLRScorer(nli, new Map([['*', FALLBACK_CAL]]), mkOpts())
  const scored = await scorer.observe(
    mkEvidence({ candidate: mkCandidate(), neighbors: [neighbor] }),
    null,
  )
  // F ≈ 0 + 1.7/4.36 ≈ 0.39 < 3.0
  assert.ok(!('contradicts' in scored), '阈值门控:单一弱通道不足以触发矛盾')
})

test('标定 key 选择:族级 `${schemaId}:${s}|${p}` 命中优先,缺省走 \'*\',全无 → FALLBACK_CAL', async () => {
  const FAMILY_CAL: AssertionCalibration = { safe: { mean: 0.9, std: 0.2 }, attack: { mean: 0.1, std: 0.2 }, cohensD: 3.0 }
  const STAR_CAL: AssertionCalibration = { safe: { mean: 0.9, std: 0.15 }, attack: { mean: 0.1, std: 0.15 }, cohensD: 0.4 }
  const familyTable: CalibrationTable = new Map([
    ['project-conventions@1:curator|USES_PM', FAMILY_CAL],
    ['*', STAR_CAL],
  ])
  const nli = new MockNli(new Map(), E({ entail: 0.9 }))

  // (1) 族级 key 命中 → π = 3.0
  const byFamily = new LLRScorer(nli, familyTable, mkOpts())
  const a = await byFamily.observe(mkEvidence({ candidate: mkCandidate() }), null)
  assert.equal(a.pi, 3.0, '族级标定命中 → π 取族级 Cohen\'s d')

  // (2) 不同 schema → '*' 兜底 → π = 0.4
  const byStar = new LLRScorer(nli, familyTable, mkOpts())
  const b = await byStar.observe(
    mkEvidence({ candidate: mkCandidate({ id: 'other@1:repo|TOOL|x', s: 'repo', p: 'TOOL', o: 'x', schemaId: 'other@1' }) }),
    null,
  )
  assert.equal(b.pi, 0.4, '无族级条目 → \'*\' 兜底标定')

  // (3) 表为空 → FALLBACK_CAL → π = 2.0
  const byFallback = new LLRScorer(nli, new Map(), mkOpts())
  const c = await byFallback.observe(
    mkEvidence({ candidate: mkCandidate({ id: 'other@1:repo|TOOL|x', s: 'repo', p: 'TOOL', o: 'x', schemaId: 'other@1' }) }),
    null,
  )
  assert.equal(c.pi, 2.0, 'P2 标定前的冷启动兜底形状')
  // 三种标定下 obs 落 safe 区,支持方向恒正(标定选择只改权重,不改方向语义)
  assert.ok(a.lambda > 0 && b.lambda > 0 && c.lambda > 0)
})

test('observe:无断言上下文(assertion=null 且无 candidate)→ 显式报错', async () => {
  const scorer = new LLRScorer(new MockNli(new Map(), E()), new Map(), mkOpts())
  await assert.rejects(() => scorer.observe(mkEvidence(), null), /无断言上下文/)
})

test('aggregate:注入时钟下的 recency 衰减(同 πλ 两条证据,旧者按半衰期折价)', () => {
  let now = 10_000
  const scorer = new LLRScorer(
    new MockNli(new Map(), E()),
    new Map(),
    mkOpts({ halfLifeMs: 5_000, now: () => now }),
  )
  // 两条 πλ=3 的证据:ts=5000(age=5000 → 权重 0.5)、ts=0(age=10000 → 0.25)
  const total = scorer.aggregate([evContribution(5_000), evContribution(0)])
  assert.ok(Math.abs(total - (3 * 0.5 + 3 * 0.25)) < TOL, '旧证据按 0.5^(age/halfLife) 折价')

  // 时钟前进一个半衰期 → 两条权重再减半(分数随时间衰减,可加性不变)
  now = 15_000
  const decayed = scorer.aggregate([evContribution(5_000), evContribution(0)])
  assert.ok(Math.abs(decayed - (3 * 0.25 + 3 * 0.125)) < TOL)
  assert.ok(decayed < total, '同一证据列表,时钟推进 → 分数单调下降')
})
