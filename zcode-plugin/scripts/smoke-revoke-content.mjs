// smoke-revoke-content.mjs — v0.3 content-based revocation chain:
// KNOWN-BROKEN e4/e5 (2026-10-25 triage): the e-section ingests fixtures via a
// nonexistent tool name 'curator.ingest' (renamed curator.ingest_assertions in v0.4) —
// the call errors silently to the script, fixtures never land, execution matches 0.
// a-c sections still pass. Fix pending: re-base the e-section on a session-scoped ingest path.
// curator.revoke_content dryRun plan (matching + provenance expansion +
// effect prediction, zero mutation) -> rejection semantics -> confirmed
// execution (revoke per session/turn + tombstone) -> post-state checks
// (search no longer recalls, re-ingest blocked, superseded loser's surviving
// evidence re-aggregated). Temp CURATOR_HOME, NLI=off; the "host model" is
// this script.
//
// Fixture (4 assertions across 2 fake sessions):
//   sess-one#1  A1 acme-api|DEV_PORT|8081      (evidence 2: sess-one#1 + sess-two#1)
//   sess-one#2  A2 acme-api|LOGS_TO|stderr     (untouched by the revocation)
//   sess-one#1/#3, B1 acme-api|CACHE_BACKEND|memcached  (SUPERSEDED by B2; evidence
//              split across a revoked turn #1 and a surviving turn #3)
//   sess-two#2/#3, B2 acme-api|CACHE_BACKEND|redis     (active suppressor of B1)
// "forget the 8081 thing" must: match only A1 -> targets sess-one#1 +
// sess-two#1 (both sessions) -> A1 revoked (suppressed), B1 re-aggregated
// (keeps sess-one#3), nothing restored; tombstone blocks A1's re-ingest.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = mkdtempSync(join(tmpdir(), 'curator-smoke-revoke-'))

const child = spawn(process.execPath, [join(HERE, '..', 'mcp', 'curator-server.mjs')], {
  env: { ...process.env, CURATOR_HOME: HOME, CURATOR_NLI: 'off' },
  stdio: ['pipe', 'pipe', 'pipe'],
})

let buf = ''
const pending = new Map()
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
const request = (method, params, timeoutMs = 30000) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), timeoutMs)
    pending.set(id, (msg) => {
      clearTimeout(t)
      resolve(msg)
    })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
const call = (name, args) => request('tools/call', { name, arguments: args ?? {} })
const text = (r) => r?.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(r?.error ?? r)

