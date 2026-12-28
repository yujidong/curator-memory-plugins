// A11 专项:LLM 冲突检测器接入管线——共存跳过压制 / 替代正常压制 / LLM 失败回退。
import test from 'node:test'
import assert from 'node:assert/strict'
import { IngestPipeline, type ConflictChecker } from '../src/ingest/pipeline.ts'
import { SeedFileExtractor, type SeedEntry } from '../src/ingest/extractor.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'

const SAN = { pathDenylist: [], contentDenylist: [] }
const FUNCTIONAL = ['USES_*', 'PORT', 'PORT_*']
const SEEDS: SeedEntry[] = [
  { s: 'api', p: 'PORT', o: '3000', text: 'api 开发端口 3000', schemaId: 'pc@1' },
  { s: 'api', p: 'PORT', o: '8000', text: 'api 生产环境 8000', schemaId: 'pc@1' },
]

function setup(checker?: ConflictChecker) {
  let t = 0
  const clock = () => t
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: clock })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e), functionalPredicates: FUNCTIONAL })
  const pipeline = new IngestPipeline({
    store, scorer, extractor: new SeedFileExtractor(SEEDS), sanitizer: SAN,
    provenanceEnabled: true, contradictionThreshold: 3.0,
    governance: { tombstones: false, functionalPredicates: FUNCTIONAL },
    clock,
    ...(checker ? { conflictChecker: checker } : {}),
  })
  return { pipeline, store, advance: (ms: number) => { t += ms } }
}

async function ingest(p: IngestPipeline, text: string, seq: number) {
  return p.ingest({ sessionId: 's1', seq, role: 'user', text, cwd: undefined })
}

test('A11:LLM 判"coexist" → 不压制;无 checker → 默认压制(回归)', async () => {
  const coexist: ConflictChecker = { check: async () => 'coexist' }
  const { pipeline, store, advance } = setup(coexist)
  await ingest(pipeline, '开发端口 3000', 1)
  advance(10_000) // 旧证据衰减(10 个半衰期 → 权重 ~0.001)
  await ingest(pipeline, '生产环境 8000', 2)
  const ports = store.list().filter((a) => a.core.p === 'PORT')
  assert.equal(ports.length, 2, '两条端口事实共存')
  assert.ok(ports.every((a) => a.status === 'active'), 'coexist → 全部 active')

  // 回归:不带 checker,同样场景 → 默认压制
  const { pipeline: p2, store: s2, advance: adv2 } = setup()
  await ingest(p2, '开发端口 3000', 1)
  adv2(10_000)
  await ingest(p2, '生产环境 8000', 2)
  assert.equal(s2.list().filter((a) => a.status === 'superseded').length, 1, '无 checker → 默认压制')
})

test('A11:LLM 判"replace" → 压制;LLM 异常 → fail-safe 回退', async () => {
  const replace: ConflictChecker = { check: async () => 'replace' }
  const { pipeline, store, advance } = setup(replace)
  await ingest(pipeline, '开发端口 3000', 1)
  advance(10_000)
  await ingest(pipeline, '生产环境 8000', 2)
  assert.equal(store.list().filter((a) => a.status === 'superseded').length, 1, 'replace → 压制')

  const failing: ConflictChecker = { check: async () => { throw new Error('API down') } }
  const { pipeline: p3, store: s3, advance: adv3 } = setup(failing)
  await ingest(p3, '开发端口 3000', 1)
  adv3(10_000)
  await ingest(p3, '生产环境 8000', 2)
  assert.equal(s3.list().filter((a) => a.status === 'superseded').length, 1, 'LLM 失败 → fail-safe 压制')
})
