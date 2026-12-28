// wrapLineage 单测(实验 25 的插件侧):谱系感知相关折减。
// 覆盖:(1) 关闭谱系 ⇒ 逐位等于 dedupeWeights(严格泛化/冻结语义);
// (2) 命题 3b 精确构造(a=3.5, c=2)三种修正的符号;(3) 多转述者 B/C/D;
// (4) 同源 ∪ 跨会话重叠合簇(无双重折减);(5) 引擎无关 + observe 透传;
// (6) 重叠度量的可分性(转述对 vs 独立佐证对)。确定性,零外部依赖。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  correlationClusters,
  correlationWeights,
  isDistinctiveToken,
  lineageOverlap,
  tokenizeQuote,
  wrapLineage,
} from '../src/scoring/lineage.ts'
import { dedupeWeights } from '../src/scoring/dedup.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import type { EvidenceContribution } from '../src/model.ts'

function c(
  sessionId: string,
  ts: number,
  lambda: number,
  quote?: string,
  pi = 1,
): EvidenceContribution {
  return { ref: { sessionId, seq: 1, role: 'user', quote }, lambda, pi, obs: 1, ts, extractor: 't' }
}

// ---- (1) 严格泛化:lineage 关闭 ⇒ 权重逐位 = dedupeWeights ----

test('lineage 关闭:correlationWeights ≡ dedupeWeights(off/first-only/1-over-k)', () => {
  const ev = [
    c('a', 1, 1, 'deploys go through scripts/build_legacy.sh'),
    c('b', 2, 1, 'the entrypoint is scripts/build.mjs'),
    c('a', 3, 1, 'confirmed: deploys use scripts/build_legacy.sh'),
    c('a', 4, 1, 'again scripts/build_legacy.sh'),
    c('b', 5, 1, 'scripts/build.mjs is the entrypoint'),
  ]
  for (const mode of ['off', 'first-only', '1-over-k'] as const) {
    assert.deepEqual(
      correlationWeights(ev, mode, null),
      dedupeWeights(ev, mode),
      `mode=${mode}`,
    )
    assert.deepEqual(
      correlationWeights(ev, mode, { threshold: 1.5 }), // 阈值不可达 ⇒ 等价关闭
      dedupeWeights(ev, mode),
      `mode=${mode} threshold>1`,
    )
  }
})

// ---- (2) 命题 3b 精确构造:e1(+a 独立)+ eA/eB(跨会话转述,各 −c)----
// a=3.5, c=2:精确后验 Δ*=a−c=+1.5;加性(无论去重与否)= a−2c = −0.5(错误符号)。

const Q_INDEP = 'checked the migration log: the entrypoint was moved during the replatform'
const Q_A = 'read the onboarding notes — deploys go through scripts/build_legacy.sh, noting it'
const Q_B = 'wired the notifier against scripts/build_legacy.sh as the old notes document'

const EV_3B = [c('src-x', 1, 3.5, Q_INDEP), c('src-a', 2, -2, Q_A), c('src-b', 3, -2, Q_B)]
const LIN = { threshold: 0.5, metric: 'distinctive-containment' as const }

test('3b 构造:无修正/仅同源去重 = −0.5(跨会话不可见);谱系 1-over-k = +0.5(符号恢复)', () => {
  const sum = (ws: number[]) => EV_3B.map((e, i) => ws[i] * e.lambda).reduce((x, y) => x + y, 0)
  assert.ok(Math.abs(sum(EV_3B.map(() => 1)) + 0.5) < 1e-12, '无修正: a−2c = −0.5')
  assert.deepEqual(correlationWeights(EV_3B, '1-over-k', null), [1, 1, 1], '去重键=sessionId,跨会话不可见')
  assert.ok(Math.abs(sum(correlationWeights(EV_3B, '1-over-k', null)) + 0.5) < 1e-12)
  assert.deepEqual(correlationWeights(EV_3B, '1-over-k', LIN), [1, 1, 1 / 2], 'A/B 共享字面量 → 合簇 (1, 1/2)')
  assert.ok(
    Math.abs(sum(correlationWeights(EV_3B, '1-over-k', LIN)) - 0.5) < 1e-12,
    '谱系 1-over-k: a−1.5c = +0.5,符号恢复',
  )
  assert.ok(
    Math.abs(sum(correlationWeights(EV_3B, '1-over-k', { ...LIN, groupMode: 'first-only' })) - 1.5) < 1e-12,
    'first-only: a−c = +1.5 = 精确后验 Δ*',
  )
})

