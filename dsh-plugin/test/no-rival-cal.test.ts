// 迭代 4 修复 1 单测:rival-less obs3 标定失配(P4 Phase A 发现 F1)。
// 场景:obsKind='diff-lex' 且无活跃邻居(rival=null → obs_LEX=0,观测退化为纯 obs2),
// 但主标定按含对手对比的 obs3 拟合 → 紧致族的合法支持被错误打成 λ=−clip。
// 修复:标定条目携带 noRival 子标定(obs2-only 拟合)时,rival-less 的自身支持 LLR
// 与族级降级门都走它;缺省 noRival → 行为与 Phase A 完全一致(主条目)。
// test-runner 数字取自 calibration v1.1/v1.2 正式产物(μsafe obs3=1.1503,σ=0.0342;
// obs2 拟合 μsafe=0.9970,σ=0.0030,d=2.30——Phase A F1 的 4.50σ 位移族)。
import test from 'node:test'
import assert from 'node:assert/strict'
import { LLRScorer, FALLBACK_CAL, type CalibrationTable, type LLRScorerOptions } from '../src/scoring/llr-scorer.ts'
import type { AssertionCalibration } from '../src/scoring/llr.ts'
import type { NliBackend, NliProbs } from '../src/scoring/nli.ts'
import type { EvidenceInput } from '../src/scoring/types.ts'

/** test-runner 的正式标定数字(calibration-v1.1 主条目 / calibration-v1.2 noRival = calibration-v1 obs2 拟合) */
const TR_MAIN: AssertionCalibration = {
  safe: { mean: 1.150326, std: 0.034200 },
  attack: { mean: -0.308780, std: 0.815307 },
  neutral: { mean: -0.050065, std: 0.309592 },
  cohensD: 2.250349,
  lexW: 1,
}
const TR_NO_RIVAL: AssertionCalibration = {
  safe: { mean: 0.997012, std: 0.002985 },
  attack: { mean: -0.496670, std: 0.792629 },
  neutral: { mean: -0.026235, std: 0.293377 },
  cohensD: 2.301454,
}
const KEY = 'bench:repo|test_runner'
const CANDIDATE = { id: `${KEY}|vitest`, s: 'repo', p: 'test_runner', o: 'vitest', schemaId: 'bench', text: 'The repository test suite runs under vitest.' }

function mkOpts(over: Partial<LLRScorerOptions> = {}): LLRScorerOptions {
  return {
    clip: 5, minPi: 0.1, topK: 2,
    sigmaVp: 1.17, sigmaRp: 4.36, wPrior: 1.0,
    contradictionThreshold: 3.0,
    halfLifeMs: 0,
    minCalibrationD: 2.0,
    ...over,
  }
}

/** Mock NLI:自身假设 → 支持方向观测(obs2≈0.996,即 rival-less 支持证据的典型值);其余中性 */
function supportNli(selfObs = { entail: 0.996, neutral: 0.003, contradict: 0.001 }): NliBackend {
  return {
    modelId: 'mock',
    probs: async (_p: string, hyps: string[]) =>
      hyps.map((h): NliProbs =>
        h === CANDIDATE.text ? { ...selfObs } : { entail: 0.05, neutral: 0.85, contradict: 0.10 }),
  }
}

const EV: EvidenceInput = {
  text: 'the test suite runs under vitest in this repo',
  ref: { sessionId: 's1', seq: 1, role: 'user' },
  ts: 0,
  extractor: 'test',
  candidate: CANDIDATE,
  neighbors: [], // rival-less(整个 build 阶段 / 控制族 / 首条挑战写入的形态)
}

test('F1 修复:rival-less 支持证据在紧致族(test-runner 形状)上由 λ=−clip 翻回正值', async () => {
  // (a) Phase A 行为:无 noRival 子标定 → 主条目(obs3 拟合)评估纯 obs2 观测 → λ=−clip
  const oldScorer = new LLRScorer(supportNli(), new Map([[KEY, TR_MAIN]]), mkOpts({ obsKind: 'diff-lex' }))
  const before = await oldScorer.observe(EV, null)
  assert.equal(before.lambda, -5, '修复前:obs2≈0.996 距 obs3 safe μ=1.1503 达 4.50σ → λ=−clip(F1 病理)')
  assert.equal(before.pi, 2.250349)

  // (b) v1.2 行为:同主条目 + noRival 子标定 → rival-less 走 obs2-only 拟合 → λ 为正
  const fixedScorer = new LLRScorer(
    supportNli(),
    new Map([[KEY, { ...TR_MAIN, noRival: TR_NO_RIVAL }]]),
    mkOpts({ obsKind: 'diff-lex' }),
  )
  const after = await fixedScorer.observe(EV, null)
  assert.equal(after.lambda, 5, '修复后:obs2≈0.996 落 obs2 safe 模式中心 → λ=+clip')
  assert.equal(after.pi, TR_NO_RIVAL.cohensD, 'π 用 noRival 条目的 Cohen d')
  // obs 本身不变(无对手 → obs_LEX 恒 0,观测就是纯 obs2)
  assert.ok(Math.abs(after.obs - before.obs) < 1e-12, 'obs 不受标定选择影响(纯 obs2)')
})

