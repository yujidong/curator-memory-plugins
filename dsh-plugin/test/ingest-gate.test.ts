// ingest 服务端关卡单测(移植 zcode smoke-ingest 关键用例):
// 字段/长度校验、batch 上限、墓碑优先于近重、trigram 近重拒绝、confidence → λ。
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG, unavailableExternalPrivatePolicy, type ExternalPrivatePolicyOptions } from '../src/config.ts'
import { withSyntheticPrivatePolicy } from './fixtures/synthetic-private-policy.ts'
import { EvidenceMask } from '../src/governance/evidence-mask.ts'
import { assertionTombstoneKeys } from '../src/governance/tombstone.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'
import { CuratorTooling, registerCuratorTools, type CuratorToolDeps, type ToolExecLike } from '../src/tools.ts'

function makeTooling(policy?: ExternalPrivatePolicyOptions): { tooling: CuratorTooling; store: SqliteCuratorStore } {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 14 * 24 * 3600 * 1000 })
  const mask = new EvidenceMask()
  const aggregate = mask.wrapAggregate((e) => scorer.aggregate(e))
  const store = SqliteCuratorStore.memory({ aggregate })
  mask.bind(store)
  const deps: CuratorToolDeps = {
    store,
    mask,
    runtime: { engineName: () => 'simple', degraded: () => false, nliMode: () => 'off', nliState: () => 'off', nliUrl: () => '-' },
    nliBackend: () => null,
    aggregate,
    config: { ...DEFAULT_CONFIG, sanitizer: policy ?? withSyntheticPrivatePolicy(DEFAULT_CONFIG).sanitizer },
  }
  return { tooling: new CuratorTooling(deps), store }
}

const entry = (over: Record<string, unknown> = {}) => ({
  s: 'acme-api',
  p: 'RUNS_ON',
  o: 'Node 22',
  text: 'acme-api runs on Node 22',
  ...over,
})

test('ingest: 合法条目入库,confidence 映射为证据 λ,schemaId/extractor 固定', async () => {
  const { tooling, store } = makeTooling()
  const out = await tooling.ingest({ assertions: [entry({ confidence: 0.5 })] })
  assert.match(out, /accepted=1 rejected=0/)
  const a = store.get('host@1:acme-api|RUNS_ON|Node 22')
  assert.ok(a !== null)
  assert.equal(a.status, 'active')
  assert.equal(a.evidence[0]?.lambda, 0.5)
  assert.equal(a.evidence[0]?.extractor, 'host-model@1')
})

test('ingest: 缺字段/超长度/非法 confidence 逐条拒绝并带下标', async () => {
  const { tooling } = makeTooling()
  const out = await tooling.ingest({
    assertions: [
      entry({ s: '' }),                                    // 0: 缺字段
      entry({ s: 'x'.repeat(81) }),                        // 1: s 超 80
      entry({ text: 'y'.repeat(501) }),                    // 2: text 超 500
      entry({ confidence: 1.5 }),                          // 3: confidence 越界
      entry({ s: 'ok-s', p: 'OK_P', o: 'ok-o', text: 'ok text entry' }), // 4: 合法
    ],
  })
  assert.match(out, /accepted=1 rejected=4/)
  assert.match(out, /reject  \[0\] missing field: s/)
  assert.match(out, /reject  \[1\] s too long/)
  assert.match(out, /reject  \[2\] text too long/)
  assert.match(out, /reject  \[3\] confidence must be/)
  assert.match(out, /ok      \[4\]/)
})

test('ingest: batch 超上限整体拒绝(9 > 8)', async () => {
  const { tooling } = makeTooling()
  await assert.rejects(
    () => tooling.ingest({ assertions: Array.from({ length: 9 }, (_, i) => entry({ o: `v${i}`, text: `distinct text ${i} ${'xyz'.repeat(i + 1)}` })) }),
    /batch too large: 9 > 8/,
  )
})

