// 装配接线单测:fake ctx(记录 register 调用)上 apply() 后 tools/commands/skills 注册齐全;
// engine='simple' 不触碰 sidecar(零 fetch);engine='llr' + nli.mode='off' 降级且 status 可见。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.ts'
import { pinnedSyntheticPrivatePolicy } from './fixtures/synthetic-private-policy.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'

interface RecordedTool {
  name: string
  execute(args: unknown, exec: unknown): Promise<unknown>
}

function applyWithSyntheticPolicy(ctx: unknown, config: Parameters<typeof apply>[1] = {}): Promise<void> {
  return apply(ctx as never, { ...config, sanitizer: pinnedSyntheticPrivatePolicy() })
}

function fakeCtx() {
  const calls = {
    on: [] as string[],
    listeners: new Map<string, (...args: unknown[]) => unknown>(),
    tools: [] as RecordedTool[],
    commands: [] as Array<{ name: string }>,
    skills: [] as Array<{ name: string }>,
  }
  const ctx = {
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      calls.on.push(event)
      calls.listeners.set(event, listener)
    },
    tools: {
      register: (tool: RecordedTool) => {
        calls.tools.push(tool)
      },
    },
    commands: {
      register: (def: { name: string }) => {
        calls.commands.push(def)
      },
    },
    skills: {
      register: (def: { name: string }) => {
        calls.skills.push(def)
      },
    },
  }
  return { ctx, calls }
}

test('wiring: engine simple —— 8 工具 + /curator 命令 + skill 注册齐全,不触碰 sidecar', async () => {
  const origFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls++
    throw new Error('no network in wiring test')
  }) as unknown as typeof fetch
  try {
    const { ctx, calls } = fakeCtx()
    await applyWithSyntheticPolicy(ctx, { store: { path: ':memory:' } })
    assert.deepEqual(
      calls.tools.map((t) => t.name).sort(),
      [
        'curator_audit',
        'curator_ingest',
        'curator_repair',
        'curator_revoke_content',
        'curator_search',
        'curator_status',
        'curator_tombstone',
        'curator_untombstone',
      ],
    )
    assert.deepEqual(calls.commands.map((c) => c.name), ['curator'])
    assert.deepEqual(calls.skills.map((s) => s.name), ['curator'])
    assert.deepEqual(calls.on.sort(), ['agent/pre-step', 'session/event'])
    assert.equal(fetchCalls, 0) // simple 引擎零 sidecar 接触
  } finally {
    globalThis.fetch = origFetch
  }
})

test('wiring: engine llr + nli.mode off —— 降级 simple 且 curator_status 可见 degraded', async () => {
  const origFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls++
    throw new Error('no network in wiring test')
  }) as unknown as typeof fetch
  const origWarn = console.warn
  const warnings: string[] = []
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '))
  }
  try {
    const { ctx, calls } = fakeCtx()
    await applyWithSyntheticPolicy(ctx, {
      store: { path: ':memory:' },
      scoring: { engine: 'llr', nli: { mode: 'off' } } as never,
    })
    assert.equal(fetchCalls, 0) // mode=off 不探健康
    assert.ok(warnings.some((w) => w.includes('降级')))
    const statusTool = calls.tools.find((t) => t.name === 'curator_status')
    assert.ok(statusTool !== undefined)
    const result = (await statusTool.execute({}, null)) as { text: string }
    assert.match(result.text, /engine:\s+simple \(DEGRADED/)
    assert.match(result.text, /nli:\s+mode=off/)
  } finally {
    globalThis.fetch = origFetch
    console.warn = origWarn
  }
})

test('wiring: memory.mode=off —— 提前返回,什么都不注册', async () => {
  const { ctx, calls } = fakeCtx()
  await applyWithSyntheticPolicy(ctx, { memory: { mode: 'off' }, store: { path: ':memory:' } })
  assert.equal(calls.tools.length, 0)
  assert.equal(calls.on.length, 0)
})

// ---- extract.backend 装配(v0.3 确定性提取路径) ----

/** 假 session/event:采集监听器的最小输入。
 *  注意载荷形状(dsh SessionEventMap,exp-41 根因):user/message 的文本在 data.content;
 *  assistant/message 的文本在 data.message.content({turn, step, message, usage?})。 */
