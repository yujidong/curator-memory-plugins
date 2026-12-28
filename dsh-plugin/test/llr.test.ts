// LLR 数学单测(node --test,零依赖)。期望值部分取自 DEG 公式的解析值,便于对拍。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  logGaussianPdf,
  perAssertionLLR,
  fuseSignals,
  fuseChannels,
  decayBeliefStep,
  recencyWeight,
  aggregateContributions,
} from '../src/scoring/llr.ts'
import { toNliProbs } from '../src/scoring/nli.ts'
import { sanitizeEvent, assertExportClean } from '../src/sanitizer.ts'
import { fnv1a } from '../src/inject/pre-step.ts'
import { renderMemoryBlock, scoreBand, estimateTokens } from '../src/retrieval/render.ts'
import type { EvidenceContribution, KGAssertion } from '../src/model.ts'
import { pinnedSyntheticPrivatePolicy } from './fixtures/synthetic-private-policy.ts'

const TOL = 1e-9

test('logGaussianPdf: N(0,1) 在 0 处 = -0.5·ln(2π)(与 scipy 对拍)', () => {
  assert.ok(Math.abs(logGaussianPdf(0, { mean: 0, std: 1 }) - (-0.9189385332046727)) < TOL)
  // 平移不变性:x=μ 处的密度与 μ 无关
  assert.ok(Math.abs(logGaussianPdf(3, { mean: 3, std: 1 }) - logGaussianPdf(0, { mean: 0, std: 1 })) < TOL)
})

test('perAssertionLLR:符号、截断与 π 下限', () => {
  // attack 高斯在低 entail 处密度更高 → 矛盾观测(obs→0)应给出正 λ(支持"断言被攻击")
  const cal = {
    safe: { mean: 0.9, std: 0.1 },
    attack: { mean: 0.1, std: 0.1 },
    cohensD: 2.0,
  }
  const contra = perAssertionLLR(0.1, cal, 5.0, 0.1)
  assert.ok(contra.lambda > 0, '矛盾观测应得正 λ')
  const support = perAssertionLLR(0.9, cal, 5.0, 0.1)
  assert.ok(support.lambda < 0, '一致观测应得负 λ')
  assert.ok(Math.abs(support.pi - 2.0) < TOL, 'π = |Cohen\'s d|')
  // d=0 → π 取下限
  const cold = perAssertionLLR(0.5, { ...cal, cohensD: 0 }, 5.0, 0.1)
  assert.ok(Math.abs(cold.pi - 0.1) < TOL)
  // 极端观测触发 ±clip
  const extreme = perAssertionLLR(0.0, cal, 1.5, 0.1)
  assert.ok(Math.abs(extreme.lambda) <= 1.5 + TOL, 'λ 被截断在 ±clip')
})

test('fuseSignals:topK 稀疏融合只取正信号 top-k;0 = 全信号求和', () => {
  const signals = [
    { lambda: 3, pi: 1 },
    { lambda: -2, pi: 1 },
    { lambda: 1, pi: 1 },
    { lambda: 2, pi: 1 },
  ]
  assert.ok(Math.abs(fuseSignals(signals, 2) - 5) < TOL, 'top-2 正信号 = 3+2')
  assert.ok(Math.abs(fuseSignals(signals, 0) - 4) < TOL, '全和 = 3-2+1+2')
})

test('fuseChannels:z 归一加权和', () => {
  assert.ok(Math.abs(fuseChannels(10, 8, { sigmaVp: 2, sigmaRp: 4, wPrior: 2 }) - 9) < TOL)
})

test('decayBeliefStep:观测更新→基率衰减→clamp(DEG TemporalBeliefState 数学)', () => {
  // p=0.5, obs=1, lr=0.3 → 0.65;再向 base=0.5 衰减 decay=0.02 → 0.647
  const next = decayBeliefStep(0.5, 1, { learningRate: 0.3, decayRate: 0.02, baseRate: 0.5 })
  assert.ok(Math.abs(next - 0.647) < TOL)
  assert.ok(decayBeliefStep(0.5, 1, { learningRate: 1, decayRate: 0, baseRate: 0 }) <= 0.99)
  assert.ok(decayBeliefStep(0.5, 1, { learningRate: 1, decayRate: 0, baseRate: 0.5 }) >= 0.01)
})

