// H2 试点三门的单测(2026-10-01):中性门 / obsKind 观测标量 / 族级校准降级 + store 修复。
// 全部用确定性 mock NliBackend,零外部依赖。
import test from 'node:test'
import assert from 'node:assert/strict'
import { LLRScorer, RP_META_HYPOTHESES, type CalibrationTable } from '../src/scoring/llr-scorer.ts'
import type { NliBackend, NliProbs } from '../src/scoring/nli.ts'
import { perAssertionLLR } from '../src/scoring/llr.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'
import type { EvidenceContribution, KGAssertion } from '../src/model.ts'

const CAL_GOOD = {
  safe: { mean: 0.95, std: 0.05 },
  attack: { mean: 0.05, std: 0.05 },
  neutral: { mean: 0.5, std: 0.12 },
  cohensD: 4.0,
}
const CAL_WEAK = { safe: { mean: 0.7, std: 0.4 }, attack: { mean: 0.6, std: 0.4 }, cohensD: 0.42 }

function mockNli(map: (h: string) => NliProbs, log?: string[][]): NliBackend {
  return {
    modelId: 'mock',
    async probs(premise: string, hyps: string[]) {
      log?.push(hyps)
      return hyps.map(map)
    },
  }
}

function makeScorer(opts: Partial<ConstructorParameters<typeof LLRScorer>[2]> = {}, cal: CalibrationTable = new Map([['projconv:repo|pm', CAL_GOOD]])) {
  return new LLRScorer(mockNli(() => ({ entail: 0.95, neutral: 0.04, contradict: 0.01 })), cal, {
    clip: 5, minPi: 0.1, topK: 2, sigmaVp: 1.17, sigmaRp: 4.36, wPrior: 1,
    contradictionThreshold: 3.0, halfLifeMs: 0, obsKind: 'diff', ...opts,
  })
}

const EV = {
  text: 'we use pnpm here', ref: { sessionId: 's1', seq: 1, role: 'user' as const },
  ts: 0, extractor: 'test',
  candidate: { id: 'projconv:repo|pm|pnpm', s: 'repo', p: 'pm', o: 'pnpm', schemaId: 'projconv', text: 'The repo uses pnpm.' },
}

test('中性门:观测落中性主导区 → λ=0(既不支持也不攻击)', () => {
  const gated = perAssertionLLR(0.5, CAL_GOOD)
  assert.ok(Math.abs(gated.lambda) < 1e-9, `中性区 λ 应为 0,得到 ${gated.lambda}`)
  // 无 neutral 时不设门(旧行为保持)
  const legacy = perAssertionLLR(0.5, { safe: CAL_GOOD.safe, attack: CAL_GOOD.attack, cohensD: 4 })
  assert.ok(legacy.lambda !== 0, '无中性高斯时 λ 不清零')
  // 两端行为不变
  assert.ok(perAssertionLLR(0.05, CAL_GOOD).lambda > 0)
  assert.ok(perAssertionLLR(0.95, CAL_GOOD).lambda < 0)
})

test('obsKind=diff:观测取 entail − contradict', async () => {
  const scorer = new LLRScorer(
    mockNli(() => ({ entail: 0.6, neutral: 0.05, contradict: 0.55 })),
    new Map([['projconv:repo|pm', CAL_GOOD]]),
    { clip: 5, minPi: 0.1, topK: 2, sigmaVp: 1.17, sigmaRp: 4.36, wPrior: 1, contradictionThreshold: 3, halfLifeMs: 0, obsKind: 'diff' },
  )
  const out = await scorer.observe(EV, null)
  // obs = 0.6 − 0.55 = 0.05 → attack 区 → 支持方向 λ 取负后为负(diff 模式下该证据被判为攻击自身)
  assert.ok(Math.abs(out.obs - 0.05) < 1e-9, `obs 应为 0.05,得到 ${out.obs}`)
  assert.ok(out.lambda < 0, 'diff 观测落在 attack 区 → 支持贡献为负')
})

test('族级校准门:|d| < minCalibrationD → 降级 simple 语义(λ=π=1,无 contradicts,单次 NLI)', async () => {
  const calls: number[] = []
  const scorer = new LLRScorer(
    { modelId: 'm', probs: async (_p, hyps) => { calls.push(hyps.length); return hyps.map(() => ({ entail: 0.5, neutral: 0.5, contradict: 0.0 })) } },
    new Map([['projconv:repo|weak', CAL_WEAK]]),
    { clip: 5, minPi: 0.1, topK: 2, sigmaVp: 1.17, sigmaRp: 4.36, wPrior: 1, contradictionThreshold: 3, halfLifeMs: 0, minCalibrationD: 2.0 },
  )
  const ev = { ...EV, candidate: { ...EV.candidate, id: 'projconv:repo|weak|x', p: 'weak' } }
  const out = await scorer.observe(ev, null)
  assert.equal(out.lambda, 1, '弱分离族降级:λ=1(simple 等价)')
  assert.equal(out.pi, 1)
  assert.equal(out.contradicts, undefined, '降级族不判矛盾')
  assert.equal(calls.length, 1, '降级路径只发一次 NLI(自身)')
})