const fakeSession = { id: 'sess-w', header: { cwd: 'workspace/tmp' } }
const msgEvent = (type: string, text: string, seq: number, source?: { kind: string; plugin?: string }) =>
  type === 'assistant/message'
    ? { type, seq, time: seq, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text }] }, ...(source ? { source } : {}) } }
    : { type, seq, time: seq, data: { content: [{ type: 'text', text }], ...(source ? { source } : {}) } }

/** 等异步 ingest 链跑完(pipeline.ingest 是 void 派发;轮询到条件或超时) */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 1))
}

test('wiring: extract.backend=llm —— user/assistant 事件都过 LLM 提取器', async () => {
  const origFetch = globalThis.fetch
  const origHome = process.env.DSH_HOME
  const llmCalls: string[] = []
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    llmCalls.push(`${url} ${init.body}`)
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '[]' } }] }) }
  }) as unknown as typeof fetch
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'curator-wiring-'))
  try {
    const { ctx, calls } = fakeCtx()
    await applyWithSyntheticPolicy(ctx, { store: { path: ':memory:' }, extract: { backend: 'llm' } } as never)
    const onEvent = calls.listeners.get('session/event')
    assert.ok(onEvent !== undefined)
    onEvent(fakeSession, msgEvent('user/message', 'gateway listens on port 8081', 1))
    await until(() => llmCalls.length >= 1)
    assert.equal(llmCalls.length, 1)
    assert.ok(llmCalls[0]?.startsWith('http://127.0.0.1:8002/v1/chat/completions'))
    assert.ok(llmCalls[0]?.includes('TARGET user: gateway listens on port 8081'))
    // assistant/message 同采(仅 llm 后端)
    onEvent(fakeSession, msgEvent('assistant/message', '确认,端口就是 8081', 2))
    await until(() => llmCalls.length >= 2)
    assert.equal(llmCalls.length, 2)
    assert.ok(llmCalls[1]?.includes('TARGET assistant: 确认,端口就是 8081'))
  } finally {
    globalThis.fetch = origFetch
    if (origHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = origHome
  }
})

test('wiring: extract.backend=seed(默认)—— 事件不触碰 LLM 端点,行为与现状一致', async () => {
  const origFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls++
    throw new Error('no network in wiring test')
  }) as unknown as typeof fetch
  try {
    const { ctx, calls } = fakeCtx()
    await applyWithSyntheticPolicy(ctx, { store: { path: ':memory:' } })
    const onEvent = calls.listeners.get('session/event')
    assert.ok(onEvent !== undefined)
    onEvent(fakeSession, msgEvent('user/message', '帮我跑一下统计,注意 seeds 数量', 1))
    onEvent(fakeSession, msgEvent('assistant/message', '助手消息在 seed 模式不采集', 2))
    await until(() => false) // 给异步链一个排空机会(固定等 100ms)
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = origFetch
  }
})

// ---- 会话开始摘要注入(v0.3.4,exp-41:zcode session-start.mjs 同义) ----

/** 预写库:断言直接落盘(apply 打开同一路径即得已有记忆) */
function preseedStore(dbPath: string, text: string, o = 'digest-value', project?: string, subject = 'demo'): void {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 14 * 24 * 3600 * 1000 })
  const store = SqliteCuratorStore.open(dbPath, { aggregate: (e) => scorer.aggregate(e) })
  // A10:预种子时间戳须为当前(超 28 天不进 fill 池;旧 ts=1000 会被正确排除)
  const now = Date.now()
  store.applyWrite({
    kind: 'write',
    ts: now,
    assertion: { id: `host@1:${subject}|HAS|${o}`, core: { s: subject, p: 'HAS', o, schemaId: 'host@1', ...(project ? { project } : {}) }, text },
    contribution: { ref: { sessionId: 'old-sess', seq: 1, role: 'user', quote: text }, lambda: 1, pi: 1, obs: 1, ts: now, extractor: 'host-model@1' },
    provenance: [{ sessionId: 'old-sess', seq: 1, role: 'user' }],
    extraction: { extractor: 'host-model@1', confidence: 0.9 },
    score: { engine: 'simple', value: 1 },
  })
  store.close()
}

const userMsg = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] })

interface FakeDecision {
  kind: string
  messages: Array<{ role: string; content: ReadonlyArray<{ type: string; text?: string }> }>
}

/** 调一次 pre-step 瀑布(query = messages 里最近的用户文本) */
async function runPreStep(
  listener: (...args: unknown[]) => unknown,
  sessionId: string,
  userText: string,
  history: FakeDecision['messages'] = [],
  cwd?: string,
): Promise<FakeDecision> {
  const agent = { session: { id: sessionId, ...(cwd !== undefined ? { header: { cwd } } : {}), deriveMessages: () => history } }
  return (await listener(
    { agent, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [userMsg(userText)] }),
  )) as FakeDecision
}