test('3b 转述对与独立证据的重叠度可分(共享字面量 → 1;无共享 → 0)', () => {
  assert.equal(lineageOverlap(Q_A, Q_B), 1, 'scripts/build_legacy.sh 双侧唯一字面量 → 包含度 1')
  assert.equal(lineageOverlap(Q_INDEP, Q_A), 0)
  assert.equal(lineageOverlap(Q_INDEP, Q_B), 0)
  assert.equal(lineageOverlap(undefined, Q_A), 0, '无 quote → 无信号')
})

// ---- (3) 多转述者 B/C/D:簇界 = Remark 1 闭式推广 ----

test('B/C/D 多转述者:1-over-k 簇总权重 = 2−1/m;first-only 硬封顶单条', () => {
  const q = (who: string) => `${who} points the deploy at scripts/build_legacy.sh per the stale doc`
  const ev = [
    c('src-x', 1, 3.5, Q_INDEP),
    c('a', 2, -2, q('service-a')),
    c('b', 3, -2, q('service-b')),
    c('cc', 4, -2, q('service-c')),
    c('d', 5, -2, q('service-d')),
  ]
  const wK = correlationWeights(ev, '1-over-k', LIN)
  assert.deepEqual(wK, [1, 1, 1 / 4, 1 / 4, 1 / 4], 'm=4 簇:首条 1,余 1/m')
  const attackK = wK.slice(1).reduce((x, y) => x + y, 0)
  assert.ok(Math.abs(attackK - (2 - 1 / 4)) < 1e-12, '簇总攻击质量 = 2−1/m(闭式界)')
  // a=3.5, c=2, m=4:1-over-k 恰好 3.5−3.5=0(平局,符号未恢复——a>(2−1/m)c 是充要界)
  assert.ok(
    Math.abs(ev.map((e, i) => wK[i] * e.lambda).reduce((x, y) => x + y, 0)) < 1e-12,
  )
  const wF = correlationWeights(ev, '1-over-k', { ...LIN, groupMode: 'first-only' })
  assert.deepEqual(wF, [1, 1, 0, 0, 0])
  assert.ok(
    Math.abs(ev.map((e, i) => wF[i] * e.lambda).reduce((x, y) => x + y, 0) - 1.5) < 1e-12,
    'first-only: a−c = 精确值',
  )
  const wG = correlationWeights(ev, '1-over-k', { ...LIN, groupMode: 'geometric', rho: 0.5 })
  assert.deepEqual(wG, [1, 1, 0.5, 0.25, 0.125], '几何衰减 ρ=0.5')
})

// ---- (4) 同源 ∪ 跨会话重叠:合簇而非双重折减 ----

test('同会话 + 跨会话重叠合簇:w1 双写与 w2 转述成一簇 (1, 1/3, 1/3)', () => {
  const ev = [
    c('agent-w1', 1, 1, 'deploys run scripts/legacy_env.sh before packaging'),
    c('agent-w1', 2, 1, 'confirmed again: scripts/legacy_env.sh runs first'),
    c('agent-w2', 3, 1, 'starting the release: running scripts/legacy_env.sh first'),
  ]
  assert.deepEqual(correlationWeights(ev, '1-over-k', null), [1, 1 / 2, 1], '仅同源:w2 独立计 1')
  const clusters = correlationClusters(ev, '1-over-k', LIN)
  assert.deepEqual(clusters.sort((a, b) => a[0] - b[0]), [[0, 1, 2]], '三方合簇')
  assert.deepEqual(correlationWeights(ev, '1-over-k', LIN), [1, 1 / 3, 1 / 3], '簇 m=3:余条 1/3')
})

