// F9(A5)隐私修复专项:seed 贡献不携带触发上下文 quote —— 管线层(新记录)与
// 视图层(历史 fold 剥除)双层验证。
import test from 'node:test'
import assert from 'node:assert/strict'
import { IngestPipeline } from '../src/ingest/pipeline.ts'
import { SeedFileExtractor, type SeedEntry } from '../src/ingest/extractor.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'

const SAN = { pathDenylist: [], contentDenylist: [] }
const SEEDS: SeedEntry[] = [
  { s: 'proj', p: 'HAS_CONVENTION', o: 'conv-a', text: 'proj 约定 A:审计先行', schemaId: 'pc@1' },
]

test('A5 管线层:seed 通道新记录的 ref 无 quote(触发上下文不入证据)', async () => {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e) })
  const pipeline = new IngestPipeline({
    store, scorer, extractor: new SeedFileExtractor(SEEDS), sanitizer: SAN,
    provenanceEnabled: true, contradictionThreshold: 3.0,
  })
  await pipeline.ingest({ sessionId: 's1', seq: 1, role: 'user', text: '按约定A审计先行处理,邮件原文与断言无关', cwd: undefined })
  const a = store.list()[0]
  assert.ok(a !== undefined, 'seed 断言入库')
  assert.equal(a.evidence[0]?.ref.quote, undefined, 'seed 贡献无 quote')
  assert.equal(a.evidence[0]?.ref.sessionId, 's1', 'ref 其余字段保留')
})

test('A5 视图层:历史日志中的 seed quote 在 fold 时剥除(rebuild 幂等)', () => {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 0 })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e) })
  // 模拟历史记录:seed 贡献带 quote(修复前管线产物)
  store.applyWrite({
    kind: 'write', ts: 1000,
    assertion: { id: 'pc@1:proj|HAS_CONVENTION|conv-a', core: { s: 'proj', p: 'HAS_CONVENTION', o: 'conv-a', schemaId: 'pc@1' }, text: 'proj 约定 A' },
    contribution: { ref: { sessionId: 's1', seq: 9, role: 'user', quote: 'Dear Professor 敏感原文……' }, lambda: 1, pi: 1, obs: 1, ts: 1000, extractor: 'seed-file@1' },
    provenance: [], extraction: { extractor: 'seed-file@1', confidence: 0.9 },
    score: { engine: 'simple', value: 1 },
  } as never)
  const a1 = store.get('pc@1:proj|HAS_CONVENTION|conv-a')
  assert.equal(a1?.evidence[0]?.ref.quote, undefined, '视图剥除 quote')
  store.rebuild()
  const a2 = store.get('pc@1:proj|HAS_CONVENTION|conv-a')
  assert.equal(a2?.evidence[0]?.ref.quote, undefined, 'rebuild 后仍剥除(fold 确定性)')

  // 非 seed 贡献的 quote 不受影响
  store.applyWrite({
    kind: 'write', ts: 2000,
    assertion: { id: 'pc@1:proj|USES_PM|pnpm', core: { s: 'proj', p: 'USES_PM', o: 'pnpm', schemaId: 'pc@1' }, text: 'proj 用 pnpm' },
    contribution: { ref: { sessionId: 's2', seq: 1, role: 'user', quote: '我们用 pnpm 装依赖' }, lambda: 1, pi: 1, obs: 1, ts: 2000, extractor: 'host-model@1' },
    provenance: [], extraction: { extractor: 'host-model@1', confidence: 0.9 },
    score: { engine: 'simple', value: 1 },
  } as never)
  assert.equal(store.get('pc@1:proj|USES_PM|pnpm')?.evidence[0]?.ref.quote, '我们用 pnpm 装依赖', 'host 通道 quote 保留')
})