test('RP 元假设默认为英文且可覆写', async () => {
  assert.match(RP_META_HYPOTHESES[0].text, /conflicts with/, '默认 RP 应为英文')
  const seen: string[] = []
  const scorer = new LLRScorer(
    { modelId: 'm', probs: async (_p, hyps) => { seen.push(...hyps); return hyps.map(() => ({ entail: 0.5, neutral: 0.5, contradict: 0 })) } },
    new Map([['projconv:repo|pm', CAL_GOOD]]),
    { clip: 5, minPi: 0.1, topK: 2, sigmaVp: 1.17, sigmaRp: 4.36, wPrior: 1, contradictionThreshold: 3, halfLifeMs: 0, obsKind: 'diff',
      rpHypotheses: [{ text: 'CUSTOM-RP', rigidity: 1 }] },
  )
  await scorer.observe(EV, null)
  assert.ok(seen.includes('CUSTOM-RP'), '自定义 RP 元假设应进入 NLI 批')
})

function contribution(sessionId: string, lambda = 1, ts = 0): EvidenceContribution {
  return { ref: { sessionId, seq: 1, role: 'user' }, lambda, pi: 1, obs: 1, ts, extractor: 't' }
}

function assertionOf(id: string, over: Partial<KGAssertion> = {}): KGAssertion {
  return {
    id, core: { s: 'repo', p: 'pm', o: id, schemaId: 'projconv' }, text: `t ${id}`,
    status: 'active', supersedes: [], contradicts: [], evidence: [contribution('s1')],
    score: 1, createdAt: 0, updatedAt: 0, ...over,
  }
}

test('store:revoke 后悬空 contradicts 链被清理(直写与 fold 重放一致)', () => {
  const store = SqliteCuratorStore.memory({ aggregate: (e) => e.length })
  store.applyWrite({ kind: 'write', ts: 0, assertion: { id: 'a', core: { s: 'repo', p: 'pm', o: 'a', schemaId: 'projconv' }, text: 'A' }, contribution: contribution('good'), provenance: [], extraction: { extractor: 't', confidence: 1 }, score: { engine: 'simple', value: 1 }, contradicts: ['b'] })
  store.applyWrite({ kind: 'write', ts: 0, assertion: { id: 'b', core: { s: 'repo', p: 'pm', o: 'b', schemaId: 'projconv' }, text: 'B' }, contribution: contribution('bad'), provenance: [], extraction: { extractor: 't', confidence: 1 }, score: { engine: 'simple', value: 1 } })
  // b 与 a 互为矛盾链(applyLinks 建立双向)
  store.revoke({ sessionId: 'bad' })
  const a = store.get('a')!
  assert.equal(a.status, 'active')
  assert.ok(!a.contradicts.includes('b'), `撤销 b 后 a 的 contradicts 不应再含 b: ${JSON.stringify(a.contradicts)}`)
  // fold 重放等价
  store.rebuild()
  assert.ok(!store.get('a')!.contradicts.includes('b'), '重放后同样无悬空链')
})

test('store:search 按引擎聚合重算分数(快照过时时刷新)', () => {
  let count = 0
  const store = SqliteCuratorStore.memory({ aggregate: (e) => { count++; return e.length * 10 } })
  store.applyWrite({ kind: 'write', ts: 0, assertion: { id: 'x', core: { s: 'repo', p: 'pm', o: 'x', schemaId: 'projconv' }, text: 'unique query token alpha' }, contribution: contribution('s1'), provenance: [], extraction: { extractor: 't', confidence: 1 }, score: { engine: 'simple', value: 1 } })
  const hits = store.search('unique query token', 5)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].score, 10, 'search 应用 aggregate 重算分数')
  assert.ok(count >= 1)
  void makeScorer
})

test('store:search 不写库——重算值只用于返回与排序,存储分保持写入时点快照', () => {
  let clock = 1000
  const store = SqliteCuratorStore.memory({ aggregate: (e) => e.length * clock })
  store.applyWrite({ kind: 'write', ts: 0, assertion: { id: 'x', core: { s: 'repo', p: 'pm', o: 'x', schemaId: 'projconv' }, text: 'unique query token alpha' }, contribution: contribution('s1'), provenance: [], extraction: { extractor: 't', confidence: 1 }, score: { engine: 'simple', value: 1 } })
  clock = 2000 // 时钟推进 → live 分漂移(此前每个命中每次检索都会回写一次)
  let upserts = 0
  const upsert = store.upsert.bind(store)
  store.upsert = (a) => { upserts++; upsert(a) }
  const first = store.search('unique query token', 5)
  const second = store.search('unique query token', 5)
  assert.equal(first[0]?.score, 2000, '返回值用重算的 live 分')
  assert.equal(second[0]?.score, 2000)
  assert.equal(upserts, 0, '检索不回写视图')
  assert.equal(store.get('x')?.score, 1000, '存储分保持最近一次写入时点的快照')
})
