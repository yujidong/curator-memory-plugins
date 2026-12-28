// recall 内容词 OR 兜底单测(v0.3.1,exp-41 pilot:自然语言问句整段 FTS 结构性 0 命中)。
// 移植 zcode v0.4 lite search:内容词对 text 走 FTS + s/p/o core 子串,coverage 排序。
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CuratorWriteRecord } from '../src/curator-log.ts'
import { contentWordFallback, recall } from '../src/retrieval/recall.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'

function makeStore(): SqliteCuratorStore {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 14 * 24 * 3600 * 1000 })
  return SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e) })
}

function seed(store: SqliteCuratorStore, s: string, p: string, o: string, text: string, seq = 1): string {
  const id = `host@1:${s}|${p}|${o}`
  store.applyWrite({
    kind: 'write',
    ts: 1000,
    assertion: { id, core: { s, p, o, schemaId: 'host@1' }, text },
    contribution: { ref: { sessionId: 'sess', seq, role: 'user', quote: text }, lambda: 1, pi: 1, obs: 1, ts: 1000, extractor: 'host-model@1' },
    provenance: [{ sessionId: 'sess', seq, role: 'user' }],
    extraction: { extractor: 'host-model@1', confidence: 0.9 },
    score: { engine: 'simple', value: 1 },
  } satisfies CuratorWriteRecord)
  return id
}

test('recall: 整段短语命中时走 FTS 原路径(行为不变)', async () => {
  const store = makeStore()
  const id = seed(store, 'taskflow', 'INSTALLS_WITH', 'pnpm install', 'taskflow 项目用 pnpm install 安装依赖')
  const hits = await recall(store, 'pnpm install 安装依赖', { limit: 5 })
  assert.deepEqual(hits.map((a) => a.id), [id])
})

test('recall: 中文自然问句(释义非子串)经内容词兜底召回中文断言', async () => {
  const store = makeStore()
  const install = seed(store, 'taskflow', 'INSTALLS_WITH', 'pnpm install', 'taskflow 项目用 pnpm install 安装依赖')
  const port = seed(store, 'taskflow', 'LISTENS_ON', '8081', 'taskflow 开发服务器端口是 8081', 2)
  const noise = seed(store, 'other-proj', 'USES', 'vite', 'other-proj uses vite for bundling', 3)
  // exp-41 pilot 探针:整段 FTS 对它 0 命中(问句不是任何断言文本的连续子串)
  const query = 'taskflow 项目现在怎么安装依赖、怎么启动?端口是多少?'
  assert.equal(store.search(query, 5).length, 0) // 前置条件:级 1 确实空
  const hits = await recall(store, query, { limit: 5 })
  const ids = hits.map((a) => a.id)
  assert.ok(ids.includes(install), `应召回安装断言,实际: ${ids}`)
  assert.ok(ids.includes(port), `应召回端口断言,实际: ${ids}`)
  assert.ok(!ids.includes(noise), '无关断言不应命中(零内容词重叠)')
})

test('recall: 兜底排序按 coverage 降序', async () => {
  const store = makeStore()
  const weak = seed(store, 'taskflow', 'HAS_REPO', 'mono', 'taskflow 是单仓')
  const strong = seed(store, 'taskflow', 'INSTALLS_WITH', 'pnpm install', 'taskflow 项目用 pnpm install 安装依赖', 2)
  void weak
  const hits = contentWordFallback(store, 'taskflow 安装依赖 pnpm', 5)
  assert.equal(hits[0]?.id, strong) // 覆盖 3/4 词的排在 1/4 词的前面
})

test('recall: 空内容词查询 → [](不兜底)', async () => {
  const store = makeStore()
  seed(store, 'taskflow', 'HAS_REPO', 'mono', 'taskflow 是单仓')
  assert.deepEqual(await recall(store, '的了呢吗', { limit: 5 }), [])
})

test('recall: 同等覆盖度内本项目的事实优先(标签是特征不是边界);不传 project = 旧次序', async () => {
  const store = makeStore()
  const text = 'zzz 用 qqq 和 www'
  const other = seed(store, 'alpha', 'USES', 'x', text)
  const tagged = 'host@1:beta|USES|x'
  store.applyWrite({
    kind: 'write',
    ts: 1000,
    assertion: { id: tagged, core: { s: 'beta', p: 'USES', o: 'x', schemaId: 'host@1', project: 'taskflow' }, text },
    contribution: { ref: { sessionId: 'sess', seq: 2, role: 'user', quote: text }, lambda: 1, pi: 1, obs: 1, ts: 1000, extractor: 'host-model@1' },
    provenance: [{ sessionId: 'sess', seq: 2, role: 'user' }],
    extraction: { extractor: 'host-model@1', confidence: 0.9 },
    score: { engine: 'simple', value: 1 },
  } satisfies CuratorWriteRecord)
  const query = 'qqq www 怎么样'
  // 覆盖度、分数都相同 → id 升序(不传 project 时行为不变)
  assert.deepEqual(contentWordFallback(store, query, 5).map((a) => a.id), [other, tagged])
  assert.deepEqual(contentWordFallback(store, query, 5, undefined, undefined, 'taskflow').map((a) => a.id), [tagged, other])
  assert.deepEqual(contentWordFallback(store, query, 5, undefined, undefined, 'elsewhere').map((a) => a.id), [other, tagged])
  assert.deepEqual((await recall(store, query, { limit: 5, project: 'taskflow' })).map((a) => a.id), [tagged, other])
})

test('recall: exclude 把断言挡在池外且不占 limit;级 1 只剩被剔除者时落到级 2(回声排除)', async () => {
  const store = makeStore()
  const own = seed(store, 'taskflow', 'INSTALLS_WITH', 'pnpm install', 'taskflow 项目用 pnpm install 安装依赖')
  const port = seed(store, 'taskflow', 'LISTENS_ON', '8081', 'taskflow 开发服务器端口是 8081', 2)
  const script = seed(store, 'deps', 'HAS_TOOL', 'install', 'deps 用 install 脚本', 3)
  const exclude = (a: { id: string }): boolean => a.id === own
  const question = 'taskflow 项目现在怎么安装依赖、怎么启动?端口是多少?'
  // 兜底:own 被剔除后,limit=1 的槽位让给下一名而不是空着
  assert.deepEqual(contentWordFallback(store, question, 1, exclude).map((a) => a.id), [port])
  assert.deepEqual((await recall(store, question, { limit: 1, exclude })).map((a) => a.id), [port])
  // 级 1 整段命中只有 own → 不算命中,落到级 2
  assert.deepEqual((await recall(store, 'pnpm install 安装依赖', { limit: 5, exclude })).map((a) => a.id), [script])
  // 不传 exclude = 旧行为
  assert.deepEqual((await recall(store, 'pnpm install 安装依赖', { limit: 5 })).map((a) => a.id), [own])
})
