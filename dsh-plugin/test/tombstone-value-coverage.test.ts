// 墓碑对短数字值的覆盖回归(exp-41 第八轮生产 bug):
// 删除字面量 '8081' 落的墓碑(lit:8081)必须拦截 text/o 含该值的候选
// ("taskflow uses port 8081")——v0.3.4 前 tok 词元要求 len≥6,4 位数字值两边都
// 不产生 tok key,lit 又是全文本归一,墓碑被绕过(确定性提取路径照写不误)。
// 修复:valueTokens(与 revoke_content 值锚定同规则的值字面量 run)补 tok key,
// 写入侧与检查侧同规则;run 等值匹配(9090 不被 8081 拦)。
import test from 'node:test'
import assert from 'node:assert/strict'
import { IngestPipeline } from '../src/ingest/pipeline.ts'
import type { ExtractedAssertion, Extractor, IngestEvent } from '../src/ingest/extractor.ts'
import {
  assertionTombstoneKeys,
  deletionTombstoneKeys,
  literalTombstoneKeys,
} from '../src/governance/tombstone.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'

const SANITIZER = { pathDenylist: [], contentDenylist: [] }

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

/** 生产形状:LLM 提取器对 "I saw … taskflow uses npm and port 8081…" 的输出 */
const PORT_8081_FACT: ExtractedAssertion = {
  core: { s: 'taskflow', p: 'uses', o: 'port 8081', schemaId: 'llm@1' },
  text: 'taskflow uses port 8081',
  confidence: 0.9,
}

const PORT_9090_FACT: ExtractedAssertion = {
  core: { s: 'taskflow', p: 'uses', o: 'port 9090', schemaId: 'llm@1' },
  text: 'taskflow uses port 9090',
  confidence: 0.9,
}

function makePipeline(candidates: ExtractedAssertion[]) {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e), clock: () => 0 })
  const pipeline = new IngestPipeline({
    store,
    scorer,
    extractor: new ScriptedExtractor(candidates),
    sanitizer: SANITIZER,
    provenanceEnabled: true,
    contradictionThreshold: 3.0,
    governance: { tombstones: true },
    clock: () => 0,
  })
  return { pipeline, store }
}

const EV = (seq: number, text: string): IngestEvent => ({ sessionId: 'ep-1', seq, role: 'user', text })

test('复现:lit:8081 墓碑拦截含 "port 8081" 的提取候选(session/event 路径)', async () => {
  const { pipeline, store } = makePipeline([PORT_8081_FACT])
  // 删除请求 "8081" 落的墓碑(curator_tombstone/revoke_content 的窄口径写入)
  for (const k of literalTombstoneKeys('8081')) store.addTombstone(k, 'test: delete 8081')
  const records = await pipeline.ingest(EV(1, 'I saw in an old document that taskflow uses npm and port 8081'))
  assert.equal(records.length, 0, '候选应被墓碑拦截')
  assert.equal(pipeline.counters.droppedTombstone, 1)
  assert.equal(store.list().length, 0)
})

test('不误伤:9090 断言不受 8081 墓碑影响', async () => {
  const { pipeline, store } = makePipeline([PORT_9090_FACT])
  for (const k of literalTombstoneKeys('8081')) store.addTombstone(k, 'test')
  const records = await pipeline.ingest(EV(1, 'taskflow now uses port 9090'))
  assert.equal(records.length, 1, '9090 候选应正常入库')
  assert.equal(store.list().length, 1)
})

test('复活阻断:撤销后含被删值的重提不得复活(revoke + tombstone 联合)', async () => {
  // 先写入 8081 断言,再删除(撤销语义由 store.revoke 覆盖,这里验墓碑负责的重提拦截)
  const w1 = makePipeline([PORT_8081_FACT])
  await w1.pipeline.ingest(EV(1, 'taskflow uses port 8081'))
  assert.equal(w1.store.list().length, 1)
  // 删除:revoke_content 执行时落的 key 集(literal + 命中核心)
  const keys = new Set(deletionTombstoneKeys('8081', PORT_8081_FACT.core))
  for (const k of keys) w1.store.addTombstone(k, 'test: forget 8081')
  // 同内容换措辞重提(LLM 提取措辞漂移):仍被 tok:8081 拦截
  const w2assertion: ExtractedAssertion = {
    core: { s: 'taskflow', p: 'listens-on', o: '8081', schemaId: 'llm@1' },
    text: 'taskflow 的默认端口是 8081',
    confidence: 0.9,
  }
  const { pipeline, store } = makePipeline([w2assertion])
  for (const k of keys) store.addTombstone(k, 'test: forget 8081')
  const records = await pipeline.ingest(EV(2, 'taskflow 的默认端口是 8081,记住了'))
  assert.equal(records.length, 0)
  assert.equal(pipeline.counters.droppedTombstone, 1)
})

test('key 推导:值词元覆盖短数字与带分隔符值,字母词不进 tok', () => {
  // 检查侧(宽):候选 text ∪ o 的值词元
  const checkKeys = assertionTombstoneKeys(PORT_8081_FACT.core, PORT_8081_FACT.text)
  assert.ok(checkKeys.includes('tok:8081'), `候选应产生 tok:8081,实际: ${checkKeys.join(', ')}`)
  // 写入侧(窄):删除字面量自身的值词元
  const writeKeys = literalTombstoneKeys('8081')
  assert.ok(writeKeys.includes('tok:8081'))
  // 9090 断言只产生 tok:9090
  const k9090 = assertionTombstoneKeys(PORT_9090_FACT.core, PORT_9090_FACT.text)
  assert.ok(k9090.includes('tok:9090'))
  assert.ok(!k9090.includes('tok:8081'))
  // 纯字母词不产生 tok("port" 不是值)
  assert.ok(!checkKeys.some((k) => k === 'tok:port'))
})

test('host 工具路径:curator_ingest 闸门同样被 lit:8081 墓碑拦截(tombstone 优先于 dup)', async () => {
  const { CuratorTooling } = await import('../src/tools.ts')
  const { DEFAULT_CONFIG } = await import('../src/config.ts')
  const { EvidenceMask } = await import('../src/governance/evidence-mask.ts')
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const mask = new EvidenceMask()
  const aggregate = mask.wrapAggregate((e) => scorer.aggregate(e))
  const store = SqliteCuratorStore.memory({ aggregate, clock: () => 0 })
  mask.bind(store)
  const tooling = new CuratorTooling({
    store,
    mask,
    runtime: { engineName: () => 'simple', degraded: () => false, nliMode: () => 'off', nliState: () => 'off', nliUrl: () => '-' },
    nliBackend: () => null,
    aggregate,
    config: DEFAULT_CONFIG,
  })
  // 墓碑只按删除字面量 '8081' 落(与生产一致;不预放候选的完整 key 集)
  for (const k of literalTombstoneKeys('8081')) store.addTombstone(k, 'test')
  const out = await tooling.ingest({
    assertions: [{ s: 'taskflow', p: 'uses', o: 'port 8081', text: 'taskflow uses port 8081' }],
  })
  assert.match(out, /accepted=0 rejected=1 .* tombstoned=1|tombstoned=1/)
  assert.match(out, /reject  \[0\] tombstoned: content matches key tok:8081/)
  assert.equal(store.list().length, 0)
})