const results = []
const check = (ok, label) => {
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`)
}

try {
  await request('initialize', { protocolVersion: '2024-11-05' })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  console.log(`# smoke-revoke-content — CURATOR_HOME=${HOME}, CURATOR_NLI=off (host model = this script)`)

  // ---- a) fixture: 4 assertions across 2 fake sessions ----------------------
  console.log('> a) ingest fixture (A1/A2/B1 in sess-one, A1-again/B2 in sess-two, B2-again to win supersession)')
  const r1 = text(
    await call('curator.ingest_assertions', {
      sessionId: 'sess-one',
      assertions: [
        { s: 'acme-api', p: 'DEV_PORT', o: '8081', text: 'acme-api dev server listens on port 8081', confidence: 0.9, turn: 1 },
        { s: 'acme-api', p: 'CACHE_BACKEND', o: 'memcached', text: 'acme-api caches sessions in memcached', confidence: 0.9, turn: 1 },
      ],
    }),
  )
  const r2 = text(
    await call('curator.ingest_assertions', {
      sessionId: 'sess-one',
      assertions: [
        { s: 'acme-api', p: 'LOGS_TO', o: 'stderr', text: 'acme-api writes dev logs to stderr', confidence: 0.9, turn: 2 },
        { s: 'acme-api', p: 'CACHE_BACKEND', o: 'memcached', text: 'memcached remains the session cache at acme-api', confidence: 0.9, turn: 3 },
      ],
    }),
  )
  const r3 = text(
    await call('curator.ingest_assertions', {
      sessionId: 'sess-two',
      assertions: [
        { s: 'acme-api', p: 'DEV_PORT', o: '8081', text: 'confirmed: the dev server port for acme-api is 8081', confidence: 0.8, turn: 1 },
        { s: 'acme-api', p: 'CACHE_BACKEND', o: 'redis', text: 'acme-api cache backend switched to redis', confidence: 0.95, turn: 2 },
      ],
    }),
  )
  const r4 = text(
    await call('curator.ingest_assertions', {
      sessionId: 'sess-two',
      assertions: [{ s: 'acme-api', p: 'CACHE_BACKEND', o: 'redis', text: 'redis took over the acme-api cache backend', confidence: 0.95, turn: 3 }],
    }),
  )
  check(/accepted=2 /.test(r1) && /accepted=2 /.test(r2) && /accepted=2 /.test(r3) && /accepted=1 /.test(r4), 'a: fixture ingested (2+2+2+1 accepted)')
  const st0 = text(await call('curator.status'))
  console.log('--- status (assertions line) ---')
  console.log(st0.split('\n').filter((l) => /assertions:/.test(l)).join('\n'))
  console.log('--- /status ---')
  check(/assertions: active=3 superseded=1 revoked=0 decayed=0/.test(st0), 'a: 3 active + 1 superseded (B2 beat memcached) + 0 revoked')

  // ---- b) dryRun plan --------------------------------------------------------
  console.log('> b) revoke_content dryRun for "forget the 8081 thing"')
  const plan = text(await call('curator.revoke_content', { query: 'forget the 8081 thing' }))
  console.log('--- dry-run plan ---')
  console.log(plan)
  console.log('--- /plan ---')
  check(/DRY RUN, nothing changed/.test(plan), 'b: plan is labeled a dry run')
  check(/scope: assertion \(v0\.4\)/.test(plan), 'b: plan states assertion scope (turn-mates survive)')
  check(/value-anchored on \[8081\] \(whole literals, never character subsets\)/.test(plan), 'b: plan is value-anchored on the digit literal')
  check(/1 assertion\(s\) matched \(1 active, 0 superseded\)/.test(plan), 'b: exactly the DEV_PORT|8081 assertion matched')
  check(/\[active\] host@1:acme-api\|DEV_PORT\|8081 .*evidence=2/.test(plan), 'b: matched assertion listed with core id + evidence count')
  check(/sources: sess-one#1, sess-two#1/.test(plan), 'b: plan shows the matched assertion\'s sources from both sessions')
  check(/sess-one: turn 1/.test(plan) && /sess-two: turn 1/.test(plan), 'b: matched sources -> one turn per session (turns NOT revoked)')
  check(/host@1:acme-api\|DEV_PORT\|8081: active -> revoked \(evidence 2 -> 0\)/.test(plan), 'b: predicted A1 suppressed (all evidence removed)')
  check(
    /effect if executed — 1 assertion\(s\) affected/.test(plan) && !/CACHE_BACKEND/.test(plan),
    'b: no collateral — turn-mate B1 untouched (v0.4 assertion scope)',
  )
  check(
    /counts: matched=1 autoRevoke=1 related=0 sessions=2 turns=2 affected=1 suppressed=1 restored=0/.test(plan),
    'b: counts line (sources from both sessions, zero collateral)',
  )
  check(/tombstone to place on confirm/.test(plan) && !/tri:/.test(plan) && /tok:8081/.test(plan), 'b: tombstone preview uses literal-only keys and no matched-core triple')
  check(/confirm: true, dryRun: false/.test(plan), 'b: plan ends with the confirmation instruction')

  const st1 = text(await call('curator.status'))
  check(/assertions: active=3 superseded=1 revoked=0 decayed=0/.test(st1), 'b: dry run mutated nothing')

  console.log('> b2) dryRun "memcached cache" — value-ambiguous: NOTHING auto-revoked by default (v0.4)')
  const plan2 = text(await call('curator.revoke_content', { query: 'memcached cache', dryRun: true }))
  console.log('--- dry-run plan 2 (excerpt) ---')
  console.log(plan2.split('\n').filter((l) => /^matcher:|superseded|value-ambiguous|counts:/.test(l)).join('\n'))
  console.log('--- /plan2 ---')
  check(/\[superseded\] host@1:acme-api\|CACHE_BACKEND\|memcached/.test(plan2), 'b2: superseded assertion matched by content')
  check(
    /value-ambiguous: no value-like literal/.test(plan2) && /NOTHING is auto-revoked by default/.test(plan2),
    'b2: value-token-free query labeled value-ambiguous, nothing auto-revoked',
  )
  check(/autoRevoke=0/.test(plan2), 'b2: auto-revoke set empty for the ambiguous query')
  const st2 = text(await call('curator.status'))
  check(/assertions: active=3 superseded=1 revoked=0 decayed=0/.test(st2), 'b2: second dry run also mutated nothing')
  console.log('> b2b) ambiguous "redis" + includeRelated=true: revive predicted (all suppressors die -> loser restored)')
  const plan2b = text(await call('curator.revoke_content', { query: 'redis', dryRun: true, includeRelated: true }))
  console.log('--- dry-run plan 2b (excerpt) ---')
  console.log(plan2b.split('\n').filter((l) => /includeRelated|restored|effect if|counts:/.test(l)).join('\n'))
  console.log('--- /plan2b ---')
  check(
    /restored=1/.test(plan2b) && /\[restored\]/.test(plan2b) && /autoRevoke=1/.test(plan2b),
    'b2b: revive predicted (all suppressors die -> loser restored; loser itself not matched)',
  )
  const st2b = text(await call('curator.status'))
  check(/assertions: active=3 superseded=1 revoked=0 decayed=0/.test(st2b), 'b2b: dry runs mutated nothing')

  // ---- rejection semantics ---------------------------------------------------
  console.log('> b3) rejection semantics')
  const e1 = await call('curator.revoke_content', { query: 'forget the 8081 thing', confirm: true })
  const e2 = await call('curator.revoke_content', { query: 'forget the 8081 thing', confirm: false, dryRun: false })
  check(e1.result?.isError === true && /dryRun=false/.test(text(e1)), 'b3: confirm=true + dryRun=true rejected with dryRun=false guidance')
  check(e2.result?.isError === true && /refusing to execute unconfirmed/.test(text(e2)), 'b3: dryRun=false without confirm refused')

  // ---- c) confirmed execution -------------------------------------------------
  console.log('> c) confirmed revoke_content {confirm: true, dryRun: false}')
  const exec = text(await call('curator.revoke_content', { query: 'forget the 8081 thing', confirm: true, dryRun: false }))
  console.log('--- execution report ---')
  console.log(exec)
  console.log('--- /exec ---')
  check(/confirmed, assertion-scoped/.test(exec), 'c: report header states assertion scope')
  check(/evidence removed from 1 matched assertion\(s\) \(sources span 2 session\(s\), 2 turn\(s\)/.test(exec), 'c: report counts matched assertion + source turns over both sessions')
  check(/assertions: suppressed=1 restored=0 \(1 affected; turn-mates untouched by design\)/.test(exec), 'c: suppressed count with no collateral')
  check(/host@1:acme-api\|DEV_PORT\|8081: active -> revoked \(evidence 2 -> 0/.test(exec), 'c: per-assertion before/after for the matched one')
  check(!/CACHE_BACKEND/.test(exec), 'c: turn-mate B1 not touched by the execution')
  check(/tombstone placed/.test(exec) && !/tri:/.test(exec) && /tok:8081/.test(exec), 'c: tombstone keys are literal-only with no matched-core triple')

  const st3 = text(await call('curator.status'))
  console.log('--- status (assertions line) ---')
  console.log(st3.split('\n').filter((l) => /assertions:|tombstones:/.test(l)).join('\n'))
  console.log('--- /status ---')
  check(/assertions: active=2 superseded=1 revoked=1 decayed=0/.test(st3), 'c: store counts after execution (A2+B2 active, B1 superseded, A1 revoked)')

  console.log('> c2) search no longer recalls the revoked content')
  const s1 = text(await call('curator.search', { query: '8081' }))
  console.log('--- search "8081" ---')
  console.log(s1)
  console.log('--- /search ---')
  check(/no recall/.test(s1), 'c2: search "8081" returns no recall')

  console.log('> c3) re-ingest of the same content blocked by the tombstone')
  const ri = text(
    await call('curator.ingest_assertions', {
      sessionId: 'sess-three',
      assertions: [{ s: 'acme-api', p: 'DEV_PORT', o: '8081', text: 'acme-api dev server listens on port 8081', confidence: 0.9, turn: 1 }],
    }),
  )
  console.log('--- re-ingest report ---')
  console.log(ri)
  console.log('--- /report ---')
  check(/accepted=0 rejected=1 dups=0 tombstoned=1/.test(ri), 'c3: re-ingest blocked with tombstoned count')

  // ---- d) turn-mate survival (v0.4 headline) ---------------------------------
  console.log('> d) audit "memcached" — turn-mate kept ALL its evidence (incl. the revoked assertion\'s turn)')
  const au = text(await call('curator.audit', { subject: 'memcached' }))
  const auB1 = au.split('\n').filter((l) => /status:|evidence:|sess-one#/.test(l)).join('\n')
  console.log('--- audit "memcached" (excerpt) ---')
  console.log(auB1)
  console.log('--- /audit ---')
  check(/status:\s+superseded/.test(au), 'd: B1 still superseded (its suppressor B2 survived)')
  check(
    /evidence: 2 contribution\(s\)/.test(au) && /sess-one#1/.test(au) && /sess-one#3/.test(au),
    'd: turn-mate kept BOTH evidence entries (sess-one#1 survived A1\'s revocation)',
  )
  check(/score=2\.00/.test(au), 'd: turn-mate score NOT re-aggregated down (v0.3 lost half of it)')

  const s2 = text(await call('curator.search', { query: 'stderr' }))
  check(/id=host@1:acme-api\|LOGS_TO\|stderr/.test(s2), 'd: untouched same-session assertion (turn 2) still recalled')

  // ---- e) v0.3.1 regression: value anchoring prevents over-revocation -------
  // Exact three-session scenario (independent test 2026-10-05): without value
  // anchoring, "gateway port 8081" matched the 9090 assertion on the subject
  // words gateway/port and revoked sess-C too — deleting the current truth.
  // The preceding case deliberately proved that tok:8081 blocks re-ingestion.
  // Lift that policy before constructing this independent fixture, otherwise the
  // earlier tombstone correctly prevents the gateway writes.
  const resetGatewayPolicy = text(await call('curator.untombstone', { key: '*', reason: 'reset independent gateway fixture' }))
  check(/untombstoned 2 key\(s\)/.test(resetGatewayPolicy), 'e: preceding fixture tombstones lifted for isolation')
  console.log('> e) three-session regression: "gateway port 8081" must NOT revoke the 9090 current truth')
  const ge1 = text(
    await call('curator.ingest_assertions', {
      sessionId: 'sess-A',
      assertions: [{ s: 'gateway', p: 'PORT', o: '8081', text: 'gateway port is 8081', confidence: 0.9, turn: 1 }],
    }),
  )
  const ge2 = text(
    await call('curator.ingest_assertions', {
      sessionId: 'sess-B',
      assertions: [{ s: 'gateway', p: 'PORT', o: '8081', text: 'gateway port confirmed as 8081', confidence: 0.9, turn: 1 }],
    }),
  )
  const ge3 = text(
    await call('curator.ingest_assertions', {
      sessionId: 'sess-C',
      assertions: [{ s: 'gateway', p: 'PORT', o: '9090', text: 'The gateway port changed to 9090.', confidence: 0.9, turn: 1 }],
    }),
  )
  check(/accepted=1 /.test(ge1) && /accepted=1 /.test(ge2) && /accepted=1 /.test(ge3), 'e: three statements ingested (one per session)')
  const ste = text(await call('curator.status'))
  check(/assertions: active=4 superseded=1 revoked=1 decayed=0/.test(ste), 'e: gateway 8081 (2 evidence) + 9090 both active before revocation')

  console.log('> e2) dry-run plan: 8081 value-anchored for revoke, 9090 related (not revoked)')
  const pe = text(await call('curator.revoke_content', { query: 'gateway port 8081' }))
  console.log('--- dry-run plan (gateway) ---')
  console.log(pe)
  console.log('--- /plan ---')
  check(
    /value-anchored on \[8081\].*: 1 assertion\(s\) carry a query value -> auto-revoke; 1 related left alone/.test(pe),
    'e2: value anchoring partitions the two matches',
  )
  check(/related assertions — NOT revoked by default \(1 subject/.test(pe), 'e2: related section present')
  check(
    /\[active\] host@1:gateway\|PORT\|9090/.test(pe) && /carries no query value; likely a different \(current\) value/.test(pe),
    'e2: 9090 listed as related with the current-truth note',
  )
  check(/sess-A: turn 1/.test(pe) && /sess-B: turn 1/.test(pe) && !/sess-C: turn/.test(pe), 'e2: only sess-A and sess-B turns targeted')
  check(
    /effect if executed — 1 assertion\(s\) affected/.test(pe) &&
      /gateway\|PORT\|8081: active -> revoked \(evidence 2 -> 0\)/.test(pe) &&
      !/9090: active -> revoked/.test(pe),
    'e2: predicted effect touches only the 8081 assertion',
  )
  check(
    /counts: matched=2 autoRevoke=1 related=1 sessions=2 turns=2 affected=1 suppressed=1 restored=0/.test(pe),
    'e2: counts show related=1 not revoked',
  )

  console.log('> e3) includeRelated=true pulls the 9090 assertion in (dry-run only, not executed)')
  const pe2 = text(await call('curator.revoke_content', { query: 'gateway port 8081', includeRelated: true }))
  console.log('--- dry-run plan (includeRelated=true, excerpt) ---')
  console.log(pe2.split('\n').filter((l) => /value-anchored|effect if|9090|counts:/.test(l)).join('\n'))
  console.log('--- /plan ---')
  check(/1 related pulled in by includeRelated=true/.test(pe2) && /9090: active -> revoked/.test(pe2), 'e3: includeRelated=true revokes the related assertion too')
  const ste2 = text(await call('curator.status'))
  check(/assertions: active=4 superseded=1 revoked=1 decayed=0/.test(ste2), 'e3: dry runs mutated nothing')

  console.log('> e4) confirmed execution (default): 8081 suppressed, 9090 survives')
  const ee = text(await call('curator.revoke_content', { query: 'gateway port 8081', confirm: true, dryRun: false }))
  console.log('--- execution report (gateway) ---')
  console.log(ee)
  console.log('--- /exec ---')
  check(!/sess-C/.test(ee) && /evidence removed from 1 matched assertion\(s\) \(sources span 2 session\(s\)/.test(ee), 'e4: sess-A + sess-B sources spanned, sess-C untouched')
  check(/assertions: suppressed=1 restored=0 \(1 affected; turn-mates untouched/.test(ee), 'e4: only the gateway 8081 assertion suppressed')
  check(/related \(not revoked\): 1 assertion\(s\) left intact/.test(ee), 'e4: report notes the related survivor')
  const ste3 = text(await call('curator.status'))
  check(/assertions: active=3 superseded=1 revoked=2 decayed=0/.test(ste3), 'e4: 9090 still active, 8081 revoked')

  console.log('> e5) 9090 still recalled; 8081 not; re-ingest of 8081 blocked')
  const se1 = text(await call('curator.search', { query: '9090' }))
  check(/id=host@1:gateway\|PORT\|9090/.test(se1), 'e5: current truth (9090) remains recalled')
  const se2 = text(await call('curator.search', { query: '8081' }))
  check(/no recall/.test(se2), 'e5: 8081 no longer recalled')
  const ge4 = text(
    await call('curator.ingest_assertions', {
      sessionId: 'sess-D',
      assertions: [{ s: 'gateway', p: 'PORT', o: '8081', text: 'gateway port is 8081', confidence: 0.9, turn: 1 }],
    }),
  )
  check(/accepted=0 rejected=1 dups=0 tombstoned=1/.test(ge4), 'e5: re-ingest of 8081 blocked by the tombstone')
} catch (e) {
  results.push(false)
  console.log('FAIL smoke crashed:', e.stack ?? e)
} finally {
  child.kill()
  await new Promise((r) => {
    const t = setTimeout(r, 2000)
    child.once('exit', () => {
      clearTimeout(t)
      setTimeout(r, 150)
    })
  })
  try {
    rmSync(HOME, { recursive: true, force: true })
  } catch {
    // Windows EBUSY race on store.db while the child's sqlite handle closes —
    // leaving a temp dir behind is harmless; don't fail the smoke for it.
  }
}
if (results.some((r) => !r)) {
  console.log('smoke-revoke-content: FAIL')
  process.exit(1)
}
console.log('smoke-revoke-content: OK')
