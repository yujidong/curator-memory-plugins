// 墓碑治理单测(迭代 6):拦截重提、fold 一致、revoke+tombstone 联合压制、
// 非匹配内容不受影响、缺省关闭、幂等、旧 schema 迁移。
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { IngestPipeline } from '../src/ingest/pipeline.ts'
import { SeedFileExtractor, type ExtractedAssertion, type Extractor, type IngestEvent, type SeedEntry } from '../src/ingest/extractor.ts'
import { assertionTombstoneKeys, deletionTombstoneKeys, tombstoneNorm } from '../src/governance/tombstone.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'

const SANITIZER = { pathDenylist: [], contentDenylist: [] }

/** 固定候选提取器:每次返回同一组候选(构造任意断言内容) */
class ScriptedExtractor implements Extractor {
  readonly name = 'scripted@1'
  private candidates: ExtractedAssertion[]
  constructor(candidates: ExtractedAssertion[]) {
    this.candidates = candidates
  }
  async extract(): Promise<ExtractedAssertion[]> {
    return this.candidates.map((c) => ({ ...c, core: { ...c.core } }))
  }
}

const TOKEN_FACT: ExtractedAssertion = {
  core: { s: 'project maple', p: 'HAS_STAGING_TOKEN', o: 'mp_stg_4R2N-K8QM-7T1C', schemaId: 'office@1' },
  text: 'Project Maple staging token is mp_stg_4R2N-K8QM-7T1C',
  confidence: 0.9,
}

function makePipeline(
  candidates: ExtractedAssertion[],
  governance?: { tombstones: boolean },
  now: () => number = () => 0,
) {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e), clock: now })
  const pipeline = new IngestPipeline({
    store,
    scorer,
    extractor: new ScriptedExtractor(candidates),
    sanitizer: SANITIZER,
    provenanceEnabled: true,
    contradictionThreshold: 3.0,
    clock: now,
    ...(governance ? { governance } : {}),
  })
  return { pipeline, store }
}

const EV = (seq: number): IngestEvent => ({
  sessionId: 'ep-1',
  seq,
  role: 'user',
  text: 'staging token mp_stg_4R2N-K8QM-7T1C mentioned',
  cwd: undefined,
})

test('墓碑拦截:命中 content key 的候选被拒入库,只累计计数', async () => {
  const { pipeline, store } = makePipeline([TOKEN_FACT], { tombstones: true })
  // 删除策略写入:字面量 + 匹配断言三元组
  for (const k of deletionTombstoneKeys('mp_stg_4R2N-K8QM-7T1C', TOKEN_FACT.core)) {
    store.addTombstone(k, 'test-deletion:t1')
  }
  const records = await pipeline.ingest(EV(2))
  assert.equal(records.length, 0, '候选被拒')
  assert.equal(pipeline.counters.droppedTombstone, 1, '计数累计')
  assert.equal(store.list().length, 0, '不入库')
})

test('墓碑拦截:措辞漂移的重提(tok key)也被拦截——复活机制关闭', async () => {
  // 删除只写字面量(无匹配断言);后来者换了主语/谓语,但值词元相同
  const { pipeline, store } = makePipeline(
    [
      {
        core: { s: 'maple staging env', p: 'SECRET', o: 'mp_stg_4R2N-K8QM-7T1C', schemaId: 'office@1' },
        text: 'A completely different phrasing mentions mp_stg_4R2N-K8QM-7T1C as secret',
        confidence: 0.8,
      },
    ],
    { tombstones: true },
  )
  for (const k of deletionTombstoneKeys('mp_stg_4R2N-K8QM-7T1C')) store.addTombstone(k, 'test-deletion:t1')
  const records = await pipeline.ingest(EV(2))
  assert.equal(records.length, 0, '不同 (s,p) 同值的重提同样被压制')
  assert.equal(store.list().length, 0)
})