test('digest: 会话首个 pre-step 注入 top-N 摘要;空库不注入;次步不重复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'curator-digest-'))
  const { ctx, calls } = fakeCtx()
  await applyWithSyntheticPolicy(ctx, { store: { path: join(dir, 'c.sqlite') } })
  const preStep = calls.listeners.get('agent/pre-step')
  assert.ok(preStep !== undefined)

  // 空库:首 step 也不注入(摘要 0 条 + 查询 0 召回)
  const empty = await runPreStep(preStep, 'sess-empty', '你好')
  assert.equal(empty.messages.length, 1)

  // 有库:首 step 注入摘要(查询与断言文本无关,纯 query-free digest)
  preseedStore(join(dir, 'c.sqlite'), '摘要断言:gateway 服务监听 8081 端口')
  const first = await runPreStep(preStep, 'sess-1', '你好')
  assert.equal(first.messages.length, 2)
  const block = first.messages[1]?.content[0]?.text ?? ''
  assert.ok(block.startsWith('[curator memory]'))
  assert.ok(block.includes('摘要断言:gateway 服务监听 8081 端口'))

  // 第二 step:摘要不再注入(查询也无召回)→ 不追加任何块
  const second = await runPreStep(preStep, 'sess-1', '继续聊聊', first.messages)
  assert.equal(second.messages.length, 1)
})

test('首块四倍: 会话的第一个块容纳超过 topN 的同项目摘要;之后的块回到常规上限(2026-12-12)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'curator-first-block-'))
  const { ctx, calls } = fakeCtx()
  await applyWithSyntheticPolicy(ctx, { store: { path: join(dir, 'c.sqlite') } })
  const preStep = calls.listeners.get('agent/pre-step')
  assert.ok(preStep !== undefined)
  const dbPath = join(dir, 'c.sqlite')
  const texts: string[] = []
  for (let i = 0; i < 24; i++) {
    const t = `release checklist item number ${i} belongs to the deployment notes of the week`
    texts.push(t)
    preseedStore(dbPath, t, `v${i}`, 'demo-repo', `demo-${i}`)
  }
  const cwd = join(dir, 'demo-repo')
  const factLines = (d: FakeDecision) => (d.messages[1]?.content[0]?.text ?? '').split('\n').filter((l) => l.startsWith('- [')).length

  // 首块:同项目 24 条都在 topN(8)×4 以内 → 全部注入(常规上限只会给 8 条)
  const first = await runPreStep(preStep, 'sess-fb', '你好', [], cwd)
  assert.equal(first.messages.length, 2)
  assert.equal(factLines(first), 24)

  // 之后:上下文里已有一条记忆行 → 常规上限(topN=8),其余 23 条不会被一次塞进来
  const role = first.messages[1]?.role
  const history: FakeDecision['messages'] = [
    userMsg('上一轮'),
    { role, content: [{ type: 'text', text: `[curator memory]\n- [high] ${texts[0]} (source: old-sess#1)` }] },
  ]
  const later = await runPreStep(preStep, 'sess-fb-2', '你好', history, cwd)
  assert.equal(later.messages.length, 2)
  assert.ok(factLines(later) <= 8, `later block carried ${factLines(later)} facts`)
})

test('digest: 与查询召回合并去重(同一断言只出现一次)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'curator-digest-'))
  const dbPath = join(dir, 'c.sqlite')
  preseedStore(dbPath, '网关约定:统一走 8081 端口')
  const { ctx, calls } = fakeCtx()
  await applyWithSyntheticPolicy(ctx, { store: { path: dbPath } })
  const preStep = calls.listeners.get('agent/pre-step')
  assert.ok(preStep !== undefined)
  // 查询直接命中该断言(FTS 子串);摘要也含它 → 合并后只出现一次
  const d = await runPreStep(preStep, 'sess-2', '网关约定:统一走 8081 端口')
  assert.equal(d.messages.length, 2)
  const block = d.messages[1]?.content[0]?.text ?? ''
  const occurrences = block.split('网关约定:统一走 8081 端口').length - 1
  assert.equal(occurrences, 1)
})

