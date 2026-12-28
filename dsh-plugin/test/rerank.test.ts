// rerank.ts 单测:NLI 重排召回瀑布(fts → broadened → scan)、内容词提取、记忆化、
// 相关性公式、recall.ts Reranker 接缝适配。NLI 用确定性假后端(无网络)。
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CuratorWriteRecord } from '../src/curator-log.ts'
import type { EvidenceContribution, KGAssertion } from '../src/model.ts'
import type { NliBackend, NliProbs } from '../src/scoring/nli.ts'
import { recall } from '../src/retrieval/recall.ts'
import {
  MemoizedNliBackend,
  broadenedFtsQuery,
  contentWords,
  dualRelevance,
  nliReranker,
  nliRelevance,
  rerankRecall,
  scoreAssertions,
} from '../src/retrieval/rerank.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'

// ---------------------------------------------------------------------------
// 测试仪器
// ---------------------------------------------------------------------------

const aggregate = (evidence: readonly EvidenceContribution[]) =>
  evidence.reduce((acc, e) => e.pi * e.lambda, 0)

function store(): SqliteCuratorStore {
  return SqliteCuratorStore.memory({ aggregate })
}

function contribution(sessionId: string, seq: number, lambda = 2): EvidenceContribution {
  return { ref: { sessionId, seq, role: 'user' }, lambda, pi: 1, obs: 0.9, ts: 1000, extractor: 'test' }
}

function write(id: string, text: string, c: EvidenceContribution, extra: Partial<CuratorWriteRecord> = {}): CuratorWriteRecord {
  return {
    kind: 'write',
    ts: c.ts,
    assertion: { id, core: { s: 't', p: 'P', o: id, schemaId: 'test@1' }, text },
    contribution: c,
    provenance: [c.ref],
    extraction: { extractor: 'test@1', confidence: 0.9 },
    score: { engine: 'llr', value: 0 },
    ...extra,
  }
}

/** 确定性假 NLI:relevance 表 key = `${premise}||${hypothesis}`;缺省低分。统计调用数。 */
class FakeNli implements NliBackend {
  readonly modelId = 'fake-nli'
  private table: Map<string, NliProbs>
  calls = 0
  constructor(table: Map<string, NliProbs> = new Map()) {
    this.table = table
  }
  async probs(premise: string, hypotheses: string[]): Promise<NliProbs[]> {
    this.calls++
    return hypotheses.map((h) => this.table.get(`${premise}||${h}`) ?? LOW)
  }
}

const HIGH: NliProbs = { contradict: 0.02, neutral: 0.08, entail: 0.9 }
const LOW: NliProbs = { contradict: 0.6, neutral: 0.35, entail: 0.05 }

/** 便捷:该 (query, 断言文本) 对给 HIGH(双向:dual 打分两个方向都查表) */
function mark(table: Map<string, NliProbs>, query: string, ...texts: string[]): void {
  for (const t of texts) {
    table.set(`${query}||${t}`, HIGH)
    table.set(`${t}||${query}`, HIGH)
  }
}

// ---------------------------------------------------------------------------
// 内容词 + 广谱查询
// ---------------------------------------------------------------------------

test('contentWords:去功能词、≥2 codepoint、小写、保序去重、中文整段成词', () => {
  const ws = contentWords("What's the DEADLINE, and which venue? 预注册不可改")
  assert.deepEqual(ws, ["what's", 'deadline', 'venue', '预注册不可改'])
  // "what's" 保留撇号;the/and/which 是功能词;a 单字符剔除
  assert.deepEqual(contentWords('a an I 8 42 ok'), ['42'])
})

test('broadenedFtsQuery:OR 连接、trigram 下限(≥3 codepoint)、引号转义、空查询空串', () => {
  assert.equal(broadenedFtsQuery('what is the page limit?'), '"page" OR "limit"')
  assert.equal(broadenedFtsQuery('仓库 用 pnpm'), '"pnpm"') // 2 字 CJK 与短词剔除
  assert.equal(broadenedFtsQuery('quoted "x" word'), '"quoted" OR "word"') // 引号是词边界
  assert.equal(broadenedFtsQuery('a of to'), '')
})

// ---------------------------------------------------------------------------
// 相关性公式 + 记忆化
// ---------------------------------------------------------------------------

test('nliRelevance/dualRelevance:公式与缺省融合权重', () => {
  const p: NliProbs = { contradict: 0.1, neutral: 0.3, entail: 0.6 }
  assert.ok(Math.abs(nliRelevance(p) - 0.8) < 1e-12)
  // rev.entail 0.6 + 0.15·0.8 = 0.72
  assert.ok(Math.abs(dualRelevance(p, { contradict: 0.2, neutral: 0.2, entail: 0.6 }) - 0.72) < 1e-12)
})