test('recencyWeight:半衰期语义', () => {
  assert.ok(Math.abs(recencyWeight(1000, 1000) - 0.5) < TOL)
  assert.ok(Math.abs(recencyWeight(0, 1000) - 1) < TOL)
  assert.equal(recencyWeight(-5, 1000), 1, '未来时间戳按 0 龄处理')
  assert.equal(recencyWeight(12345, 0), 1, 'halfLife=0 关闭时效')
})

function ev(lambda: number, pi: number, ts: number, sessionId = 's1', seq = 1): EvidenceContribution {
  return { ref: { sessionId, seq, role: 'user' }, lambda, pi, obs: 0.9, ts, extractor: 'test' }
}

test('aggregateContributions:可加性与源撤销(过滤即撤销,无需重标定)', () => {
  const now = 10_000
  const evidence = [ev(2, 1, 0, 's1', 1), ev(-1, 1, 0, 's2', 5), ev(1.5, 2, now, 's1', 9)]
  const total = aggregateContributions(evidence, { now })
  assert.ok(Math.abs(total - (2 - 1 + 3)) < TOL, '无时效(halfLife 缺省 0)→ 纯 Σ πλ')

  // 撤销 s1 全部贡献 → 只剩 s2 的 -1
  const after = aggregateContributions(evidence.filter((e) => e.ref.sessionId !== 's1'), { now })
  assert.ok(Math.abs(after - -1) < TOL)

  // 撤销 (s1, seq=9) 单点
  const afterOne = aggregateContributions(evidence.filter((e) => !(e.ref.sessionId === 's1' && e.ref.seq === 9)), { now })
  assert.ok(Math.abs(afterOne - 1) < TOL)

  // 时效:age=半衰期 → 该证据贡献减半
  const decayed = aggregateContributions([ev(2, 1, 0)], { now: 1000, halfLifeMs: 1000 })
  assert.ok(Math.abs(decayed - 1) < TOL)
})

test('toNliProbs:DEG 标签顺序陷阱的统一出口', () => {
  const raw = [0.2, 0.5, 0.3]
  // 标定侧映射(entail=2)vs DEG 运行时错误映射(entail=1)必须显式传入,不可裸读
  const cal = toNliProbs(raw, { entail: 2, neutral: 0, contradict: 1 })
  assert.equal(cal.entail, 0.3)
  const wrong = toNliProbs(raw, { entail: 1, neutral: 0, contradict: 2 })
  assert.equal(wrong.entail, 0.5, '不同映射得不同结果——这正是 DEG 的坑,靠显式映射消除')
})

test('sanitizer:路径关卡默认拒绝,大小写与反斜杠不绕过', () => {
  const opts = pinnedSyntheticPrivatePolicy()
  const mixedCasePath = ['C:', 'Users', 'synthetic-user', 'teaching', 'synthetic-private-course'].join('/')
  const backslashPath = ['C:', 'Users', 'SYNTHETIC-PRIVATE-COURSE', 'fall'].join('\\')
  const allowedPath = ['C:', 'Users', 'synthetic-user', 'projects', 'curator'].join('/')
  assert.equal(sanitizeEvent({ cwd: mixedCasePath, content: 'hi' }, opts).ok, false)
  assert.equal(sanitizeEvent({ cwd: backslashPath, content: 'hi' }, opts).ok, false)
  assert.equal(sanitizeEvent({ filePaths: ['/tmp/Synthetic-Private-Course-2026.xlsx'], content: 'hi' }, opts).ok, false)
  assert.equal(sanitizeEvent({ cwd: allowedPath, content: 'hi' }, opts).ok, true)
  assert.throws(() => assertExportClean({ cwd: '/data/Synthetic-Private-Course', content: 'hi' }, opts), /export blocked/)
})