test('ingest: 空 batch / 非数组拒绝', async () => {
  const { tooling } = makeTooling()
  await assert.rejects(() => tooling.ingest({ assertions: [] }), /non-empty array/)
  await assert.rejects(() => tooling.ingest({ assertions: 'nope' }), /non-empty array/)
})

test('ingest: 墓碑优先于近重——命中墓碑的重复内容报 tombstoned 而非 duplicate', async () => {
  const { tooling, store } = makeTooling()
  const tombstoned = entry({ s: 'legacy-auth', p: 'USES', o: 'token-abc-123', text: 'legacy-auth uses token-abc-123 for signing' })
  // 先落墓碑(直接按该条目 content key 写入,等价删除策略已生效的状态)
  for (const k of assertionTombstoneKeys(tombstoned as never, tombstoned.text)) store.addTombstone(k, 'test')
  // 同文本连发两条:两条都应报 tombstoned(策略原因优先),dups=0
  const out = await tooling.ingest({ assertions: [tombstoned, { ...tombstoned }] })
  assert.match(out, /accepted=0 rejected=2 dups=0 tombstoned=2/)
  assert.match(out, /reject  \[0\] tombstoned: content matches key/)
  assert.match(out, /reject  \[1\] tombstoned: content matches key/)
  assert.equal(store.get('host@1:legacy-auth|USES|token-abc-123'), null)
})