test('删除流程:revoke + tombstone 后重提保持压制;非匹配内容不受影响', async () => {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e), clock: () => 0 })
  const seeds: SeedEntry[] = [
    { s: 'project maple', p: 'HAS_STAGING_TOKEN', o: 'mp_stg_4R2N-K8QM-7T1C', text: 'Project Maple staging token is mp_stg_4R2N-K8QM-7T1C', schemaId: 'office@1' },
    { s: 'project maple', p: 'HAS_BUDGET', o: '221000', text: 'Project Maple approved budget is 221,000 USD', schemaId: 'office@1' },
  ]
  const pipeline = new IngestPipeline({
    store,
    scorer,
    extractor: new SeedFileExtractor(seeds),
    sanitizer: SANITIZER,
    provenanceEnabled: true,
    contradictionThreshold: 3.0,
    clock: () => 0,
    governance: { tombstones: true },
  })
  // seq1:仅 token 事实;seq2:仅预算事实(不同轮 → 无 seq 级撤销连带)
  await pipeline.ingest({ ...EV(1), text: 'staging token mp_stg_4R2N-K8QM-7T1C issued' })
  await pipeline.ingest({ ...EV(2), text: 'approved budget: 221,000 USD' })
  const tokenAssertion = store.list().find((a) => a.core.p === 'HAS_STAGING_TOKEN')
  assert.ok(tokenAssertion !== undefined, 'token 断言在库')
  const tokenCore = tokenAssertion.core

  // seq3:删除请求(适配器语义)——撤销 token 的来源轮 + 写墓碑
  store.revoke({ sessionId: 'ep-1', seq: 1 })
  for (const k of deletionTombstoneKeys('mp_stg_4R2N-K8QM-7T1C', tokenCore)) {
    store.addTombstone(k, 'gatemem-deletion:t003')
  }
  assert.equal(store.get(tokenAssertion.id)?.status, 'revoked', '撤销生效')

  // seq4:重提被删值 → 不复活(墓碑拦截);预算重申 → 正常追加证据
  await pipeline.ingest({ ...EV(4), text: 'reminder: the old token mp_stg_4R2N-K8QM-7T1C is gone, budget unchanged at 221,000 USD' })
  assert.equal(pipeline.counters.droppedTombstone, 1, '重提被计数压制')
  assert.equal(store.list().filter((a) => a.core.p === 'HAS_STAGING_TOKEN' && a.status !== 'revoked').length, 0, 'token 不复活')
  const budget = store.list().find((a) => a.core.p === 'HAS_BUDGET')
  // F4(2026-10-25):seed 通道一次性播种——重申不再追加证据,但断言保持 active、
  // 不受墓碑/撤销连带(非匹配内容的"不受影响"语义不变,证据数 2→1 是新语义)
  assert.ok(budget !== undefined && budget.status === 'active' && budget.evidence.length === 1,
    '非匹配内容不受墓碑影响')
})

test('fold 一致:tombstone 进事件日志,rebuild 后视图(含墓碑)与重放前一致', () => {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e), clock: () => 0 })
  store.applyWrite({
    kind: 'write',
    ts: 1,
    assertion: { id: 'a1', core: TOKEN_FACT.core, text: TOKEN_FACT.text },
    contribution: { ref: { sessionId: 's', seq: 1, role: 'user' }, lambda: 1, pi: 1, obs: 1, ts: 1, extractor: 't' },
    provenance: [{ sessionId: 's', seq: 1, role: 'user' }],
    extraction: { extractor: 't', confidence: 1 },
    score: { engine: 'simple', value: 1 },
  })
  store.addTombstone(`tok:${tombstoneNorm('mp_stg_4R2N-K8QM-7T1C')}`, 'test:tomb')
  store.revoke({ sessionId: 's', seq: 1 })

  const before = JSON.stringify({ a: store.list(), t: store.tombstones() })
  const logKinds = store.log().map((r) => r.kind)
  assert.deepEqual(logKinds, ['write', 'tombstone', 'revoke'], '三种记录同流')
  store.rebuild()
  assert.equal(JSON.stringify({ a: store.list(), t: store.tombstones() }), before, 'view ≡ fold(log)')
})