test('注入渲染:预算截断 + 分数带 + 矛盾标注', () => {
  const mk = (id: string, score: number, contradicts: string[] = []): KGAssertion => ({
    id,
    core: { s: 'repo', p: 'USES', o: 'pnpm', schemaId: 'pc@1' },
    text: `仓库 curator 用 pnpm 而非 npm(${id})`,
    status: 'active',
    supersedes: [],
    contradicts,
    evidence: [ev(1, 1, 0, 'sess-a', 42)],
    score,
    createdAt: 0,
    updatedAt: 0,
  })
  assert.equal(scoreBand(3), 'high')
  assert.equal(scoreBand(1), 'medium')
  assert.equal(scoreBand(0.1), 'low')

  const block = renderMemoryBlock([mk('a', 3, ['b']), mk('b', 1), mk('c', 0.1)], {
    maxTokens: 10_000,
    ref: (sid, seq) => `dsh-session:${sid}#${seq}`,
  })
  assert.ok(block.startsWith('[curator memory]'))
  assert.ok(block.includes('[high]'), '分数带渲染')
  assert.ok(block.includes('dsh-session:sess-a#42'), 'provenance 渲染')
  assert.ok(block.includes('[!矛盾:b]'), '矛盾标注')

  // 极小预算 → 只有标题,不装半条
  const tiny = renderMemoryBlock([mk('a', 3)], { maxTokens: 2 })
  assert.equal(tiny, '[curator memory]')
  assert.ok(estimateTokens('仓库') >= 2, 'CJK 估算:2 字 ≥ 2 token')
})

test('注入渲染 render_mode:weighted 显著+脚注 / lww 组内仅留最新', () => {
  // 高分 winner(ts 早)+ 低分 loser(ts 晚):weighted 看分数,lww 看时间
  const mk2 = (id: string, score: number, ts: number, contradicts: string[] = []): KGAssertion => ({
    id,
    core: { s: 'repo', p: 'USES', o: id === 'win' ? 'npm' : 'pnpm', schemaId: 'pc@1' },
    text: `仓库用 ${id === 'win' ? 'npm' : 'pnpm'}`,
    status: 'active',
    supersedes: [],
    contradicts,
    evidence: [ev(1, 1, ts, 'sess-a', 42)],
    score,
    createdAt: 0,
    updatedAt: 0,
  })
  const pair = [mk2('win', 8, 100, ['lose']), mk2('lose', 2, 900)]

  // 默认 = symmetric(现行行为不变,含矛盾标注)
  const sym = renderMemoryBlock(pair, { maxTokens: 10_000 })
  assert.ok(sym.includes('[!矛盾:lose]'), '默认模式保持现行行为')

  // weighted:高分者显著整行,低分者降为脚注(值 + 先后关系 + 矛盾标记保留)
  const w = renderMemoryBlock(pair, { maxTokens: 10_000, renderMode: 'weighted' })
  assert.ok(w.includes('- [high] 仓库用 npm'), '高分者显著行')
  assert.ok(!w.includes('- [low] 仓库用 pnpm'), '低分者不占独立槽位')
  assert.ok(w.includes('⚠ conflicting record: later claim "pnpm"'), '低分者脚注(loser 时间更晚 → later)')

  // lww:组内仅保留最新证据者(winner-only),无脚注、无矛盾标注
  const l = renderMemoryBlock(pair, { maxTokens: 10_000, renderMode: 'lww' })
  assert.ok(l.includes('仓库用 pnpm') && !l.includes('仓库用 npm'), 'lww 留最新者')
  assert.ok(!l.includes('⚠'), 'lww 无脚注')
  assert.ok(!l.includes('[!矛盾'), 'lww 无矛盾标注')

  // 链接指向列表外 → 不分组,回退 symmetric 行形(weighted 下仍带矛盾标注)
  const lone = renderMemoryBlock([mk2('win', 8, 100, ['ghost'])], { maxTokens: 10_000, renderMode: 'weighted' })
  assert.ok(lone.includes('[!矛盾:ghost]'), '列表外链接不参与分组')

  // 预算截断:整组(显著行+脚注)为原子单位,不装半组
  const cramped = renderMemoryBlock(pair, { maxTokens: 8, renderMode: 'weighted' })
  assert.equal(cramped, '[curator memory]')
})

test('fnv1a:稳定且区分内容', () => {
  assert.equal(fnv1a('abc'), fnv1a('abc'))
  assert.notEqual(fnv1a('abc'), fnv1a('abd'))
})