test('MemoizedNliBackend:同 (premise,hypotheses) 命中缓存,假后端只调一次;hypotheses 顺序即 key 的一部分', async () => {
  const inner = new FakeNli(new Map([['q||h1', HIGH], ['q||h2', HIGH]]))
  const memo = new MemoizedNliBackend(inner)
  const r1 = await memo.probs('q', ['h1', 'h2'])
  const r2 = await memo.probs('q', ['h1', 'h2'])
  assert.equal(inner.calls, 1)
  assert.deepEqual(r1, r2)
  assert.equal(memo.hits, 1)
  assert.equal(memo.misses, 1)
  assert.equal(memo.size, 1)
  assert.equal(memo.modelId, 'fake-nli')
  await memo.probs('q', ['h2', 'h1']) // 顺序不同 = 新 key
  assert.equal(inner.calls, 2)
})

// ---------------------------------------------------------------------------
// scoreAssertions 原语
// ---------------------------------------------------------------------------

test('scoreAssertions:dual 打分、空输入不发请求、forward 模式减半调用', async () => {
  const table = new Map<string, NliProbs>()
  mark(table, 'q1', 'good text', 'also good')
  const nli = new FakeNli(table)
  const as = (): KGAssertion[] => [
    { id: 'a', text: 'good text' } as KGAssertion,
    { id: 'b', text: 'bad text' } as KGAssertion,
  ]
  const dual = await scoreAssertions('q1', as(), nli)
  assert.equal(nli.calls, 1 + 2) // 1 fwd 批量 + 每断言 1 反向
  assert.equal(dual.length, 2)
  assert.ok(dual[0].relevance > dual[1].relevance)

  const empty = await scoreAssertions('q1', [], nli)
  assert.deepEqual(empty, [])
  const blank = await scoreAssertions('  ', as(), nli)
  assert.deepEqual(blank, [])
  assert.equal(nli.calls, 3) // 两次空输入均未发请求

  const fwd = await scoreAssertions('q1', as(), nli, { directions: 'forward' })
  assert.equal(nli.calls, 4) // 仅 1 次 fwd
  assert.ok(Math.abs(fwd[0].relevance - nliRelevance(HIGH)) < 1e-12)
})

// ---------------------------------------------------------------------------
// 三级瀑布
// ---------------------------------------------------------------------------

test('级 fts:整短语命中 → 只重排命中集,阈值过滤 + topK 截断', async () => {
  const s = store()
  s.applyWrite(write('deadline', 'ARR October 2026 deadline: 2026-10-12', contribution('s1', 1)))
  s.applyWrite(write('pages', 'ARR long paper limit: 8 pages main text', contribution('s1', 2)))
  const q = 'ARR October 2026 deadline' // 是 deadline 文本的连续子串
  const table = new Map<string, NliProbs>()
  mark(table, q, 'ARR October 2026 deadline: 2026-10-12', 'ARR long paper limit: 8 pages main text')
  const res = await rerankRecall(q, s, new FakeNli(table), { topK: 5, minRelevance: 0.5 })
  assert.equal(res.stage, 'fts')
  assert.equal(res.candidates, 1)
  // 'pages' 即使 NLI 高分也不得出现——fts 级候选池只有整短语命中者
  assert.deepEqual(res.assertions.map((a) => a.id), ['deadline'])

  // 阈值剪枝:唯一候选低分 → 空结果(但 stage 仍 fts)
  const low = new Map<string, NliProbs>()
  const res2 = await rerankRecall(q, s, new FakeNli(low), { topK: 5, minRelevance: 0.5 })
  assert.equal(res2.assertions.length, 0)
})

test('级 broadened:整短语 0 命中、内容词部分重叠 → OR 并集入池重排', async () => {
  const s = store()
  s.applyWrite(write('deadline', 'ARR October 2026 deadline: 2026-10-12', contribution('s1', 1)))
  s.applyWrite(write('pages', 'ARR long paper limit: 8 pages main text', contribution('s1', 2)))
  const q = 'how many pages can the paper be?'
  const table = new Map<string, NliProbs>()
  mark(table, q, 'ARR long paper limit: 8 pages main text')
  const res = await rerankRecall(q, s, new FakeNli(table), { topK: 5, minRelevance: 0 })
  assert.equal(res.stage, 'broadened')
  // 'pages' ⊂ "8 pages"(trigram 子串)命中;deadline 文本无重叠词
  assert.equal(res.candidates, 1)
  assert.equal(res.assertions[0].id, 'pages')
})