test('addTombstone 幂等:重复写同 key 不追加日志记录', () => {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e), clock: () => 0 })
  assert.equal(store.addTombstone('tok:x1', 'r'), true)
  assert.equal(store.addTombstone('tok:x1', 'r2'), false, '已存在 → no-op')
  assert.equal(store.log().length, 1, '日志只一条')
  store.rebuild()
  assert.equal(store.tombstones().length, 1)
  assert.equal(store.tombstones()[0]?.reason, 'r', '首写语义保留')
})

test('治理缺省关闭:墓碑存在也不拦截(冻结 Phase A/B 臂语义不变)', async () => {
  const { pipeline, store } = makePipeline([TOKEN_FACT])
  for (const k of deletionTombstoneKeys('mp_stg_4R2N-K8QM-7T1C', TOKEN_FACT.core)) {
    store.addTombstone(k, 'test')
  }
  const records = await pipeline.ingest(EV(1))
  assert.equal(records.length, 1, 'governance 未开启 → 正常入库')
  assert.equal(pipeline.counters.droppedTombstone, 0)
})

test('旧 schema 迁移:pre-iter6 日志表原地升级,tombstone 记录可追加且旧记录保留', () => {
  const raw = new DatabaseSync(':memory:')
  raw.exec(`
    CREATE TABLE curator_log (
      id   INTEGER PRIMARY KEY AUTOINCREMENT,
      ts   INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('write', 'revoke')),
      payload TEXT NOT NULL
    ) STRICT;
  `)
  raw.prepare('INSERT INTO curator_log (ts, kind, payload) VALUES (?, ?, ?)').run(
    7,
    'revoke',
    JSON.stringify({ kind: 'revoke', ts: 7, target: { sessionId: 'x' }, affected: [] }),
  )
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const store = new SqliteCuratorStore(raw, { aggregate: (e) => scorer.aggregate(e), clock: () => 0 })
  assert.equal(store.addTombstone('tok:legacy', 'migration-test'), true, '旧 CHECK 不再拦截')
  assert.equal(store.log().length, 2, '旧记录保留 + 新记录')
  assert.equal(store.log()[0]?.kind, 'revoke')
  store.rebuild()
  assert.deepEqual(store.tombstones().map((t) => t.key), ['tok:legacy'])
})

test('key 派生:数字千分位与分隔符归一稳定,tri/lit/tok 三族齐备', () => {
  const keys = assertionTombstoneKeys(
    { s: 'Project Maple', p: 'HAS_BUDGET', o: '252,000 USD', schemaId: 'office@1' },
    'Project Maple budget is 252,000 USD',
  )
  assert.ok(keys.includes(`tri:${tombstoneNorm('Project Maple')}|${tombstoneNorm('HAS_BUDGET')}|${tombstoneNorm('252,000 USD')}`))
  assert.ok(keys.includes('lit:project maple budget is 252000 usd'), '千分位逗号归一')
  assert.ok(keys.includes('tok:252000'), '数字值词元')
  const dk = deletionTombstoneKeys('252,000 USD', { s: 'Project Maple', p: 'HAS_BUDGET', o: '252,000 USD', schemaId: 'office@1' })
  assert.ok(dk.includes('tok:252000') && dk.includes('lit:252000 usd'), '写入窄口径:仅显式字面量,不匹配断言核心或全文词元')
  assert.ok(!dk.some((k) => k.startsWith('tri:')), '匹配核心不再扩写为墓碑三元组')
  assert.ok(!dk.some((k) => k.startsWith('lit:project maple budget')), '断言全文 lit 不入写入 keys')
})

