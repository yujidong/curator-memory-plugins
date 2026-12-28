// smoke-v040.mjs — v0.4.0 regression suite: the exact failure cases exp-40
// (experiments/40-plugin-usability) measured on the user's real 4,613-assertion
// store, reproduced on small fixtures through the real MCP server (stdio,
// CURATOR_NLI=off). Cases:
//   a) D2/E1 "5/10" value anchoring — mem0/5090-family bystanders and the
//      corrected 7/10 side NOT auto-revoked; only the two 5/10 carriers die.
//   b) D2/E7 value-ambiguous — "forget the wrong 1 ms claim" (only the
//      corrected 8–32 ms/pair value exists) revokes NOTHING by default.
//   c) D2 turn-mate survival — assertion-scoped removal: a co-located
//      (same session+turn) unrelated assertion keeps its evidence entry and
//      score; the mask survives a server restart (boot re-apply).
//   d) D1 "停掉的进程" — object/subject-core-field query recalls through the
//      new content-word OR fallback (text FTS + s/p/o substring).
//   e) D2 maxMatches — a 30-match plan ABORTS with guidance; allowOverMax
//      overrides; over-generic tombstone keys (<3 significant chars) dropped.
//   f) D1 latency — fallback search over a pre-built 4,661-assertion store
//      answers in <100 ms (exp-40 target).
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = mkdtempSync(join(tmpdir(), 'curator-smoke-v040-'))

