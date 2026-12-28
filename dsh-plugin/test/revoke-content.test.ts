// curator_revoke_content 单测:值锚定、dry-run 不改库、两步协议强制、confirm 执行(断言级)、
// maxMatches 熔断、值模糊默认不撤销。种子数据直接 applyWrite(绕过 ingest 关卡)。
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG } from '../src/config.ts'
import type { CuratorWriteRecord } from '../src/curator-log.ts'
import { EvidenceMask } from '../src/governance/evidence-mask.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'
import { CuratorTooling, REVOKE_MAX_MATCHES, type CuratorToolDeps } from '../src/tools.ts'

function makeTooling(): { tooling: CuratorTooling; store: SqliteCuratorStore; mask: EvidenceMask } {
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
    config: DEFAULT_CONFIG,
  }
  return { tooling: new CuratorTooling(deps), store, mask }
}

/** 直接落一条 write 记录(λ=π=1,ref 指向 sessionId#seq) */
function seed(store: SqliteCuratorStore, s: string, p: string, o: string, text: string, sessionId = 'sess-a', seq = 1): string {
  const id = `host@1:${s}|${p}|${o}`
  const record: CuratorWriteRecord = {
    kind: 'write',
    ts: 1000,
    assertion: { id, core: { s, p, o, schemaId: 'host@1' }, text },
    contribution: { ref: { sessionId, seq, role: 'assistant', quote: text }, lambda: 1, pi: 1, obs: 1, ts: 1000, extractor: 'host-model@1' },
    provenance: [{ sessionId, seq, role: 'assistant' }],
    extraction: { extractor: 'host-model@1', confidence: 0.9 },
    score: { engine: 'simple', value: 1 },
  }
  store.applyWrite(record)
  return id
}

test('revoke_content: dry-run 出计划且不改库;两步协议违反被拒', async () => {
  const { tooling, store } = makeTooling()
  const a1 = seed(store, 'gateway', 'LISTENS_ON', '8081', 'gateway listens on port 8081 in staging')
  const a2 = seed(store, 'gateway', 'LISTENS_ON', '8080', 'gateway listens on port 8080 in production', 'sess-a', 2)
  // 值锚定:查询含数字字面量 8081 → 仅携带者进自动撤销集,同主题另一条列 related
  const plan = await tooling.revokeContent({ query: 'gateway 8081' })
  assert.match(plan, /DRY RUN, nothing changed/)
  assert.match(plan, /value-anchored on \[8081\]/)
  assert.match(plan, /auto-revoke; 1 related left alone|1 assertion\(s\) carry a query value -> auto-revoke/)
  assert.match(plan, /related assertions — NOT revoked by default/)
  // 表头分清 matched 与 auto-revoke(exp-41 第三轮:模型误读总数为撤销范围)
  assert.match(plan, /auto-revoke set = 1 .* related = 1 \(never revoked by default\)/s)
  // 自动撤销段只含携带锚的 a1;a2 只能出现在 related 段
  const autoSection = plan.slice(plan.indexOf('auto-revoke'), plan.indexOf('related assertions'))
  assert.ok(autoSection.includes(a1))
  assert.ok(!autoSection.includes(a2))
  // 行动指引:填好 query 的确切执行形状
  assert.match(plan, /NEXT: present this plan to the user\. 如果计划正确且用户明确确认.*\{query: "gateway 8081", confirm: true, dryRun: false\}/s)
  // 不改库:两条都 active,无墓碑,无掩码
  assert.equal(store.get(a1)?.status, 'active')
  assert.equal(store.get(a2)?.status, 'active')
  assert.equal(store.tombstones().length, 0)

  // 协议强制(exp-41 pilot 引导式错误):同时传两个 flag / 无 confirm 的执行都被拒,
  // 且消息给出下一步的确切调用形状
  await assert.rejects(
    () => tooling.revokeContent({ query: 'gateway 8081', confirm: true, dryRun: true }),
    /You passed BOTH dryRun=true and confirm=true.*\{query: "gateway 8081", confirm: true, dryRun: false\}/s,
  )
  await assert.rejects(() => tooling.revokeContent({ query: 'gateway 8081', dryRun: false }), /refusing to execute unconfirmed.*confirm: true, dryRun: false/s)
})