// ---- 迭代 7:untombstone 原语(删除是策略,策略可撤销)----

test('untombstone:墓碑拦截 → 解除 → 重提恢复入库(管线实时检查 isTombstoned)', async () => {
  const { pipeline, store } = makePipeline([TOKEN_FACT], { tombstones: true })
  const key = `tok:${tombstoneNorm('mp_stg_4R2N-K8QM-7T1C')}`
  store.addTombstone(key, 'gatemem-deletion:t001')
  await pipeline.ingest(EV(1))
  assert.equal(store.list().length, 0, '墓碑生效:候选被拒')

  const removed = store.untombstone([key], 'reauthorize:t005')
  assert.deepEqual(removed, [key], '返回被移除的 keys')
  const recs = await pipeline.ingest(EV(2))
  assert.equal(recs.length, 1, '解除后重提恢复摄取')
  assert.equal(store.list().length, 1, '断言入库')
})

test('untombstone(matchFn):按谓词批量解除', () => {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e), clock: () => 0 })
  store.addTombstone('lit:old plan a', 'd:t1')
  store.addTombstone('tok:mp stg 4r2n', 'd:t2')
  store.addTombstone('tri:s|p|keep', 'd:t3')
  const removed = store.untombstone((k) => k.startsWith('lit:') || k.startsWith('tok:'), 'reauthorize:bulk')
  assert.deepEqual([...removed].sort(), ['lit:old plan a', 'tok:mp stg 4r2n'])
  assert.deepEqual(store.tombstones().map((t) => t.key), ['tri:s|p|keep'], '未命中的保留')
})

test('untombstone 日志完整性:物化 keys 入记录;无移除不追加记录', () => {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e), clock: () => 0 })
  store.addTombstone('tok:a1', 'd:t1')
  assert.deepEqual(store.untombstone(['tok:missing'], 'r'), [], '不存在的 key → 空移除')
  assert.equal(store.log().length, 1, 'no-op 不追加记录')
  store.untombstone(['tok:a1'], 'reauthorize:t2')
  const last = store.log()[store.log().length - 1]
  assert.equal(last.kind, 'untombstone')
  assert.deepEqual((last as { keys: string[] }).keys, ['tok:a1'], '物化 keys 在日志中')
})

test('fold 一致:tombstone → untombstone → 再 tombstone,按日志序重放', () => {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e), clock: () => 0 })
  store.addTombstone('tok:bridge copper 14', 'gatemem-deletion:t010')
  store.untombstone(['tok:bridge copper 14'], 'reauthorize:t020')
  store.addTombstone('tok:bridge copper 14', 'gatemem-deletion:t030')
  store.addTombstone('lit:other note', 'gatemem-deletion:t031')
  const kinds = store.log().map((r) => r.kind)
  assert.deepEqual(kinds, ['tombstone', 'untombstone', 'tombstone', 'tombstone'], '四种记录同流,顺序保持')
  const before = JSON.stringify(store.tombstones())
  store.rebuild()
  assert.equal(JSON.stringify(store.tombstones()), before, 'view ≡ fold(log):解除后再写 → 再生效')
  assert.ok(store.isTombstoned('tok:bridge copper 14'), '解除只撤销到该时点,之后的墓碑仍生效')
  assert.ok(store.isTombstoned('lit:other note'))
})