test('digest: sessionDigest=false 关闭后首 step 不注入摘要', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'curator-digest-'))
  const dbPath = join(dir, 'c.sqlite')
  preseedStore(dbPath, '摘要断言:不应出现')
  const { ctx, calls } = fakeCtx()
  await applyWithSyntheticPolicy(ctx, { store: { path: dbPath }, inject: { sessionDigest: false } } as never)
  const preStep = calls.listeners.get('agent/pre-step')
  assert.ok(preStep !== undefined)
  const d = await runPreStep(preStep, 'sess-3', '你好')
  assert.equal(d.messages.length, 1)
})

// ---- 回声排除(read-replay 实验 2,2026-12-12:provenance 作为相关性信号) ----

/** 写一条带指定出处会话与证据时间的断言 */
function seedWithSource(dbPath: string, id: string, text: string, sessionId: string, ts: number): void {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 14 * 24 * 3600 * 1000 })
  const store = SqliteCuratorStore.open(dbPath, { aggregate: (e) => scorer.aggregate(e) })
  store.applyWrite({
    kind: 'write',
    ts,
    assertion: { id, core: { s: 'proj', p: 'HAS_CONVENTION', o: id, schemaId: 'host@1' }, text },
    contribution: { ref: { sessionId, seq: 1, role: 'user', quote: text }, lambda: 1, pi: 1, obs: 1, ts, extractor: 'host-model@1' },
    provenance: [{ sessionId, seq: 1, role: 'user' }],
    extraction: { extractor: 'host-model@1', confidence: 0.9 },
    score: { engine: 'simple', value: 1 },
  })
  store.close()
}

const blockText = (d: FakeDecision): string => d.messages[d.messages.length - 1]?.content[0]?.text ?? ''

const OWN = '本会话约定:统一走 8081 端口'
const OTHER = '他会话约定:统一走 9091 端口'

test('回声排除: 本会话自己记下的断言不再注入,别的会话记下的照常;compaction 之后恢复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'curator-echo-'))
  const dbPath = join(dir, 'c.sqlite')
  const now = Date.now()
  seedWithSource(dbPath, 'proj@1:proj|HAS_CONVENTION|own', OWN, 'sess-echo', now)
  seedWithSource(dbPath, 'proj@1:proj|HAS_CONVENTION|other', OTHER, 'sess-other', now)
  const { ctx, calls } = fakeCtx()
  await applyWithSyntheticPolicy(ctx, { store: { path: dbPath } })
  const preStep = calls.listeners.get('agent/pre-step')
  const onEvent = calls.listeners.get('session/event')
  assert.ok(preStep !== undefined && onEvent !== undefined)

  // 对 sess-echo:自己的断言已在上下文里,只注入别的会话记下的
  const asOwner = await runPreStep(preStep, 'sess-echo', '你好')
  assert.equal(asOwner.messages.length, 2)
  assert.ok(blockText(asOwner).includes(OTHER), '别的会话记下的断言应注入')
  assert.ok(!blockText(asOwner).includes(OWN), '本会话自己的断言是回声')

  // 反过来同理:回声按证据的出处会话判定,与时间先后无关
  const asOther = await runPreStep(preStep, 'sess-other', '你好')
  assert.ok(blockText(asOther).includes(OWN))
  assert.ok(!blockText(asOther).includes(OTHER))

  // compaction 之后:此前的上下文被摘要取代 → 本会话更早记下的断言重新可注入
  onEvent({ id: 'sess-echo', header: { cwd: 'proj' } }, { type: 'compaction/end', seq: 50, time: now + 1000, data: {} })
  const afterCompaction = await runPreStep(preStep, 'sess-echo', '你好')
  assert.ok(blockText(afterCompaction).includes(OWN), 'compaction 之后自有断言恢复可注入')
  // 边界按会话计:别的会话没发生 compaction,自己的断言仍是回声
  const stillOther = await runPreStep(preStep, 'sess-other', '你好')
  assert.ok(!blockText(stillOther).includes(OTHER))
})

test('回声排除: excludeOwnSession=false 保持旧行为', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'curator-echo-'))
  const dbPath = join(dir, 'c.sqlite')
  seedWithSource(dbPath, 'proj@1:proj|HAS_CONVENTION|own', OWN, 'sess-echo', Date.now())
  const { ctx, calls } = fakeCtx()
  await applyWithSyntheticPolicy(ctx, { store: { path: dbPath }, inject: { excludeOwnSession: false } } as never)
  const preStep = calls.listeners.get('agent/pre-step')
  assert.ok(preStep !== undefined)
  const d = await runPreStep(preStep, 'sess-echo', '你好')
  assert.equal(d.messages.length, 2)
  assert.ok(blockText(d).includes(OWN))
})