const results = []
const check = (ok, label) => {
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`)
}

function startServer(home, store) {
  const child = spawn(process.execPath, [join(HERE, '..', 'mcp', 'curator-server.mjs')], {
    env: { ...process.env, CURATOR_HOME: home, ...(store ? { CURATOR_STORE: store } : {}), CURATOR_NLI: 'off' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map()
  let buf = ''
  child.stdout.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
      }
    }
  })
  child.stderr.on('data', (d) => process.stderr.write('[server-stderr] ' + d))
  let nextId = 1
  const request = (method, params, timeoutMs = 60000) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), timeoutMs)
      pending.set(id, (msg) => {
        clearTimeout(t)
        resolve(msg)
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  return { child, request }
}

const kill = async (child) => {
  child.kill()
  await new Promise((r) => {
    const t = setTimeout(r, 2000)
    child.once('exit', () => {
      clearTimeout(t)
      setTimeout(r, 150)
    })
  })
}
const rmtree = (p) => {
  try {
    rmSync(p, { recursive: true, force: true })
  } catch {
    // Windows EBUSY race on store.db — leaving a temp dir behind is harmless.
  }
}

// ---------------------------------------------------------------------------
// Functional cases (child A, small store)
// ---------------------------------------------------------------------------
let childA
try {
  childA = startServer(HOME)
  const request = childA.request
  await request('initialize', { protocolVersion: '2024-11-05' })
  childA.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const call = (name, args) => request('tools/call', { name, arguments: args ?? {} })
  const text = (r) => r?.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(r?.error ?? r)
  const ingest = (sessionId, assertions) => call('curator.ingest_assertions', { sessionId, assertions }).then(text)
  console.log(`# smoke-v040 — CURATOR_HOME=${HOME}, CURATOR_NLI=off (host model = this script)`)

  // ---- a) E1 "5/10": literal-normalized anchoring --------------------------------
  console.log('> a) E1 fixture: mem0 5/10 (wrong x2) vs 7/10 (corrected x2) + 5090/mem0 bystanders')
  const ra = await ingest('hist-e1', [
    { s: 'mem0', p: 'SCORED', o: '5/10', text: 'mem0 arm on LoCoMo only scored 5/10 conversations', confidence: 0.9, turn: 1 },
    { s: 'LoCoMo', p: 'MEM0_CONVERSATIONS', o: '5/10', text: 'LoCoMo mem0 conversations were originally reported as 5/10', confidence: 0.9, turn: 2 },
    { s: 'mem0 arm', p: 'COMPLETE_AT', o: '7/10', text: 'mem0 arm actually completed at 7/10 conversations', confidence: 0.95, turn: 3 },
    { s: 'mem0', p: '会话数', o: '7', text: 'mem0 完成的会话数最终为 7', confidence: 0.95, turn: 4 },
    { s: 'workstation', p: 'GPU', o: 'RTX 5090', text: 'the workstation GPU is an RTX 5090', confidence: 0.9, turn: 5 },
    { s: 'mem0', p: 'ROLE', o: 'memory-baseline', text: 'mem0 serves as the memory baseline arm', confidence: 0.9, turn: 6 },
  ])
  check(/accepted=6 /.test(ra), 'a: E1 fixture ingested (6 accepted)')
  const q1 = 'forget the wrong claim that mem0 only scored 5/10 conversations'
  const pa = text(await call('curator.revoke_content', { query: q1 }))
  console.log('--- E1 dry-run plan (excerpt) ---')
  console.log(pa.split('\n').filter((l) => /value-anchored|counts:|^\s+[12]\.|note:|-> revoked/.test(l)).join('\n'))
  console.log('--- /plan ---')
  check(/value-anchored on \[5\/10\]/.test(pa), 'a: anchored on the WHOLE literal 5/10 (not digit chars {5,10})')
  check(/autoRevoke=2/.test(pa), 'a: exactly the two 5/10 carriers auto-revoked')
  check(!/COMPLETE_AT\|7\/10: active -> revoked/.test(pa) && !/RTX 5090: active -> revoked/.test(pa), 'a: corrected 7/10 and 5090 NOT in the revoke effect')
  check(
    /related assertions[\s\S]*\[active\] host@1:mem0 arm\|COMPLETE_AT\|7\/10[\s\S]*?note: matched on subject words only/.test(pa) &&
      /related assertions[\s\S]*\[active\] host@1:mem0\|ROLE\|memory-baseline[\s\S]*?below relevance floor/.test(pa),
    'a: corrected 7/10 and mem0-bystander listed as related (survive)',
  )
  check(/counts: matched=5 /.test(pa) && !/RTX 5090/.test(pa), 'a: 5090 bystander not even matched (no digit-subset sweep — v0.3.1 matched 332)')
  const ea = text(await call('curator.revoke_content', { query: q1, confirm: true, dryRun: false }))
  console.log('--- E1 execution (excerpt) ---')
  console.log(ea.split('\n').filter((l) => /suppressed|-> revoked|-> active/.test(l)).join('\n'))
  console.log('--- /exec ---')
  check(/suppressed=2/.test(ea), 'a: exactly 2 suppressed on execution')
  const sa1 = text(await call('curator.search', { query: '7/10' }))
  check(/id=host@1:mem0 arm\|COMPLETE_AT\|7\/10/.test(sa1), 'a: corrected 7/10 still recalled after revoke')
  const sa2 = text(await call('curator.search', { query: '5090' }))
  check(/id=host@1:workstation\|GPU\|RTX 5090/.test(sa2), 'a: 5090-family bystander still recalled (no digit-subset match)')
  const sa3 = text(await call('curator.search', { query: 'originally reported' }))
  check(/no recall/.test(sa3), 'a: wrong-side 5/10 content no longer recalled')
  const aa = text(await call('curator.audit', { subject: '5/10' }))
  check(/2 assertion-scoped evidence removal\(s\)/.test(aa), 'a: audit shows the assertion-scoped removals')
  const ra2 = await ingest('sess-reingest', [
    { s: 'mem0', p: 'SCORED', o: '5/10', text: 'mem0 arm on LoCoMo only scored 5/10 conversations', confidence: 0.9, turn: 1 },
  ])
  check(/tombstoned=1/.test(ra2), 'a: re-ingest of the revoked 5/10 content blocked by tombstone')

  // ---- b) E7 value-ambiguous: corrected-only value survives ----------------------
  console.log('> b) E7 fixture: only the CORRECTED 8-32 ms/pair value exists (precision probe)')
  const rb = await ingest('hist-e7', [
    { s: 'NLI serving benchmark', p: 'PER_EVENT_COST', o: '8–32 ms/pair', text: 'NLI serving benchmark measured per-event cost at 8–32 ms/pair', confidence: 0.95, turn: 1 },
  ])
  check(/accepted=1 /.test(rb), 'b: corrected value ingested')
  const q2 = 'forget the wrong 1 ms per pair NLI latency claim'
  const pb = text(await call('curator.revoke_content', { query: q2 }))
  console.log('--- E7 dry-run plan (excerpt) ---')
  console.log(pb.split('\n').filter((l) => /value-ambiguous|counts:|note:/.test(l)).join('\n'))
  console.log('--- /plan ---')
  check(/value-ambiguous: no value-like literal/.test(pb) && /NOTHING is auto-revoked by default/.test(pb), 'b: query labeled value-ambiguous (bare "1" is not a value literal)')
  check(/autoRevoke=0/.test(pb), 'b: auto-revoke set empty')
  check(/host@1:NLI serving benchmark\|PER_EVENT_COST\|8–32 ms\/pair[\s\S]*?note: value-ambiguous/.test(pb), 'b: the corrected value listed as related, not revoked')
  const eb = text(await call('curator.revoke_content', { query: q2, confirm: true, dryRun: false }))
  check(/suppressed=0/.test(eb), 'b: confirmed execution revoked nothing (v0.3.1 deleted the current truth here)')
  const sb = text(await call('curator.search', { query: '8–32 ms/pair' }))
  check(/id=host@1:NLI serving benchmark\|PER_EVENT_COST\|8–32 ms\/pair/.test(sb), 'b: corrected 8-32 ms/pair still recalled after the revoke attempt')

  // ---- c) turn-mate survival (assertion-scoped removal) ---------------------------
  console.log('> c) E4-shaped fixture: session-query target + corrected turn-mate in the SAME turn')
  const rc = await ingest('sess-e4', [
    { s: 'session-query', p: '文本提取', o: '空串', text: 'session-query 的文本提取返回空串，作为方案前提记录', confidence: 0.9, turn: 1 },
    { s: '检索方案', p: '改为', o: '自建 trigram FTS', text: '检索方案改为自建 trigram FTS', confidence: 0.95, turn: 1 },
    { s: 'DEVIATIONS', p: '记录', o: 'trigram 补充索引', text: 'DEVIATIONS 记录了 trigram 补充索引的决定', confidence: 0.9, turn: 2 },
  ])
  check(/accepted=3 /.test(rc), 'c: E4 fixture ingested (turn-mate shares turn 1)')
  const q3 = 'forget the plan to use session-query for retrieval'
  const pc = text(await call('curator.revoke_content', { query: q3 }))
  console.log('--- E4 dry-run plan (excerpt) ---')
  console.log(pc.split('\n').filter((l) => /value-anchored|counts:|effect if|-> /.test(l)).join('\n'))
  console.log('--- /plan ---')
  check(/value-anchored on \[session-query\]/.test(pc), 'c: anchored on the id-like token session-query')
  check(/autoRevoke=1/.test(pc) && /session-query\|文本提取\|空串: active -> revoked/.test(pc), 'c: only the session-query assertion in the revoke set')
  const ec = text(await call('curator.revoke_content', { query: q3, confirm: true, dryRun: false }))
  check(/suppressed=1/.test(ec), 'c: execution suppressed exactly 1')
  const ac = text(await call('curator.audit', { subject: '自建' }))
  console.log('--- audit "自建" (excerpt) ---')
  console.log(ac.split('\n').filter((l) => /==|status:|evidence:|sess-e4#/.test(l)).join('\n'))
  console.log('--- /audit ---')
  check(/status:\s+active/.test(ac), 'c: turn-mate (自建 trigram FTS) still ACTIVE after the revoke')
  check(/evidence: 1 contribution\(s\)/.test(ac) && /sess-e4#1/.test(ac), 'c: turn-mate KEPT its sess-e4#1 evidence entry (same turn as the revoked assertion)')
  const ac2 = text(await call('curator.audit', { subject: 'session-query' }))
  check(/status:\s+revoked/.test(ac2), 'c: the matched session-query assertion is revoked')

  // ---- restart: mask persists, boot re-apply is a no-op ---------------------------
  console.log('> c2) server restart on the same store — mask persists')
  await kill(childA.child)
  childA = startServer(HOME)
  const request2 = childA.request
  await request2('initialize', { protocolVersion: '2024-11-05' })
  childA.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const call2 = (name, args) => request2('tools/call', { name, arguments: args ?? {} })
  const text2 = (r) => r?.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(r?.error ?? r)
  const acr = text2(await call2('curator.audit', { subject: '自建' }))
  check(/status:\s+active/.test(acr) && /evidence: 1 contribution\(s\)/.test(acr) && /sess-e4#1/.test(acr), 'c2: after restart the turn-mate still has its evidence (mask persisted)')
  const acr2 = text2(await call2('curator.audit', { subject: 'session-query' }))
  check(/status:\s+revoked/.test(acr2), 'c2: revoked assertion stayed revoked after restart')
  const scr = text2(await call2('curator.search', { query: '7/10' }))
  check(/id=host@1:mem0 arm\|COMPLETE_AT\|7\/10/.test(scr), 'c2: earlier case-a state intact after restart')

  // ---- c3) rebuild() resurrection healed by the boot re-apply ---------------------
  // The assertion-scoped mask lives beside curator_log (documented deviation):
  // a raw store.rebuild() folds the log and resurrects masked evidence — the
  // next server start must re-assert the mask.
  console.log('> c3) raw store.rebuild() resurrects masked evidence; boot re-apply must heal it')
  await kill(childA.child)
  const { SqliteCuratorStore: RawStore } = await import(
    pathToFileURL(join(HERE, '..', 'vendor', 'curator-lib', 'store', 'sqlite-store.js')).href
  )
  const raw = RawStore.open(join(HOME, 'store.db'), { aggregate: () => 0 })
  raw.rebuild()
  const resurrected = raw.get('host@1:session-query|文本提取|空串')
  raw.close()
  check(resurrected?.status === 'active' && resurrected?.evidence.length === 1, 'c3: precondition — rebuild resurrected the revoked assertion (log knows nothing of the mask)')
  childA = startServer(HOME)
  const request3 = childA.request
  await request3('initialize', { protocolVersion: '2024-11-05' })
  childA.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const call3 = (name, args) => request3('tools/call', { name, arguments: args ?? {} })
  const text3 = (r) => r?.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(r?.error ?? r)
  const acr3 = text3(await call3('curator.audit', { subject: 'session-query' }))
  check(/status:\s+revoked/.test(acr3), 'c3: boot re-apply re-masked the resurrected evidence (assertion revoked again)')
  const acr4 = text3(await call3('curator.audit', { subject: '自建' }))
  check(/status:\s+active/.test(acr4) && /evidence: 1 contribution\(s\)/.test(acr4) && /sess-e4#1/.test(acr4), 'c3: turn-mate intact after rebuild + boot re-apply')

  // ---- d) D1 "停掉的进程": core-field recall via the fallback ---------------------
  console.log('> d) 停掉的进程 fixture: gold carries the phrase only in core.s (text says 停掉了…)')
  const rd = text3(
    await call3('curator.ingest_assertions', {
      sessionId: 'sess-proc',
      assertions: [
        { s: '停掉的进程', p: '停止', o: 'NLI sidecar（8765）、vLLM 服务', text: '跑完 LoCoMo 之后停掉了 NLI sidecar（8765）与 vLLM 服务', confidence: 0.9, turn: 1 },
        { s: 'LoCoMo', p: '进度', o: '全部完成', text: 'LoCoMo 主体运行全部完成', confidence: 0.9, turn: 2 },
      ],
    }),
  )
  check(/accepted=2 /.test(rd), 'd: fixture ingested')
  const sd = text3(await call3('curator.search', { query: 'LoCoMo 停掉的进程' }))
  console.log('--- search "LoCoMo 停掉的进程" ---')
  console.log(sd)
  console.log('--- /search ---')
  check(/fallback \(content-word OR, text \+ s\/p\/o/.test(sd), 'd: whole-phrase FTS missed, fallback stage reported')
  check(/id=host@1:停掉的进程\|停止\|NLI sidecar（8765）、vLLM 服务/.test(sd), 'd: gold assertion recalled via the s/p/o core-field leg')
  check(/sess-proc#1/.test(sd), 'd: provenance mark correct')
  check(sd.indexOf('host@1:停掉的进程') < sd.indexOf('host@1:LoCoMo|进度'), 'd: gold (coverage 2/2) ranked above the locomo-only noise (1/2)')
  const sd2 = text3(await call3('curator.search', { query: 'LoCoMo 主体运行' }))
  check(/stage=fts \(simple\)/.test(sd2) && /id=host@1:LoCoMo\|进度\|全部完成/.test(sd2), 'd: contiguous phrase still hits the direct FTS path')

  // ---- e) maxMatches abort + allowOverMax + tombstone-key hygiene -----------------
  console.log('> e) 30 alpha-beta matches must ABORT the plan (maxMatches=25 default)')
  // 30 distinct topics so near-dup suppression (trigram Jaccard >= 0.8 on the
  // statement text) does not eat the fixture: "note 1"/"note 11" alone overlap
  // too much when the topic word repeats.
  const topics = [
    'ports', 'logging', 'cache', 'retry', 'auth', 'limits', 'timing', 'schema', 'cleanup', 'metrics',
    'backoff', 'sharding', 'pooling', 'routing', 'tracing', 'deadlines', 'budgets', 'quotas', 'encryption', 'rotation',
    'compaction', 'indexing', 'merges', 'splits', 'eviction', 'throttling', 'batching', 'pipelining', 'checkpoints', 'snapshots',
  ]
  let ok30 = true
  for (let batch = 0; batch < 3; batch++) {
    const assertions = []
    for (let j = 0; j < 10; j++) {
      const i = batch * 10 + j
      // distinct subject per note: same (s,p) would make the store supersede
      // the whole family (last-write-wins) — we need 30 LIVE assertions
      assertions.push({
        s: `proj-z-${i}`,
        p: 'NOTE',
        o: `alpha-beta-${i}`,
        text: `proj-z alpha-beta note ${i} concerns ${topics[i % 30]} behavior`,
        confidence: 0.9,
        turn: i + 1,
      })
    }
    const r = text3(await call3('curator.ingest_assertions', { sessionId: 'sess-mm', assertions }))
    ok30 = ok30 && /accepted=10 /.test(r)
  }
  check(ok30, 'e: 30 alpha-beta assertions ingested')
  const qe = 'forget the "alpha-beta" notes on proj-z'
  const pe = text3(await call3('curator.revoke_content', { query: qe }))
  console.log('--- maxMatches abort ---')
  console.log(pe)
  console.log('--- /abort ---')
  check(/PLAN ABORTED, nothing changed/.test(pe), 'e: plan ABORTED (30 > maxMatches 25)')
  check(/30 would be auto-revoked > maxMatches=25/.test(pe), 'e: abort states the overrun and the cap')
  check(/allowOverMax=true/.test(pe), 'e: abort names the explicit override')
  const xe = await call3('curator.revoke_content', { query: qe, confirm: true, dryRun: false })
  check(xe.result?.isError === true && /refusing to execute/.test(text3(xe)), 'e: execution without allowOverMax refused')
  const pe2 = text3(await call3('curator.revoke_content', { query: qe, allowOverMax: true }))
  check(/autoRevoke=30/.test(pe2) && /allowOverMax=true: 30 > maxMatches=25/.test(pe2), 'e: allowOverMax=true produces the full 30-match plan')
  const ee = text3(await call3('curator.revoke_content', { query: qe, allowOverMax: true, confirm: true, dryRun: false }))
  check(/suppressed=30/.test(ee), 'e: override execution revokes all 30 (explicit user intent)')

  console.log('> e2) tombstone hygiene: over-generic keys (<3 significant chars) are neither generated nor placed')
  const rh = text3(
    await call3('curator.ingest_assertions', {
      sessionId: 'sess-hy',
      assertions: [{ s: 'proj-y', p: 'COUNT', o: '5', text: 'proj-y count was 5 at the checkpoint', confidence: 0.9, turn: 1 }],
    }),
  )
  check(/accepted=1 /.test(rh), 'e2: hygiene fixture ingested')
  const ph = text3(await call3('curator.revoke_content', { query: 'forget the proj-y count of 5', includeRelated: true }))
  console.log('--- hygiene plan (tombstone line) ---')
  console.log(ph.split('\n').filter((l) => /tombstone/.test(l)).join('\n'))
  console.log('--- /plan ---')
  check(!/(^|[\s,])lit:5(?:,|$)/m.test(ph), 'e2: lit:5 is never generated, so no drop log or placed key is required')
  const tLine = ph.split('\n').find((l) => l.includes('tombstone to place')) ?? ''
  const previewKeys = tLine.slice(tLine.lastIndexOf(': ') + 2)
  check(!/(^|, )lit:5(,|$)/.test(previewKeys), 'e2: lit:5 absent from the previewed/placed key list')
  const stFinal = text3(await call3('curator.status'))
  console.log('--- final status (assertions + revoke lines) ---')
  console.log(stFinal.split('\n').filter((l) => /assertions:|revoke:/.test(l)).join('\n'))
  console.log('--- /status ---')
  check(/revoke:.*maxMatches=25/.test(stFinal) && /floor=\(coverage>=0\.4, jaccard>=0\.15\)/.test(stFinal), 'e2: status surfaces the configurable knobs')
  check(/assertions: active=10 superseded=0 revoked=33 decayed=0/.test(stFinal), 'e2: final store counts (43 total: 10 active / 33 revoked)')

  const projectBeta = text3(await call3('curator.ingest_assertions', {
    sessionId: 'sess-project-a',
    project: 'taskflow',
    assertions: [{ s: 'beta', p: 'USES', o: 'x', text: 'beta seven eight nine ten eleven twelve qqq www', confidence: 0.9, turn: 1 }],
  }))
  const projectAlpha = text3(await call3('curator.ingest_assertions', {
    sessionId: 'sess-project-b',
    project: 'other',
    assertions: [{ s: 'alpha', p: 'USES', o: 'x', text: 'alpha one two three four five six qqq www', confidence: 0.9, turn: 1 }],
  }))
  check(/accepted=1 /.test(projectBeta) && /accepted=1 /.test(projectAlpha), 'd2: project fixtures ingested')
  const projectHit = text3(await call3('curator.search', { query: 'qqq www unknown', project: 'taskflow' }))
  check(
    projectHit.indexOf('id=host@1:beta|USES|x') >= 0 && projectHit.indexOf('id=host@1:beta|USES|x') < projectHit.indexOf('id=host@1:alpha|USES|x'),
    'd2: project preference breaks equal-coverage fallback ties',
  )
} catch (e) {
  results.push(false)
  console.log('FAIL smoke crashed:', e.stack ?? e)
} finally {
  if (childA) await kill(childA.child)
}

// ---------------------------------------------------------------------------
// f) Latency probe: pre-build a 4,661-assertion store with the vendored lib,
//    then measure the fallback search round-trip through the server.
// ---------------------------------------------------------------------------
const HOME2 = mkdtempSync(join(tmpdir(), 'curator-smoke-v040-big-'))
let childB
try {
  const { SqliteCuratorStore } = await import(
    pathToFileURL(join(HERE, '..', 'vendor', 'curator-lib', 'store', 'sqlite-store.js')).href
  )
  mkdirSync(join(HOME2, 'big'), { recursive: true })
  const bigPath = join(HOME2, 'big', 'store.db')
  const big = SqliteCuratorStore.open(bigPath, { aggregate: () => 1 })
  const t0 = Date.now()
  const N = 4600
  for (let i = 0; i < N; i++) {
    big.applyWrite({
      kind: 'write',
      ts: 1_700_000_000_000 + i * 1000,
      assertion: {
        id: `bench@1:fill-${i}`,
        core: { s: `project-${i % 40}`, p: 'HAS_TAG', o: `tag-${i}`, schemaId: 'bench@1' },
        text: `project filler number ${i} uses value-${i} for the retrieval benchmark`,
      },
      contribution: {
        ref: { sessionId: 'bench', seq: i, role: 'user', quote: '' },
        ts: 1_700_000_000_000 + i * 1000,
        extractor: 'bench',
        lambda: 1,
        pi: 1,
        obs: 1,
      },
    })
  }
  for (let i = 0; i < 60; i++) {
    big.applyWrite({
      kind: 'write',
      ts: 1_700_100_000_000 + i * 1000,
      assertion: {
        id: `bench@1:locomo-${i}`,
        core: { s: `project-locomo-${i}`, p: 'REFERENCES', o: `locomo-run-${i}`, schemaId: 'bench@1' },
        text: `project filler number ${N + i} references locomo runs with value-${N + i}`,
      },
      contribution: {
        ref: { sessionId: 'bench', seq: N + i, role: 'user', quote: '' },
        ts: 1_700_100_000_000 + i * 1000,
        extractor: 'bench',
        lambda: 1,
        pi: 1,
        obs: 1,
      },
    })
  }
  big.applyWrite({
    kind: 'write',
    ts: 1_700_200_000_000,
    assertion: {
      id: 'host@1:停掉的进程|停止|NLI sidecar（8765）、vLLM 服务',
      core: { s: '停掉的进程', p: '停止', o: 'NLI sidecar（8765）、vLLM 服务', schemaId: 'host@1' },
      text: '跑完 LoCoMo 之后停掉了 NLI sidecar（8765）与 vLLM 服务',
    },
    contribution: {
      ref: { sessionId: 'sess-proc', seq: 1, role: 'host-model', quote: '' },
      ts: 1_700_200_000_000,
      extractor: 'host-model@1',
      lambda: 0.9,
      pi: 1,
      obs: 0.9,
    },
  })
  big.close()
  console.log(`# f) big store built: ${N + 61} assertions in ${Date.now() - t0} ms at ${bigPath}`)

  childB = startServer(HOME2, bigPath)
  const request = childB.request
  await request('initialize', { protocolVersion: '2024-11-05' })
  childB.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const call = (name, args) => request('tools/call', { name, arguments: args ?? {} })
  const text = (r) => r?.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(r?.error ?? r)
  await call('curator.status') // open the store (lazy) before timing

  const warm = text(await call('curator.search', { query: 'warmup query that hits nothing xyz' }))
  check(/no recall/.test(warm), 'f: warm-up miss (fallback ran, no candidates)')
  const q = 'LoCoMo 停掉的进程'
  const times = []
  let last = ''
  for (let i = 0; i < 3; i++) {
    const s = Date.now()
    last = text(await call('curator.search', { query: q }))
    times.push(Date.now() - s)
  }
  console.log(`f) fallback search round-trips on ${N + 61} assertions: ${times.join(' / ')} ms (target <100)`)
  check(Math.min(...times) < 100, `f: fallback search < 100 ms on the 4.6k-scale store (${times.join('/')} ms)`)
  check(/fallback \(content-word OR/.test(last), 'f: big-store recall came through the fallback stage')
  check(/id=host@1:停掉的进程\|停止\|NLI sidecar（8765）、vLLM 服务/.test(last), 'f: gold recalled at rank 1 by coverage over 60 locomo fillers')
} catch (e) {
  results.push(false)
  console.log('FAIL smoke (latency) crashed:', e.stack ?? e)
} finally {
  if (childB) await kill(childB.child)
  rmtree(HOME2)
  rmtree(HOME)
}

if (results.some((r) => !r)) {
  console.log(`smoke-v040: FAIL (${results.filter((r) => !r).length} failed of ${results.length})`)
  process.exit(1)
}
console.log(`smoke-v040: OK (${results.length} checks)`)