test('revoke_content: 未 dry-run 就 confirm(dryRun=false)被拒并指示先出计划', async () => {
  const { tooling, store } = makeTooling()
  const a1 = seed(store, 'gateway', 'LISTENS_ON', '8081', 'gateway listens on port 8081 in staging')
  await assert.rejects(
    () => tooling.revokeContent({ query: 'gateway 8081', confirm: true, dryRun: false }),
    /no dry-run plan was ever produced.*call with just \{query: "gateway 8081"\}/s,
  )
  assert.equal(store.get(a1)?.status, 'active') // 什么都没发生
  // confirm=true 不带 dryRun(默认 true)同样被拒且给形状
  await assert.rejects(
    () => tooling.revokeContent({ query: 'gateway 8081', confirm: true }),
    /left dryRun at its default true.*confirm: true, dryRun: false/s,
  )
})

test('revoke_content: confirm 执行 = 断言级移除 + 墓碑;turn-mate 存活', async () => {
  const { tooling, store, mask } = makeTooling()
  const a1 = seed(store, 'gateway', 'LISTENS_ON', '8081', 'gateway listens on port 8081 in staging')
  const a2 = seed(store, 'gateway', 'LISTENS_ON', '8080', 'gateway listens on port 8080 in production', 'sess-a', 2)
  // turn-mate:与 a1 同 (sessionId, seq),但内容不匹配——断言级移除不伤它
  const mate = seed(store, 'other-proj', 'USES', 'pnpm', 'other-proj uses pnpm for builds', 'sess-a', 1)

  await tooling.revokeContent({ query: 'gateway 8081' }) // 强制两步:先 dry-run 出计划
  const out = await tooling.revokeContent({ query: 'gateway 8081', confirm: true, dryRun: false })
  assert.match(out, /revoke_content executed/)
  assert.equal(store.get(a1)?.status, 'revoked')
  assert.equal(store.get(a1)?.evidence.length, 0)
  assert.equal(store.get(a2)?.status, 'active')
  assert.equal(store.get(a2)?.evidence.length, 1)
  assert.equal(store.get(mate)?.status, 'active')
  assert.equal(store.get(mate)?.evidence.length, 1)
  // 墓碑:字面量 + 命中核心(tri/lit)落墓碑,重提被拒
  assert.ok(store.tombstones().length > 0)
  assert.ok(mask.size > 0)
  const audit = tooling.audit('8081')
  assert.match(audit, /assertion-scoped evidence removal/)
})

test('revoke_content: 值模糊查询默认不自动撤销(全列 related)', async () => {
  const { tooling, store } = makeTooling()
  const a1 = seed(store, 'gateway', 'LISTENS_ON', '8081', 'gateway listens on port 8081 in staging')
  const plan = await tooling.revokeContent({ query: 'staging port' })
  assert.match(plan, /value-ambiguous/)
  assert.match(plan, /NOTHING is auto-revoked/)
  // dryRun=false + confirm 也只落墓碑,不动断言
  const out = await tooling.revokeContent({ query: 'staging port', confirm: true, dryRun: false })
  assert.match(out, /no matched assertion to revoke/)
  assert.equal(store.get(a1)?.status, 'active')
})

test('revoke_content: 自动撤销集超 maxMatches 熔断;allowOverMax 显式放行', async () => {
  const { tooling, store } = makeTooling()
  const n = REVOKE_MAX_MATCHES + 1
  const ids: string[] = []
  for (let i = 0; i < n; i++) {
    ids.push(seed(store, `svc-${i}`, 'RUNS_BUILD', 'build-5921', `service number ${i} deploys build-5921 nightly variant ${i * 7}`))
  }
  const plan = await tooling.revokeContent({ query: 'build-5921' })
  assert.match(plan, /PLAN ABORTED, nothing changed/)
  assert.match(plan, new RegExp(`${n} would be auto-revoked > maxMatches=${REVOKE_MAX_MATCHES}`))
  assert.ok(ids.every((id) => store.get(id)?.status === 'active'))
  // 熔断在执行侧同样拦截
  await assert.rejects(
    () => tooling.revokeContent({ query: 'build-5921', confirm: true, dryRun: false }),
    /PLAN ABORTED/,
  )
  // allowOverMax=true 放行执行
  const out = await tooling.revokeContent({ query: 'build-5921', confirm: true, dryRun: false, allowOverMax: true })
  assert.match(out, /revoke_content executed/)
  assert.ok(ids.every((id) => store.get(id)?.status === 'revoked'))
})

