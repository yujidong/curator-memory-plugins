// IngestPipeline 端到端单测:sanitize 关卡、种子提取、provenance 记录/占位、朴素压制行为。
import test from 'node:test'
import assert from 'node:assert/strict'
import { IngestPipeline } from '../src/ingest/pipeline.ts'
import { SeedFileExtractor, type Extractor, type SeedEntry } from '../src/ingest/extractor.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'
import { pinnedSyntheticPrivatePolicy } from './fixtures/synthetic-private-policy.ts'

const SANITIZER = pinnedSyntheticPrivatePolicy()

const SEEDS: SeedEntry[] = [
  { s: 'curator', p: 'HAS_CONVENTION', o: 'stats-seeds', text: '统计纪律:实验至少 3 seeds', schemaId: 'project-conventions@1' },
  { s: 'curator', p: 'USES_PM', o: 'pnpm', text: '示例:本仓库用 pnpm 管理依赖', schemaId: 'project-conventions@1' },
  { s: 'curator', p: 'USES_PM', o: 'npm', text: '旧约定:本仓库曾用 npm 管理依赖', schemaId: 'project-conventions@1' },
]

function makePipelineWithExtractor(extractor: Extractor) {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e) })
  const pipeline = new IngestPipeline({
    store, scorer, extractor, sanitizer: SANITIZER,
    provenanceEnabled: true, contradictionThreshold: 3.0,
  })
  return { pipeline, store }
}

function makePipeline(opts: { provenance: boolean; now?: () => number } = { provenance: true }) {
  const clock = opts.now ?? (() => 0)
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: clock })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e) })
  const pipeline = new IngestPipeline({
    store,
    scorer,
    extractor: new SeedFileExtractor(SEEDS),
    sanitizer: SANITIZER,
    provenanceEnabled: opts.provenance,
    contradictionThreshold: 3.0,
    clock,
  })
  return { pipeline, store }
}

test('摄取:sanitize 通过 → 种子提取入库,provenance 指向日志 seq', async () => {
  const { pipeline, store } = makePipeline()
  const records = await pipeline.ingest({
    sessionId: 'sess-1',
    seq: 42,
    role: 'user',
    text: '帮我跑一下统计,注意 seeds 数量',
    cwd: 'workspace/projects/curator',
  })
  assert.equal(records.length, 1)
  const a = store.get(records[0]?.assertion.id ?? '')
  assert.ok(a !== null)
  // A5(2026-10-26,F9):seed 通道 ref 不携带 quote(触发上下文 ≠ 证据出处)
  assert.deepEqual(a.evidence[0]?.ref, { sessionId: 'sess-1', seq: 42, role: 'user' })
  // 中文子串召回
  assert.equal(store.search('统计', 5)[0]?.id, records[0]?.assertion.id)
})

test('摄取:隐私关卡默认拒绝(路径黑名单)', async () => {
  const { pipeline } = makePipeline()
  const records = await pipeline.ingest({
    sessionId: 's', seq: 1, role: 'user',
    text: '统计纪律:实验至少 3 seeds',
    cwd: 'synthetic/Synthetic-Private-Course/fall',
  })
  assert.equal(records.length, 0)
})

test('重复提及:非 seed 提取器同断言合并证据;seed 一次性(F4)', async () => {
  // seed 通道:一次性播种,重复触发零记账(F4,2026-10-25)
  const { pipeline, store } = makePipeline()
  const e = { sessionId: 's1', seq: 1, role: 'user' as const, text: '统计至少 3 seeds', cwd: undefined }
  await pipeline.ingest(e)
  await pipeline.ingest({ ...e, seq: 2 })
  const all = store.list()
  assert.equal(all.length, 1)
  assert.equal(all[0]?.evidence.length, 1, 'seed 重复触发不再追加证据')

  // 非 seed 提取器(rule@1):证据累积语义保持(H2 不变量)
  const { pipeline: p2, store: s2 } = makePipelineWithExtractor(new (class {
    readonly name = 'rule@1'
    async extract(event: { text: string }) {
      return event.text.includes('seeds')
        ? [{ core: { s: 'curator', p: 'HAS_CONVENTION', o: 'stats-seeds', schemaId: 'pc@1' }, text: '统计纪律:实验至少 3 seeds', confidence: 0.9 }]
        : []
    }
  })())
  await p2.ingest(e)
  await p2.ingest({ ...e, seq: 2 })
  assert.equal(s2.list()[0]?.evidence.length, 2, '非 seed 通道重复提及合并证据')
})

test('朴素压制行为(SimpleScorer):新近断言胜出 → 旧断言 superseded', async () => {
  let t = 0
  const { pipeline, store } = makePipeline({ provenance: true, now: () => t })
  // t=0:提及 npm(旧约定入库,recency 权重 1)
  await pipeline.ingest({ sessionId: 's1', seq: 1, role: 'user', text: '我们以前用 npm', cwd: undefined })
  const old = store.list()[0]
  assert.ok(old?.core.o === 'npm')
  // 时间前进 10 个半衰期:旧证据衰减至 ~0.001
  t = 10_000
  await pipeline.ingest({ sessionId: 's1', seq: 2, role: 'user', text: '现在改用 pnpm 了', cwd: undefined })
  const byId = new Map(store.list().map((a) => [a.core.o, a]))
  assert.equal(byId.get('npm')?.status, 'superseded', '新证据胜出压制旧断言')
  assert.equal(byId.get('pnpm')?.status, 'active')
  assert.ok(byId.get('pnpm')?.supersedes.includes(old.id), 'supersedes 链留痕')
})

test('H3 消融:provenance 关闭 → ref 占位,撤销 no-op', async () => {
  const { pipeline, store } = makePipeline({ provenance: false })
  await pipeline.ingest({ sessionId: 's1', seq: 7, role: 'user', text: '统计至少 3 seeds', cwd: undefined })
  const a = store.list()[0]
  assert.ok(a !== null)
  assert.deepEqual(a.evidence[0]?.ref, { sessionId: '', seq: -1, role: 'user' }, '无 provenance → 占位 ref')
  const record = store.revoke({ sessionId: 's1' })
  assert.equal(record.affected.length, 0, '撤销匹配不到 → no-op(H3 消融语义)')
})

test('naive-rag:原始块直存(无提取无 KG)', () => {
  const { pipeline, store } = makePipeline()
  pipeline.ingestChunk({ sessionId: 's1', seq: 1, role: 'user', text: '任意的原始对话内容', cwd: undefined })
  assert.equal(store.list().length, 0, '无 KG 断言')
  assert.equal(store.searchChunks('原始对话', 5).length, 1)
})