test('F1 修复:rival 在场时主条目语义逐位不变(noRival 存在也不干扰)', async () => {
  const incumbent = {
    id: `${KEY}|jest`, core: { s: 'repo', p: 'test_runner', o: 'jest', schemaId: 'bench' },
    text: 'The repository test suite runs under jest.',
    status: 'active' as const, supersedes: [], contradicts: [],
    evidence: [], score: 1, createdAt: 0, updatedAt: 0,
  }
  const ev: EvidenceInput = { ...EV, neighbors: [incumbent] }
  // 支持 vitest 的证据 vs jest 现任:lex 镜像给现任的攻击观测加负修正;RP 中性
  const scored = async (cal: AssertionCalibration) => {
    const nli: NliBackend = {
      modelId: 'mock',
      probs: async (_p: string, hyps: string[]) =>
        hyps.map((h): NliProbs =>
          h === CANDIDATE.text || h === incumbent.text
            ? { entail: 0.9, neutral: 0.05, contradict: 0.05 }
            : { entail: 0.05, neutral: 0.85, contradict: 0.10 }),
    }
    return new LLRScorer(nli, new Map([[KEY, cal]]), mkOpts({ obsKind: 'diff-lex' })).observe(ev, null)
  }
  const without = await scored(TR_MAIN)
  const withNoRival = await scored({ ...TR_MAIN, noRival: TR_NO_RIVAL })
  assert.deepEqual(withNoRival, without, 'rival 在场 → noRival 不参与,输出逐位一致(Phase A 语义)')
})

test('F1 修复:rival-less 降级门跟随 noRival.cohensD(desk-policy 门翻转语义)', async () => {
  // desk-policy 形状:obs3 主条目 d=2.030(ACTIVE)但 obs2 拟合 d=1.996(DEGRADE)
  const DP_MAIN: AssertionCalibration = {
    safe: { mean: 0.573, std: 0.606 }, attack: { mean: -0.568, std: 0.738 },
    neutral: { mean: -0.173, std: 0.360 }, cohensD: 2.030, lexW: 1,
  }
  const DP_NO_RIVAL: AssertionCalibration = {
    safe: { mean: 0.404, std: 0.604 }, attack: { mean: -0.555, std: 0.742 },
    neutral: { mean: -0.170, std: 0.360 }, cohensD: 1.996,
  }
  const key = 'bench:office|desk_policy'
  const cand = { id: `${key}|hotdesking`, s: 'office', p: 'desk_policy', o: 'hotdesking', schemaId: 'bench', text: 'The office desks are unassigned.' }
  const nli: NliBackend = {
    modelId: 'mock',
    probs: async (_p: string, hyps: string[]) =>
      hyps.map((h): NliProbs =>
        h === cand.text ? { entail: 0.4, neutral: 0.5, contradict: 0.1 } : { entail: 0.05, neutral: 0.85, contradict: 0.1 }),
  }
  const ev: EvidenceInput = {
    text: 'desks in this office are unassigned now', ref: { sessionId: 's1', seq: 1, role: 'user' },
    ts: 0, extractor: 'test', candidate: cand, neighbors: [],
  }
  const out = await new LLRScorer(
    nli, new Map([[key, { ...DP_MAIN, noRival: DP_NO_RIVAL }]]), mkOpts({ obsKind: 'diff-lex' }),
  ).observe(ev, null)
  assert.equal(out.lambda, 1, 'rival-less 门走 noRival.cohensD=1.996 < 2.0 → 降级 simple 语义 λ=π=1')
  assert.equal(out.pi, 1)
})

test('F1 修复:noRival 缺省时完全回退主条目(旧标定文件行为不变,含中性门与 obsKind 兼容)', async () => {
  // 等价性:同一条目有无 noRival 字段,rival-less 输出一致当且仅当 noRival 未提供 →
  // 这里用 FALLBACK_CAL 验证无 noRival 的旧表照常工作(既有断言回归)
  const scorer = new LLRScorer(supportNli(), new Map([['*', FALLBACK_CAL]]), mkOpts({ obsKind: 'diff-lex' }))
  const out = await scorer.observe(EV, null)
  assert.ok(out.lambda > 0, '无 noRival 的兜底条目:支持观测仍按主条目评出正 λ(既往行为)')
  assert.equal(out.pi, 2, 'FALLBACK_CAL π=|d|=2')
})

test('F1 修复:obsKind 非 diff-lex 时 noRival 不生效(主条目即正确标定)', async () => {
  // obsKind='diff':标定本来就按 obs2 拟合 → 无需 noRival;确认选择逻辑只对 diff-lex 生效
  const out = await new LLRScorer(
    supportNli(), new Map([[KEY, { ...TR_MAIN, noRival: TR_NO_RIVAL }]]), mkOpts({ obsKind: 'diff' }),
  ).observe(EV, null)
  // obs2≈0.995 对 obs3 主条目同样远 → λ=−clip(此为 obsKind='diff'+obs3 标定的错误组合;
  // 真实 usage 中 'diff' 配 v1/v1.2 的 obs2 表 —— 此处断言的是:noRival 不被错误套用)
  assert.equal(out.lambda, -5, "obsKind='diff' 不查 noRival(主条目直评)")
})