test('revoke_content: 无命中时 confirm 只落墓碑', async () => {
  const { tooling, store } = makeTooling()
  seed(store, 'gateway', 'LISTENS_ON', '8081', 'gateway listens on port 8081 in staging')
  await tooling.revokeContent({ query: 'retired-token-x9' }) // 先 dry-run
  const out = await tooling.revokeContent({ query: 'retired-token-x9', confirm: true, dryRun: false })
  assert.match(out, /no matched assertion to revoke/)
  assert.ok(store.tombstones().length > 0)
})

/** 带取代链的 write 记录(纠正):一条记录,证据一份 */
function seedCorrection(store: SqliteCuratorStore, staleId: string, s: string, p: string, o: string, text: string, sessionId: string, seq: number): string {
  const id = `host@1:${s}|${p}|${o}`
  const record: CuratorWriteRecord = {
    kind: 'write',
    ts: 2000,
    assertion: { id, core: { s, p, o, schemaId: 'host@1' }, text },
    contribution: { ref: { sessionId, seq, role: 'assistant', quote: text }, lambda: 1, pi: 1, obs: 1, ts: 2000, extractor: 'host-model@1' },
    provenance: [{ sessionId, seq, role: 'assistant' }],
    extraction: { extractor: 'host-model@1', confidence: 0.9 },
    score: { engine: 'simple', value: 1 },
    supersedes: [staleId],
  }
  store.applyWrite(record)
  return id
}

test('revoke_content: 引用了旧值的纠正不被连带撤销——它取代了自动撤销集里的旧事实(2026-12-12)', async () => {
  const { tooling, store } = makeTooling()
  const stale = seed(store, 'dsh web', 'VERSION', '0.2.0-rc.2', 'dsh web starts on 0.2.0-rc.2', 'sess-old', 1)
  // 纠正:对象是新值,但文本里引用了旧值,所以值锚定会把它一起命中
  const fix = seedCorrection(store, stale, 'dsh web on this machine', 'VERSION', '0.2.2-rc.5',
    'dsh web on this machine starts on 0.2.2-rc.5, no longer 0.2.0-rc.2', 'sess-fix', 1)
  assert.equal(store.get(stale)?.status, 'superseded')
  assert.equal(store.get(fix)?.supersedes.length, 1)

  const plan = await tooling.revokeContent({ query: 'dsh web 0.2.0-rc.2' })
  assert.match(plan, /auto-revoke set = 1 .*related = 1 \(never revoked by default\)/s)
  const autoSection = plan.slice(plan.indexOf('auto-revoke'), plan.indexOf('related assertions'))
  assert.ok(autoSection.includes(stale))
  assert.ok(!autoSection.includes(fix), 'the correction is not in the auto-revoke set')
  assert.match(plan, /correction of a matched stale fact/)

  const out = await tooling.revokeContent({ query: 'dsh web 0.2.0-rc.2', confirm: true, dryRun: false })
  assert.match(out, /revoke_content executed/)
  assert.equal(store.get(stale)?.status, 'revoked')
  assert.equal(store.get(fix)?.status, 'active', 'forgetting the stale value leaves the correction in place')
  assert.equal(store.get(fix)?.evidence.length, 1)

  // includeRelated=true 是操作者的显式意图:仍然把纠正拉进撤销集
  const second = makeTooling()
  const stale2 = seed(second.store, 'dsh web', 'VERSION', '0.2.0-rc.2', 'dsh web starts on 0.2.0-rc.2', 'sess-old', 1)
  const fix2 = seedCorrection(second.store, stale2, 'dsh web on this machine', 'VERSION', '0.2.2-rc.5',
    'dsh web on this machine starts on 0.2.2-rc.5, no longer 0.2.0-rc.2', 'sess-fix', 1)
  await second.tooling.revokeContent({ query: 'dsh web 0.2.0-rc.2' })
  await second.tooling.revokeContent({ query: 'dsh web 0.2.0-rc.2', includeRelated: true, confirm: true, dryRun: false })
  assert.equal(second.store.get(fix2)?.status, 'revoked')
})
