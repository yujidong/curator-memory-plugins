// F1/F4 修复的专项测试:可加谓词不压制、seed 一次性播种、视图语义 rebuild 治愈历史互压环。
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CuratorWriteRecord } from '../src/curator-log.ts'
import { IngestPipeline } from '../src/ingest/pipeline.ts'
import { SeedFileExtractor, type SeedEntry } from '../src/ingest/extractor.ts'
import type { EvidenceContribution } from '../src/model.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'

const SAN = { pathDenylist: [], contentDenylist: [] }
const FUNCTIONAL = ['USES_*', 'PORT', 'PORT_*']  // A8:函数白名单;未声明=可加

function setup(opts: { additive?: string[]; now?: () => number } = {}) {
  const clock = opts.now ?? (() => 0)
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: clock })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e), functionalPredicates: opts.additive })
  return { scorer, store }
}

function seeds(entries: Array<[string, string, string, string]>): SeedEntry[] {
  return entries.map(([s, p, o, text]) => ({ s, p, o, text, schemaId: 'pc@1' }))
}

async function ingest(pipeline: IngestPipeline, text: string, seq = 1) {
  return pipeline.ingest({ sessionId: 's1', seq, role: 'user', text, cwd: undefined })
}

test('F1:可加谓词(HAS_CONVENTION)不同 o 并存,永不压制;函数谓词仍压制', async () => {
  const SEEDS = seeds([
    ['proj', 'HAS_CONVENTION', 'conv-a', 'proj 约定 A:每实验一目录'],
    ['proj', 'HAS_CONVENTION', 'conv-b', 'proj 约定 B:预注册不可改'],
    ['proj', 'USES_PM', 'pnpm', 'proj 用 pnpm 装包'],
    ['proj', 'USES_PM', 'npm', 'proj 曾以 npm 装依赖'],
  ])
  let t = 0
  const { scorer, store } = setup({ additive: FUNCTIONAL, now: () => t })
  const pipeline = new IngestPipeline({
    store, scorer, extractor: new SeedFileExtractor(SEEDS), sanitizer: SAN,
    provenanceEnabled: true, contradictionThreshold: 3.0, clock: () => t,
    governance: { tombstones: false, functionalPredicates: FUNCTIONAL },
  })
  await ingest(pipeline, '项目约定 A 每实验一目录', 1)
  await ingest(pipeline, '项目约定 B 预注册不可改', 2)
  const convs = store.list().filter((a) => a.core.p === 'HAS_CONVENTION')
  assert.equal(convs.length, 2)
  assert.ok(convs.every((a) => a.status === 'active'), '两条约定并存,无压制')

  await ingest(pipeline, '现在用 pnpm 装包', 3)
  t = 10_000
  await ingest(pipeline, '改成 npm 装依赖', 4)
  const pms = store.list().filter((a) => a.core.p === 'USES_PM')
  assert.equal(pms.length, 2)
  assert.ok(pms.some((a) => a.core.o === 'npm' && a.status === 'active'), '函数谓词新值胜出')
  assert.ok(pms.some((a) => a.core.o === 'pnpm' && a.status === 'superseded'), '函数谓词旧值被压制')
})

test('F4:seed 播种一次性——重复触发不追加证据', async () => {
  const SEEDS = seeds([['proj', 'HAS_CONVENTION', 'conv-a', 'proj 约定 A:每实验一目录']])
  const { scorer, store } = setup({ additive: FUNCTIONAL })
  const pipeline = new IngestPipeline({
    store, scorer, extractor: new SeedFileExtractor(SEEDS), sanitizer: SAN,
    provenanceEnabled: true, contradictionThreshold: 3.0,
    governance: { tombstones: false, functionalPredicates: FUNCTIONAL },
  })
  await ingest(pipeline, '提到约定 A', 1)
  const a1 = store.list()[0]
  assert.ok(a1 !== undefined && a1.evidence.length === 1, '首次播种入账')
  await ingest(pipeline, '又提到约定 A', 2)
  await ingest(pipeline, '再次提到约定 A', 3)
  const a2 = store.list()[0]
  assert.equal(a2?.evidence.length, 1, '重复触发零记账(一次性播种)')
})

