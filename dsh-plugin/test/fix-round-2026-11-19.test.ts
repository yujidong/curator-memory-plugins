// v0.6(2026-11-19)修复轮单测:
// ① ingest project 自动标注(schema 参数 + exec cwd 推导;此前 65/65 断言无 project)
// ② 注入行级去重(已注入事实不再重复注入;旧实现只比整块文本)
// ③ band 阈值按引擎校准(simple 分数域 [0.2,1],旧 high≥2 永不触发)
// ④ 注入提示行/emit 回调(注入日志 ids 来源)
// ⑤ 宿主 ingest 路径的函数谓词白名单(此前 undefined=全函数,与 A8 配置语义分叉)
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG } from '../src/config.ts'
import { withSyntheticPrivatePolicy } from './fixtures/synthetic-private-policy.ts'
import { EvidenceMask } from '../src/governance/evidence-mask.ts'
import { injectedFactTexts } from '../src/inject/pre-step.ts'
import { isFunctionalPredicate, type KGAssertion } from '../src/model.ts'
import { renderMemoryBlock, scoreBand } from '../src/retrieval/render.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'
import { CuratorTooling, type CuratorToolDeps, type ToolExecLike } from '../src/tools.ts'

function makeTooling(): { tooling: CuratorTooling; store: SqliteCuratorStore } {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 14 * 24 * 3600 * 1000 })
  const mask = new EvidenceMask()
  const aggregate = mask.wrapAggregate((e) => scorer.aggregate(e))
  const store = SqliteCuratorStore.memory({
    aggregate,
    functionalPredicates: DEFAULT_CONFIG.governance.functionalPredicates,
  })
  mask.bind(store)
  const deps: CuratorToolDeps = {
    store,
    mask,
    runtime: { engineName: () => 'simple', degraded: () => false, nliMode: () => 'off', nliState: () => 'off', nliUrl: () => '-' },
    nliBackend: () => null,
    aggregate,
    config: withSyntheticPrivatePolicy(DEFAULT_CONFIG),
  }
  return { tooling: new CuratorTooling(deps), store }
}

const entry = (over: Record<string, unknown> = {}) => ({
  s: 'acme-api',
  p: 'RUNS_ON',
  o: 'Node 22',
  text: 'acme-api runs on Node 22',
  ...over,
})

const execWithCwd = (cwd: string): ToolExecLike => ({
  agent: { id: 'session-test-1', session: { header: { cwd } } },
})

test('v0.6: ingest 从 exec cwd 自动标注 project(不再要求模型传参)', async () => {
  const { tooling, store } = makeTooling()
  const out = await tooling.ingest({ assertions: [entry()] }, execWithCwd('workspace/projects/proj-alpha'))
  assert.match(out, /accepted=1/)
  const a = store.list().find((x) => x.id === 'host@1:acme-api|RUNS_ON|Node 22')
  assert.ok(a !== undefined)
  assert.equal(a.core.project, 'proj-alpha')
})

test('v0.6: 显式 project 参数覆盖 cwd 推导(末段 slug)', async () => {
  const { tooling, store } = makeTooling()
  await tooling.ingest({ assertions: [entry()], project: 'explicit-proj' }, execWithCwd('workspace/other'))
  const a = store.list().find((x) => x.id === 'host@1:acme-api|RUNS_ON|Node 22')
  assert.equal(a?.core.project, 'explicit-proj')
})

test('v0.6: 无 exec cwd 时 project 缺省为 undefined(旧行为不变)', async () => {
  const { tooling, store } = makeTooling()
  await tooling.ingest({ assertions: [entry()] })
  const a = store.list().find((x) => x.id === 'host@1:acme-api|RUNS_ON|Node 22')
  assert.equal(a?.core.project, undefined)
})

test('v0.6: 宿主 ingest 路径应用函数谓词白名单——叙事谓词可加,不互相压制', async () => {
  assert.equal(isFunctionalPredicate('LAUNCH_CMD', DEFAULT_CONFIG.governance.functionalPredicates), true)
  assert.equal(isFunctionalPredicate('HAS_FINDING', DEFAULT_CONFIG.governance.functionalPredicates), false)
  const { tooling, store } = makeTooling()
  await tooling.ingest({ assertions: [entry({ s: 'audit-proj', p: 'HAS_FINDING', o: 'f1', text: 'The independent audit found the parser crashes on empty input.', confidence: 0.9 })] })
  await tooling.ingest({ assertions: [entry({ s: 'audit-proj', p: 'HAS_FINDING', o: 'f2', text: 'The CI runner pins Node 22 for the whole monorepo build.', confidence: 0.9 })] })
  const rows = store.list().filter((x) => x.core.s === 'audit-proj' && x.core.p === 'HAS_FINDING')
  assert.equal(rows.length, 2)
  assert.ok(rows.every((x) => x.status === 'active'), 'HAS_FINDING 两条并存事实都应 active')
})

function mk(id: string, text: string, score = 0.9): KGAssertion {
  return {
    id,
    core: { s: 'proj', p: 'HAS_CONVENTION', o: id, schemaId: 'host@1' },
    text,
    status: 'active',
    supersedes: [],
    contradicts: [],
    evidence: [{ ref: { sessionId: 's1', seq: 1, role: 'user' }, lambda: 1, pi: 1, obs: 1, ts: 1, extractor: 'host-model@1' }],
    score,
    createdAt: 1,
    updatedAt: 1,
  }
}

test('v0.6: 行级去重——已注入事实不再渲染,新事实照常', () => {
  const first = renderMemoryBlock([mk('a', 'fact A'), mk('b', 'fact B')], { maxTokens: 512 })
  const seen = injectedFactTexts([{ role: 'user', content: [{ type: 'text', text: first }] }])
  assert.ok(seen.has('fact A'))
  const second = renderMemoryBlock([mk('a', 'fact A'), mk('c', 'fact C')], { maxTokens: 512, skipFactTexts: seen })
  assert.ok(!second.includes('fact A'), '已注入事实不应重复出现')
  assert.ok(second.includes('fact C'), '未注入事实应照常渲染')
})

test('v0.6: 行级去重命中全部时渲染空块(调用方据此跳过注入)', () => {
  const first = renderMemoryBlock([mk('a', 'fact A')], { maxTokens: 512 })
  const seen = injectedFactTexts([{ role: 'user', content: [{ type: 'text', text: first }] }])
  const second = renderMemoryBlock([mk('a', 'fact A')], { maxTokens: 512, skipFactTexts: seen })
  assert.equal(second, '[curator memory]')
})

test('v0.6: 注入日志 ids 来源——emit 只回调实际渲染的断言', () => {
  const emitted: string[] = []
  renderMemoryBlock([mk('a', 'fact A'), mk('b', 'fact B')], { maxTokens: 512, emit: (x) => emitted.push(x.id) })
  assert.deepEqual(emitted, ['a', 'b'])
})

test('v0.6: band 阈值按引擎校准——simple 分数 0.9 归 high;旧阈值仍为 medium', () => {
  assert.equal(scoreBand(0.9), 'medium', '缺省阈值(LLR 域)保持 2/0.5')
  assert.equal(scoreBand(0.9, { high: 0.8, medium: 0.5 }), 'high')
  assert.equal(scoreBand(0.3, { high: 0.8, medium: 0.5 }), 'low')
  const block = renderMemoryBlock([mk('a', 'fact A', 0.9)], { maxTokens: 512, bands: { high: 0.8, medium: 0.5 } })
  assert.ok(block.includes('- [high] fact A'))
})