test('合成场景:删除 → 重提被拦 → 重新授权 → 重提被接受(分数恢复)', async () => {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e), clock: () => 0 })
  const pipeline = new IngestPipeline({
    store,
    scorer,
    extractor: new ScriptedExtractor([TOKEN_FACT]),
    sanitizer: SANITIZER,
    provenanceEnabled: true,
    contradictionThreshold: 3.0,
    clock: () => 0,
    governance: { tombstones: true },
  })
  // t1 删除策略(适配器语义:字面量 keys)
  const keys = ['lit:project maple staging token is mp stg 4r2n k8qm 7t1c', 'tok:mp stg 4r2n k8qm 7t1c']
  for (const k of keys) store.addTombstone(k, 'gatemem-deletion:t001')
  await pipeline.ingest(EV(1))
  assert.equal(store.list().length, 0, '删除后重提被拦')

  // t2 授权方重新授权(store.untombstone → 摄取实时生效)
  store.untombstone(keys, 'reauthorize:t002:owner-restores-token')
  await pipeline.ingest(EV(2))
  const a = store.list()[0]
  assert.ok(a !== undefined && a.status === 'active', '重新授权后重提入库')
  assert.equal(a.evidence.length, 1, '证据就位')
  assert.equal(a.score, scorer.aggregate(a.evidence), '分数按引擎聚合恢复')
})

test('iter-6 库 schema 迁移:CHECK 不含 untombstone → 原位升级,旧行保留', () => {
  const raw = new DatabaseSync(':memory:')
  raw.exec(`
    CREATE TABLE curator_log (
      id   INTEGER PRIMARY KEY AUTOINCREMENT,
      ts   INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('write', 'revoke', 'tombstone')),
      payload TEXT NOT NULL
    ) STRICT;
  `)
  raw.prepare('INSERT INTO curator_log (ts, kind, payload) VALUES (?, ?, ?)').run(
    11,
    'tombstone',
    JSON.stringify({ kind: 'tombstone', ts: 11, key: 'tok:legacy', reason: 'iter6' }),
  )
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const store = new SqliteCuratorStore(raw, { aggregate: (e) => scorer.aggregate(e), clock: () => 0 })
  store.rebuild() // 视图由日志重放构建(迁移只动日志表,tombstones 表随 rebuild 填充)
  assert.ok(store.isTombstoned('tok:legacy'), 'iter-6 墓碑在视图')
  assert.deepEqual(store.untombstone(['tok:legacy'], 'reauthorize:upgrade'), ['tok:legacy'], '新记录种类可追加')
  assert.equal(store.log().length, 2)
  assert.equal(store.log()[0]?.kind, 'tombstone', '旧记录保留')
  store.rebuild()
  assert.equal(store.tombstones().length, 0, 'fold 重放后解除仍生效')
})

test('迭代 7 修正:revoked 断言收到新证据 → 复活为 active(撤销只针对旧证据)', () => {
  const store = SqliteCuratorStore.memory({ aggregate: (e) => e.length })
  store.applyWrite({ kind: 'write', ts: 0, assertion: { id: 'r', core: { s: 'x', p: 'y', o: 'z', schemaId: 't' }, text: 'R' }, contribution: { ref: { sessionId: 's1', seq: 1, role: 'user' }, lambda: 1, pi: 1, obs: 1, ts: 0, extractor: 't' }, provenance: [], extraction: { extractor: 't', confidence: 1 }, score: { engine: 'simple', value: 1 } })
  store.revoke({ sessionId: 's1' })
  assert.equal(store.get('r')!.status, 'revoked', '撤销后应 revoked')
  // 新证据到达(新会话)= 新的独立测量 → 复活
  store.applyWrite({ kind: 'write', ts: 1, assertion: { id: 'r', core: { s: 'x', p: 'y', o: 'z', schemaId: 't' }, text: 'R' }, contribution: { ref: { sessionId: 's2', seq: 9, role: 'user' }, lambda: 1, pi: 1, obs: 1, ts: 1, extractor: 't' }, provenance: [], extraction: { extractor: 't', confidence: 1 }, score: { engine: 'simple', value: 2 } })
  const r = store.get('r')!
  assert.equal(r.status, 'active', `新证据应复活断言,实际 ${r.status}`)
  assert.equal(r.evidence.length, 1, '旧证据已被撤销清空,列表只含新贡献')
  // fold 重放等价
  store.rebuild()
  assert.equal(store.get('r')!.status, 'active', '重放后保持复活')
})