test('视图语义 rebuild:历史互压环与 seed 伪证据被治愈', () => {
  // 用旧语义(无门控)构造历史:A/B 两条 HAS_CONVENTION 互压 + seed 重复证据
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 0 })
  const old = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e) })
  const ev = (seq: number): EvidenceContribution => ({
    ref: { sessionId: 's1', seq, role: 'user' }, lambda: 1, pi: 1, obs: 1, ts: 1000 + seq, extractor: 'seed-file@1',
  })
  const rec = (id: string, o: string, sup: string[], n: number): CuratorWriteRecord => ({
    kind: 'write', ts: 1000 + n,
    assertion: { id, core: { s: 'curator', p: 'HAS_CONVENTION', o, schemaId: 'pc@1' }, text: '约定 ' + o },
    contribution: ev(n), provenance: [], extraction: { extractor: 'seed-file@1', confidence: 0.9 },
    score: { engine: 'simple', value: n },
    ...(sup.length > 0 ? { supersedes: sup } : {}),
  })
  const A = 'pc@1:curator|HAS_CONVENTION|one-dir', B = 'pc@1:curator|HAS_CONVENTION|prereg'
  old.applyWrite(rec(A, 'one-dir', [], 1))
  old.applyWrite(rec(A, 'one-dir', [], 2))
  old.applyWrite(rec(B, 'prereg', [A], 3))
  old.applyWrite(rec(A, 'one-dir', [B], 4))
  old.applyWrite(rec(A, 'one-dir', [], 5))
  assert.equal(old.get(A)?.status, 'superseded')
  assert.equal(old.get(B)?.status, 'superseded')

  // 新语义重放同一日志(additive 门控 + seed 去重)
  const healed = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e), functionalPredicates: FUNCTIONAL })
  for (const r of old.log()) healed.applyWrite(r as never)
  const ha = healed.get(A), hb = healed.get(B)
  assert.equal(ha?.status, 'active', 'additive 谓词历史误压制被治愈')
  assert.equal(hb?.status, 'active')
  assert.equal(ha?.supersedes.length, 0, '压制字段不再合并')
  assert.equal(ha?.evidence.length, 1, 'seed 重复证据去重为一次')
  assert.equal(hb?.evidence.length, 1)
})

test('F11 前缀制:HAS_* 通配可加(不压制),值谓词仍函数', async () => {
  const SEEDS = seeds([
    ['proj', 'HAS_FIX', 'fix-a', 'proj 修复 A:隐私'],
    ['proj', 'HAS_FIX', 'fix-b', 'proj 修复 B:相关性'],
    ['proj', 'PORT', '8081', 'proj 服务监听 8081'],
    ['proj', 'PORT', '9090', 'proj 网关端口 9090'],
  ])
  let t = 0
  const { scorer, store } = setup({ additive: FUNCTIONAL, now: () => t })
  const pipeline = new IngestPipeline({
    store, scorer, extractor: new SeedFileExtractor(SEEDS), sanitizer: SAN,
    provenanceEnabled: true, contradictionThreshold: 3.0, clock: () => t,
    governance: { tombstones: false, functionalPredicates: FUNCTIONAL },
  })
  await ingest(pipeline, '修复 A 隐私完成', 1)
  await ingest(pipeline, '修复 B 相关性完成', 2)
  const fixes = store.list().filter((a) => a.core.p === 'HAS_FIX')
  assert.equal(fixes.length, 2)
  assert.ok(fixes.every((a) => a.status === 'active'), 'HAS_* 历史共存,零压制')

  await ingest(pipeline, '服务监听在 8081', 3)
  t = 10_000
  await ingest(pipeline, '网关端口改成 9090', 4)
  const ports = store.list().filter((a) => a.core.p === 'PORT')
  assert.ok(ports.some((a) => a.core.o === '9090' && a.status === 'active'), '值谓词新值胜出')
  assert.ok(ports.some((a) => a.core.o === '8081' && a.status === 'superseded'), '值谓词旧值压制')

  const { isFunctionalPredicate } = await import('../src/model.ts')
  assert.equal(isFunctionalPredicate('USES_PM', ['USES_*', 'PORT']), true)
  assert.equal(isFunctionalPredicate('PORT', ['USES_*', 'PORT']), true)
  assert.equal(isFunctionalPredicate('HAS_FIX', ['USES_*', 'PORT']), false, 'A8:未声明=可加')
  assert.equal(isFunctionalPredicate('X', undefined), true, 'undefined=全函数(冻结臂)')
})