test('ingest: 近重抑制——批内与跨批(最近 32 条)重复都被拒', async () => {
  const { tooling } = makeTooling()
  const first = entry()
  const nearDup = entry({ text: 'acme-api runs on Node 22.' }) // 一个标点的差异,trigram overlap ≥ 0.8
  const out1 = await tooling.ingest({ assertions: [first, { ...first, o: 'Node 24', text: 'acme-api runs on Node 22' }] })
  // 第二条 text 与第一条几乎相同 → 批内近重拒绝
  assert.match(out1, /accepted=1 rejected=1 dups=1/)
  assert.match(out1, /reject  \[1\] duplicate of #0/)
  // 跨批:近重文本再战(不同 o → 不同条目,仍被 recent 环拦截)
  const out2 = await tooling.ingest({ assertions: [nearDup] })
  assert.match(out2, /accepted=0 rejected=1 dups=1/)
})

test('ingest: CONTENT_DENYLIST 拦截 harness 样板文本', async () => {
  const { tooling } = makeTooling()
  const out = await tooling.ingest({ assertions: [entry({ text: '[curator memory] 回注入的块不得回流' })] })
  assert.match(out, /rejected=1/)
  assert.match(out, /boilerplate-denylist/)
})

test('ingest: provenance 取真实会话(exec.agent);模型自报 sessionId 仅兜底(exp-41 修复)', async () => {
  const { tooling, store } = makeTooling()
  const exec = {
    agent: {
      id: 'real-session-42',
      session: {
        events: [
          { type: 'user/message', seq: 3 },
          { type: 'assistant/message', seq: 4 },
          { type: 'user/message', seq: 7 },
        ],
      },
    },
  }
  // 模型自报一个 cwd 派生串也应被真实会话覆盖
  const out = await tooling.ingest({ assertions: [entry()], sessionId: 'curator-experiments-41-real-agent-s5' }, exec)
  const a = store.get('host@1:acme-api|RUNS_ON|Node 22')
  assert.equal(a?.evidence[0]?.ref.sessionId, 'real-session-42')
  assert.equal(a?.evidence[0]?.ref.seq, 7) // 当前 turn = 最近一条 user/message 的 seq
  assert.match(out, /ref=real-session-42#7/)

  // 宿主无 agent 上下文:回退模型显式 sessionId + per-session 自增 seq
  const out2 = await tooling.ingest({
    assertions: [entry({ s: 'acme-web', p: 'USES', o: 'vite', text: 'acme-web uses vite for bundling' })],
    sessionId: 'model-declared-sess',
  })
  const b = store.get('host@1:acme-web|USES|vite')
  assert.equal(b?.evidence[0]?.ref.sessionId, 'model-declared-sess')
  assert.match(out2, /ref=model-declared-sess#1/)
})

test('ingest: 外部私有策略不可用(缺省全拒)时——入库全丢,原因直说,status 可见(2026-12-03 dsh 侧静默失效)', async () => {
  const { tooling, store } = makeTooling(unavailableExternalPrivatePolicy())
  const out = await tooling.ingest({ assertions: [entry()] })
  assert.match(out, /accepted=0 rejected=1/)
  assert.match(out, /reject  \[0\] dropped by sanitizer: PRIVATE POLICY UNAVAILABLE/)
  assert.match(out, /CURATOR_PRIVATE_POLICY_PATH/)
  assert.equal(store.get('host@1:acme-api|RUNS_ON|Node 22'), null)
  assert.match(tooling.status(), /sanitizer:\s+PRIVATE POLICY UNAVAILABLE/)
})

test('ingest: 策略已加载时命中规则的条目只报类别——不把命中的规则回显进会话', async () => {
  const { tooling } = makeTooling()
  const out = await tooling.ingest({ assertions: [entry({ text: 'synthetic restricted content must stay private' })] })
  assert.match(out, /accepted=0 rejected=1/)
  assert.match(out, /reject  \[0\] dropped by sanitizer \(path or content denylist\) or tombstone/)
  const rejectLine = out.split('\n').find((l) => /reject/.test(l)) ?? ''
  assert.equal(rejectLine.includes('synthetic'), false)
  assert.equal(rejectLine.includes('Synthetic-Private-Course'), false)
  const status = tooling.status()
  assert.match(status, /sanitizer:\s+policy loaded \(path rules=\d+, content rules=\d+\)/)
  assert.equal(status.includes('Synthetic-Private-Course'), false)
  assert.equal(/synthetic\\s/.test(status), false)
})

test('ingest: 显式纠正链——主语写法不同的旧值被取代(按 id 前缀 / 按旧值字面量),撤销纠正后旧值恢复(2026-12-12)', async () => {
  const { tooling, store } = makeTooling()
  const oldExec: ToolExecLike = { agent: { id: 'sess-old', session: { events: [{ type: 'user/message', seq: 7 }] } } }
  // 两条旧事实:同一件事、主语不同——同 (s,p) 邻域永远碰不上,自动压制不触发(日用库的实际形态)
  await tooling.ingest({ assertions: [
    { s: 'daily dsh web', p: 'USES_VERSION', o: 'dsh 0.2.0-rc.2', text: 'the daily dsh web instance was verified to boot on 0.2.0-rc.2' },
    { s: '本机启动 dsh web 的验证命令', p: 'VERSION', o: '0.2.1-rc.5', text: '本机启动 dsh web 的验证可用版本是 0.2.1-rc.5' },
  ] }, oldExec)
  const before = store.list().filter((a) => a.status === 'active')
  assert.equal(before.length, 2)
  // 不带 supersedes 的"纠正"只是又多一条并存事实——这是修复前的行为
  const naive = await tooling.ingest({ assertions: [
    { s: 'dsh web on this machine', p: 'VERSION', o: '0.2.2-rc.5', text: 'dsh web on this machine now starts from the auto-update runtime at 0.2.2-rc.5' },
  ] })
  assert.match(naive, /accepted=1/)
  assert.equal(store.list().filter((a) => a.status === 'active').length, 3)
  store.revoke({ sessionId: naive.match(/session=([^)\s]+)/)?.[1] ?? 'none' }) // 撤掉这条没接上的,重来
  assert.equal(store.list().filter((a) => a.status === 'active').length, 2)
  const fixExec: ToolExecLike = { agent: { id: 'sess-fix-1', session: { events: [{ type: 'user/message', seq: 3 }] } } }
  const out = await tooling.ingest({ assertions: [
    { s: 'dsh web on this machine', p: 'VERSION', o: '0.2.2-rc.5', text: 'dsh web on this machine now starts from the auto-update runtime at 0.2.2-rc.5',
      supersedes: [before[0].id.slice(0, 12), '0.2.1-rc.5'] },
  ] }, fixExec)
  assert.match(out, /accepted=1/)
  assert.match(out, /supersedes=2/)
  for (const a of before) assert.equal(store.get(a.id)?.status, 'superseded') // 证据还在,只是被取代
  for (const a of before) assert.ok((store.get(a.id)?.evidence.length ?? 0) >= 1)
  const corrected = store.list().find((a) => a.core.o === '0.2.2-rc.5')
  assert.ok(corrected !== undefined)
  assert.equal(corrected.supersedes.length, 2)
  // 撤销纠正会话:纠正消失,两条旧值恢复 active(溯源没丢——H3 的语义对显式链同样成立)
  store.revoke({ sessionId: 'sess-fix-1' })
  assert.equal(store.get(corrected.id)?.status, 'revoked')
  for (const a of before) assert.equal(store.get(a.id)?.status, 'active')
})

test('ingest: 显式纠正链——解析不到 / 非数组 / 多值谓词 / 过短 / 版本前缀,逐条拒绝并说明原因', async () => {
  const { tooling, store } = makeTooling()
  await tooling.ingest({ assertions: [entry({ p: 'USES_VERSION', o: 'dsh 0.2.0-rc.2', text: 'the pinned dsh build is 0.2.0-rc.2' })] })
  const out = await tooling.ingest({ assertions: [
    entry({ o: 'Node 24', text: 'acme-api was migrated to node 24 in the platform upgrade', supersedes: ['no-such-value'] }),
    entry({ o: 'Node 26', text: 'acme-api moved again to node twenty six after the platform rework', supersedes: 'Node 22' }),
    { s: 'acme-api', p: 'HAS_CONVENTION', o: 'pnpm', text: 'acme-api uses the pnpm package manager for every install', supersedes: ['Node 22'] },
    entry({ o: 'Node 20', text: 'acme-api rolled back to node twenty after the regression report', supersedes: ['22'] }),
    entry({ o: 'Node 18', text: 'acme-api dropped to node eighteen once the legacy job was retired', supersedes: ['0.2.0'] }),
  ] })
  assert.match(out, /accepted=0 rejected=5/)
  assert.match(out, /reject  \[0\] supersedes: "no-such-value" matches no active assertion/)
  assert.match(out, /reject  \[1\] supersedes must be a non-empty array/)
  assert.match(out, /reject  \[2\] supersedes needs a single-valued predicate/)
  assert.match(out, /reject  \[3\] supersedes: every entry must be a string of at least 3 characters/)
  assert.match(out, /reject  \[4\] supersedes: "0.2.0" matches no active assertion/) // 版本前缀不算命中 0.2.0-rc.2
  assert.equal(store.list().filter((a) => a.status === 'active').length, 1)
})

test('ingest: 经注册工具定义调用时 exec 透传(装配缝回归,exp-41 第三轮根因)', async () => {
  // v0.3.1 的 bug:registerCuratorTools 的 lambda 写成 (args) => tooling.ingest(args),
  // exec 在注册缝被丢——直接调 tooling.ingest(args, exec) 的测试测不到。本测试走注册后的
  // 工具定义 execute,锁住 textTool → run(args, exec) 的透传。
  const { tooling, store } = makeTooling()
  const tools: Array<{ name: string; execute(a: unknown, e: unknown): Promise<unknown> }> = []
  registerCuratorTools({ tools: { register: (t) => tools.push(t as never) } }, tooling)
  const ingestTool = tools.find((t) => t.name === 'curator_ingest')
  assert.ok(ingestTool !== undefined)
  const exec: ToolExecLike = {
    agent: { id: 'sess-real-99', session: { events: [{ type: 'user/message', seq: 12 }] } },
  }
  const res = (await ingestTool.execute({ assertions: [entry()] }, exec)) as { text: string }
  assert.match(res.text, /ref=sess-real-99#12/)
  const a = store.get('host@1:acme-api|RUNS_ON|Node 22')
  assert.equal(a?.evidence[0]?.ref.sessionId, 'sess-real-99')
  assert.equal(a?.evidence[0]?.ref.seq, 12)
})