test('wiring: 系统注入的 user/message 不进提取(source.kind 过滤,v0.3.7)', async () => {
  const origFetch = globalThis.fetch
  const origHome = process.env.DSH_HOME
  const llmCalls: string[] = []
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    llmCalls.push(`${url} ${init.body}`)
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '[]' } }] }) }
  }) as unknown as typeof fetch
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'curator-wiring-'))
  try {
    const { ctx, calls } = fakeCtx()
    await applyWithSyntheticPolicy(ctx, { store: { path: ':memory:' }, extract: { backend: 'llm' } } as never)
    const onEvent = calls.listeners.get('session/event')
    assert.ok(onEvent !== undefined)
    // 系统注入三种实测 kind:全部不进提取
    onEvent(fakeSession, msgEvent('user/message', 'Current DSH file policy: danger-full-access', 1, { kind: 'plugin', plugin: 'dsh-system-prompt' }))
    onEvent(fakeSession, msgEvent('user/message', 'The following workspace instructions…', 2, { kind: 'agent-instructions' }))
    onEvent(fakeSession, msgEvent('user/message', 'A skill is a reusable set…', 3, { kind: 'skill-catalog' }))
    await until(() => llmCalls.length > 0)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(llmCalls.length, 0, '系统注入不应触发提取')
    // 真实用户输入(kind='user')照常提取
    onEvent(fakeSession, msgEvent('user/message', 'gateway listens on port 8081', 4, { kind: 'user' }))
    await until(() => llmCalls.length === 1)
    assert.equal(llmCalls.length, 1)
    assert.ok(llmCalls[0]?.includes('TARGET user: gateway listens on port 8081'))
    // 无 source 的 user/message 保持现有行为(允许)
    onEvent(fakeSession, msgEvent('user/message', 'gateway also serves metrics on 9091', 5))
    await until(() => llmCalls.length === 2)
    assert.equal(llmCalls.length, 2)
  } finally {
    globalThis.fetch = origFetch
    if (origHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = origHome
  }
})


test('wiring: curator_repair exposes the four-stage host-in-the-loop protocol', async () => {
  const { ctx, calls } = fakeCtx()
  await applyWithSyntheticPolicy(ctx, { store: { path: ':memory:' } })
  const exec = { agent: { id: 'sess-repair', session: { header: { cwd: 'workspace/proj-alpha' } } } }
  const ingest = calls.tools.find((tool) => tool.name === 'curator_ingest')!
  await ingest.execute({
    sessionId: 'sess-repair',
    assertions: [
      { s: 'demo', p: 'USES', o: 'npm', text: 'demo uses npm', confidence: 0.9 },
      { s: 'demo', p: 'RUNS_ON', o: 'node --test', text: 'tests use node --test', confidence: 0.9 },
    ],
  }, exec)
  const repair = calls.tools.find((tool) => tool.name === 'curator_repair')
  assert.ok(repair !== undefined)

  const candidates = (await repair.execute({ action: 'candidates', failure: 'npm test failed' }, exec)) as { text: string }
  const repairId = /repairId: (\S+)/.exec(candidates.text)?.[1]
  assert.ok(repairId)
  assert.match(candidates.text, /host@1:demo\|USES\|npm/)
  const selected = (await repair.execute({
    action: 'select', repairId, targets: [{ id: 'host@1:demo|USES|npm', rationale: 'it caused the failing command' }],
  }, exec)) as { text: string }
  assert.match(selected.text, /AFFIRM/)
  const plan = (await repair.execute({ action: 'plan', repairId, restatements: [] }, exec)) as { text: string }
  assert.match(plan.text, /DRY RUN, nothing changed/)
  const execution = (await repair.execute({ action: 'execute', repairId, confirm: true, dryRun: false }, exec)) as { text: string }
  assert.match(execution.text, /revoked: host@1:demo\|USES\|npm/)
  const audit = calls.tools.find((tool) => tool.name === 'curator_audit')!
  const audited = (await audit.execute({ subject: 'demo' }, exec)) as { text: string }
  assert.match(audited.text, /host@1:demo\|USES\|npm[^]*?status:\s+revoked/)
  assert.match(audited.text, /host@1:demo\|RUNS_ON\|node --test[^]*?status:\s+active/)
})