test('级 scan:词表完全不相交(中文查询 vs 英文库)→ 全量 active-like 扫描', async () => {
  const s = store()
  s.applyWrite(write('deadline', 'ARR October 2026 deadline: 2026-10-12', contribution('s1', 1)))
  s.applyWrite(write('pages', 'ARR long paper limit: 8 pages main text', contribution('s1', 2)))
  const q = '项目统计纪律要求什么'
  const table = new Map<string, NliProbs>()
  mark(table, q, 'ARR long paper limit: 8 pages main text')
  const res = await rerankRecall(q, s, new FakeNli(table), { topK: 1, minRelevance: 0 })
  assert.equal(res.stage, 'scan')
  assert.equal(res.candidates, 2)
  assert.equal(res.assertions.length, 1)
  assert.equal(res.assertions[0].id, 'pages')
})

test('scan 可见性:排除 revoked/decayed,保留 superseded(与 store.search 一致)', async () => {
  const s = store()
  s.applyWrite(write('kept-active', 'alpha convention text', contribution('s1', 1)))
  s.applyWrite(write('kept-superseded', 'beta convention text', contribution('s1', 2)))
  s.applyWrite(write('winner', 'gamma convention text', contribution('s2', 1, 9), { supersedes: ['kept-superseded'] }))
  s.applyWrite(write('revoked-one', 'delta convention text', contribution('s3', 1)))
  s.revoke({ sessionId: 's3' })
  const q = '完全不重叠的查询词组'
  const table = new Map<string, NliProbs>()
  mark(table, q, 'beta convention text')
  const res = await rerankRecall(q, s, new FakeNli(table), { topK: 10, minRelevance: 0 })
  assert.equal(res.stage, 'scan')
  const ids = res.assertions.map((a) => a.id)
  assert.ok(ids.includes('kept-superseded'), 'superseded 仍可检索')
  assert.ok(!ids.includes('revoked-one'), 'revoked 不可见')
})

test('空查询:不发 NLI 请求,空结果', async () => {
  const s = store()
  s.applyWrite(write('x', 'some text', contribution('s1', 1)))
  const nli = new FakeNli()
  const res = await rerankRecall('   ', s, nli, { topK: 5, minRelevance: 0 })
  assert.deepEqual(res.assertions, [])
  assert.equal(nli.calls, 0)
})

test('确定性:同查询重放 → 相同输出,且记忆化后假后端零新增调用', async () => {
  const s = store()
  s.applyWrite(write('a', 'deadline is october', contribution('s1', 1)))
  s.applyWrite(write('b', 'limit is eight pages', contribution('s1', 2)))
  const q = 'what is the deadline?'
  const table = new Map<string, NliProbs>()
  mark(table, q, 'deadline is october')
  const inner = new FakeNli(table)
  const memo = new MemoizedNliBackend(inner)
  const r1 = await rerankRecall(q, s, memo, { topK: 5, minRelevance: 0 })
  const innerCalls = inner.calls
  const r2 = await rerankRecall(q, s, memo, { topK: 5, minRelevance: 0 })
  assert.deepEqual(r2.assertions.map((a) => a.id), r1.assertions.map((a) => a.id))
  assert.deepEqual(r2.assertions.map((a) => a.relevance), r1.assertions.map((a) => a.relevance))
  assert.equal(inner.calls, innerCalls, '重放零新增后端调用')
  assert.ok(memo.hits >= 1, '第二次查询全部命中缓存')
})

// ---------------------------------------------------------------------------
// recall.ts Reranker 接缝
// ---------------------------------------------------------------------------

test('nliReranker:接入 recall() 的 P2 接缝,按 NLI 相关性重排 + 阈值过滤', async () => {
  const s = store()
  s.applyWrite(write('low', 'low relevance text but fts hit low', contribution('s1', 1)))
  s.applyWrite(write('high', 'high relevance text but fts hit high', contribution('s1', 2)))
  const q = 'fts hit'
  const table = new Map<string, NliProbs>()
  mark(table, q, 'high relevance text but fts hit high')
  const reranker = nliReranker(new FakeNli(table), { minRelevance: 0.5 })
  const out = await recall(s, q, { limit: 5, reranker })
  assert.deepEqual(out.map((a) => a.id), ['high']) // low 被阈值剪掉
  const reranker2 = nliReranker(new FakeNli(table), { minRelevance: -1 })
  const out2 = await recall(s, q, { limit: 5, reranker: reranker2 })
  assert.deepEqual(out2.map((a) => a.id), ['high', 'low']) // 高相关在前
})
