// HttpLlmExtractor 单测(fake fetch,不真起 LLM):正常解析、JSON 容错、空数组、
// 超时 fail-open、memo 命中不重发、窗口滚动、assistant 事件同样提取。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  HttpLlmExtractor,
  EXTRACTOR_VERSION,
  renderWindowPrompt,
} from '../src/ingest/llm-extractor.ts'
import type { IngestEvent } from '../src/ingest/extractor.ts'

const FACTS = [{ s: 'acme-api', p: 'RUNS_ON', o: 'Node 22', sentence: 'acme-api runs on Node 22' }]

/** fake fetch:返回固定 JSON 数组;记录每次请求的 body */
function fakeFetch(content: string, captured: string[] = []) {
  return {
    fetch: (async (_url: string, init: { body: string }) => {
      captured.push(init.body)
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content } }] }),
      }
    }) as unknown as typeof fetch,
    captured,
  }
}

function mkEvent(over: Partial<IngestEvent> = {}): IngestEvent {
  return { sessionId: 's1', seq: 1, role: 'user', text: 'acme-api runs on Node 22', ...over }
}

function mkExtractor(fetchImpl: typeof fetch, over: Record<string, unknown> = {}) {
  const warnings: string[] = []
  const extractor = new HttpLlmExtractor({
    memoPath: null,
    fetchImpl,
    sleepImpl: async () => {},
    logImpl: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
    ...over,
  })
  return { extractor, warnings }
}

test('extract: 正常解析 JSON 数组 → ExtractedAssertion(schemaId llm@1, confidence 0.9)', async () => {
  const { fetch } = fakeFetch(JSON.stringify(FACTS))
  const { extractor } = mkExtractor(fetch)
  const out = await extractor.extract(mkEvent())
  assert.equal(extractor.name, EXTRACTOR_VERSION)
  assert.equal(out.length, 1)
  assert.deepEqual(out[0]?.core, { s: 'acme-api', p: 'RUNS_ON', o: 'Node 22', schemaId: 'llm@1' })
  assert.equal(out[0]?.text, 'acme-api runs on Node 22')
  assert.equal(out[0]?.confidence, 0.9)
})

test('extract: JSON 容错(```json 围栏 + 前后废话 + think 块)', async () => {
  const messy = `<think>想一下</think>好的,提取结果如下:\n\`\`\`json\n${JSON.stringify(FACTS)}\n\`\`\`\n以上。`
  const { fetch } = fakeFetch(messy)
  const { extractor } = mkExtractor(fetch)
  const out = await extractor.extract(mkEvent())
  assert.equal(out.length, 1)
  assert.equal(out[0]?.core.o, 'Node 22')
})

test('extract: 空数组与垃圾输出都 → [](fail-open 解析)', async () => {
  const { fetch: f1 } = fakeFetch('[]')
  const { extractor: e1 } = mkExtractor(f1)
  assert.deepEqual(await e1.extract(mkEvent()), [])
  const { fetch: f2 } = fakeFetch('本轮没有可提取的事实。')
  const { extractor: e2 } = mkExtractor(f2)
  assert.deepEqual(await e2.extract(mkEvent()), [])
})

test('extract: 超时/HTTP 失败重试耗尽 → fail-open 返回 [] + 警告', async () => {
  let calls = 0
  const failing = (async () => {
    calls++
    return { ok: false, status: 500, text: async () => 'boom' }
  }) as unknown as typeof fetch
  const { extractor, warnings } = mkExtractor(failing, { retries: 2 })
  const out = await extractor.extract(mkEvent())
  assert.deepEqual(out, [])
  assert.equal(calls, 2) // retries=2 次尝试
  assert.equal(extractor.calls, 0)
  assert.ok(warnings.some((w) => w.includes('extract failed') && w.includes('HTTP 500')))
})

test('extract: memo 命中不发第二次请求(同窗口同 prompt)', async () => {
  const { fetch, captured } = fakeFetch(JSON.stringify(FACTS))
  const { extractor } = mkExtractor(fetch)
  // 两个不同 session 的首条消息文本相同 → 窗口均为空 + 同 TARGET → 同 memo key
  await extractor.extract(mkEvent({ sessionId: 's1' }))
  await extractor.extract(mkEvent({ sessionId: 's2' }))
  assert.equal(captured.length, 1)
  assert.equal(extractor.calls, 1)
})

test('extract: 窗口缓冲滚动——只带最近 windowSize 条上下文,TARGET 当轮不入缓冲', async () => {
  const { fetch, captured } = fakeFetch('[]')
  const { extractor } = mkExtractor(fetch, { windowSize: 2 })
  await extractor.extract(mkEvent({ seq: 1, text: 'turn-one aaa' }))
  await extractor.extract(mkEvent({ seq: 2, text: 'turn-two bbb' }))
  await extractor.extract(mkEvent({ seq: 3, text: 'turn-three ccc' }))
  await extractor.extract(mkEvent({ seq: 4, text: 'turn-four ddd' }))
  assert.equal(captured.length, 4)
  const prompt4 = JSON.parse(captured[3] ?? '{}').messages[0].content as string
  // 第 4 轮的上下文 = 第 2、3 轮(第 1 轮已滚出窗口)
  assert.ok(!prompt4.includes('turn-one aaa'))
  assert.ok(prompt4.includes('user: turn-two bbb'))
  assert.ok(prompt4.includes('user: turn-three ccc'))
  assert.ok(prompt4.includes('TARGET user: turn-four ddd'))
  // 第 1 轮无上下文,TARGET 直接起
  const prompt1 = JSON.parse(captured[0] ?? '{}').messages[0].content as string
  assert.equal(renderWindowPrompt([], { speaker: 'user', text: 'turn-one aaa' }), prompt1)
})

test('extract: assistant 事件同样提取(TARGET assistant)', async () => {
  const { fetch, captured } = fakeFetch(JSON.stringify(FACTS))
  const { extractor } = mkExtractor(fetch)
  const out = await extractor.extract(mkEvent({ role: 'assistant', text: '确认:acme-api runs on Node 22' }))
  assert.equal(out.length, 1)
  const prompt = JSON.parse(captured[0] ?? '{}').messages[0].content as string
  assert.ok(prompt.includes('TARGET assistant: 确认:acme-api runs on Node 22'))
})

test('extract: 请求参数冻结(temperature 0 / seed 42 / max_tokens 900 / thinking off)', async () => {
  const { fetch, captured } = fakeFetch('[]')
  const { extractor } = mkExtractor(fetch)
  await extractor.extract(mkEvent())
  const body = JSON.parse(captured[0] ?? '{}')
  assert.equal(body.model, 'qa-answer-qwen3-4b')
  assert.equal(body.temperature, 0)
  assert.equal(body.seed, 42)
  assert.equal(body.max_tokens, 900)
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false })
})