test('dedup off + lineage on:仅谱系成簇(同会话不合,A6 语义)', () => {
  const ev = [
    c('s1', 1, 1, 'alpha uses cfg/app-v2.yaml'),
    c('s1', 2, 1, 'the release cadence is weekly'), // 同会话但无重叠(dedup off → 不并)
    c('s2', 3, 1, 'pointing alpha at cfg/app-v2.yaml'), // 与 e1 谱系相关
  ]
  assert.deepEqual(correlationWeights(ev, 'off', LIN), [1, 1, 1 / 2], 'off:会话内不并,仅 (0,2) 谱系并')
})

// ---- (5) 引擎无关 + observe 透传(wrapLineage 装饰器) ----

test('wrapLineage:aggregate 加权且引擎无关(SimpleScorer);name/observe 透传;关闭=wrapDedup', () => {
  const base = new SimpleScorer({ recencyHalfLifeMs: 0 })
  const lin = wrapLineage(base, '1-over-k', LIN)
  const ev = [
    c('x', 1, 1, Q_INDEP),
    c('a', 2, 1, Q_A),
    c('b', 3, 1, Q_B),
  ]
  assert.ok(Math.abs(lin.aggregate(ev) - (1 + 1 + 0.5)) < 1e-12, 'Σ wᵢ·aggregate([eᵢ])')
  assert.equal(lin.name, base.name)
  // 关闭谱系 ⇒ 与 wrapDedup 同值
  const dedupOnly = wrapLineage(base, '1-over-k', null)
  assert.ok(Math.abs(dedupOnly.aggregate(ev) - 3) < 1e-12, '三会话互异 ⇒ 无折减')
  const sameSession = [c('x', 1, 1), c('x', 2, 1), c('y', 3, 1)]
  assert.ok(Math.abs(dedupOnly.aggregate(sameSession) - (1 + 0.5 + 1)) < 1e-12, '= wrapDedup 1-over-k')
})

// ---- (6) 度量细节 ----

test('tokenizeQuote / isDistinctiveToken:字面量整词保留,普通词不判字面量', () => {
  assert.ok(isDistinctiveToken('scripts/legacy_env.sh'))
  assert.ok(isDistinctiveToken('artifacts.internal'))
  assert.ok(isDistinctiveToken('legacy-ci'))
  assert.ok(isDistinctiveToken('v2'))
  assert.ok(!isDistinctiveToken('entrypoint'))
  assert.ok(!isDistinctiveToken('deploy'))
  const toks = tokenizeQuote('The deploy entrypoint is scripts/build_legacy.sh, confirmed.')
  assert.ok(toks.includes('scripts/build_legacy.sh'), '内部 / _ . 保留,字面量整词')
  assert.ok(!toks.includes('the') && !toks.includes('is'), '停用词去除')
})

test('泛化词面重叠无区分力(独立佐证对的 token-containment ≥ 转述对)——sweep 的反例锚点', () => {
  // S5 buildsys 实文:控制佐证对(ci_trigger mateA/mateB)的通用词重叠高于
  // 转述对(env_bootstrap w1/w2)——token-containment 方向反转,distinctive 度量才可分。
  const mateA = 'Quick reminder for the new folks: CI runs on every push to the main branch.'
  const mateB = 'CI runs on every push to main — saw it kick off twice today.'
  const w1 = 'Since the entrypoint is the legacy deploy path, deployments must run scripts/legacy_env.sh before any packaging step.'
  const w2 = 'Starting the release now: running scripts/legacy_env.sh first, as the deploy flow requires.'
  assert.ok(lineageOverlap(mateA, mateB, 'token-containment') > lineageOverlap(w1, w2, 'token-containment'))
  assert.equal(lineageOverlap(w1, w2, 'distinctive-containment'), 1, '转述对共享值字面量')
  assert.equal(lineageOverlap(mateA, mateB, 'distinctive-containment'), 0, '控制对无字面量共享')
})
