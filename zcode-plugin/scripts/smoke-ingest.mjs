// smoke-ingest.mjs — v0.2 host-model extraction chain: curator.ingest_assertions
// as the quality gate + writer, then search / audit / revoke / tombstone against
// the recorded assertions (temp CURATOR_HOME, NLI=off → curator-lite end-to-end
// with ZERO model: the "host model" is this script).
//
//  a. validation report: 5 assertions (2 valid, 1 missing field, 1 over-length,
//     1 duplicate of an earlier one in the batch) -> 2 accepted / 3 rejected
//     with reasons; plus a cross-call near-dup caught by the recent-texts ring.
//  b. end-to-end: ingest 3 -> search recalls with provenance -> revoke source
//     -> suppressed -> tombstone a literal -> re-ingest same content blocked
//     with count (governance outranks dedup even for identical text).
//  c. boilerplate denylist: harness-shaped statements rejected.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = mkdtempSync(join(tmpdir(), 'curator-smoke-ingest-'))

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
  console.log(`# smoke-ingest — CURATOR_HOME=${HOME}, CURATOR_NLI=off (host model = this script)`)

  // ---- a) validation report ------------------------------------------------
  console.log('> a) ingest 5 assertions: 2 valid / 1 missing o / 1 over-length s / 1 in-batch duplicate')
  const ra = text(
    await call('curator.ingest_assertions', {
      assertions: [
        { s: 'acme-api', p: 'RUNS_ON', o: 'node-22', text: 'acme-api runs on Node 22' },
        { s: 'acme-api', p: 'USES', text: 'acme-api uses something (no object)' }, // missing o
        { s: 'x'.repeat(81), p: 'P', o: 'o', text: 'subject over the 80-char cap' }, // s 81 > 80
        { s: 'acme-db', p: 'RUNS_ON', o: 'postgres-16', text: 'acme-db runs on Postgres 16' },
        { s: 'acme-api', p: 'RUNS_ON', o: 'node-22', text: 'acme-api runs on Node 22' }, // dup of [0]
      ],
    }),
  )
  console.log('--- ingest report (a) ---')
  console.log(ra)
  console.log('--- /report ---')
  check(/accepted=2 rejected=3 dups=1 tombstoned=0/.test(ra), 'a: 2 accepted / 3 rejected / 1 dup in the report')
  check(/reject\s+\[1\] missing field: o/.test(ra), 'a: missing-field rejection names the field and index')
  check(/reject\s+\[2\] s too long: 81 > 80/.test(ra), 'a: over-length rejection states cap')
  check(/reject\s+\[4\] duplicate of #0 \(trigram overlap 1\.00\)/.test(ra), 'a: in-batch duplicate points at #0 with overlap')
  check(/ok\s+\[0\] host@1:acme-api\|RUNS_ON\|node-22\s+ref=host-\d{4}-\d{2}-\d{2}#1/.test(ra), 'a: accepted line has id + date-derived host-session ref')
  check(/re-send only those/.test(ra), 'a: correction hint present for the model')

  console.log('> a2) cross-call near-duplicate caught by the recent-texts ring')
  const ra2 = text(
    await call('curator.ingest_assertions', {
      assertions: [{ s: 'acme-api', p: 'RUNS_ON', o: 'node-22', text: 'acme-api runs on Node 22.' }],
    }),
  )
  console.log('--- ingest report (a2) ---')
  console.log(ra2)
  console.log('--- /report ---')
  check(/accepted=0 rejected=1 dups=1/.test(ra2), 'a2: re-sent accepted content skipped as dup (overlap >= 0.8)')

  let st = text(await call('curator.status'))
  console.log('--- status (excerpt) ---')
  console.log(st.split('\n').filter((l) => /assertions:|extract:/.test(l)).join('\n'))
  console.log('--- /status ---')
  check(/active=2 /.test(st), 'a: store holds exactly the 2 valid assertions')
  check(/extract:\s+mode=skill .*hostIngests: accepted=2 rejected=4 dups=2 tombstoned=0/.test(st), 'a: status reports skill cadence + host-ingest counters')

  // ---- b) end-to-end with explicit session provenance ----------------------
  console.log('> b) ingest 3 assertions from session sess-e2e')
  const rb = text(
    await call('curator.ingest_assertions', {
      sessionId: 'sess-e2e',
      assertions: [
        { s: 'payments', p: 'RUNS_ON', o: 'stripe', text: 'payments service integrates Stripe for card charges', confidence: 0.9, turn: 1 },
        { s: 'payments', p: 'AVOIDS', o: 'paypal', text: 'payments avoids PayPal after the 2025 dispute', confidence: 0.8, turn: 2 },
        { s: 'payments', p: 'USES_AUTH', o: 'legacy-auth-v1', text: 'payments still authenticates via legacy-auth-v1 (migration pending)', confidence: 0.9, turn: 3 },
      ],
    }),
  )
  console.log('--- ingest report (b) ---')
  console.log(rb)
  console.log('--- /report ---')
  check(/accepted=3 rejected=0/.test(rb), 'b: 3 accepted with explicit sessionId')
  check(/ref=sess-e2e#1 .*conf=0\.90/.test(rb) && /ref=sess-e2e#2 .*conf=0\.80/.test(rb), 'b: explicit turns honored, confidence echoed')

  console.log('> b) audit shows host-model evidence with confidence-mapped lambda')
  const au = text(await call('curator.audit', { subject: 'payments' }))
  console.log('--- audit "payments" (head) ---')
  console.log(au.split('\n').slice(0, 10).join('\n'))
  console.log('--- /audit ---')
  check(/extractor=host-model@1/.test(au), 'b: audit shows extractor=host-model@1')
  check(/lambda=0\.90/.test(au) && /lambda=0\.80/.test(au), 'b: evidence lambda = fixed map from confidence (0.9/0.8)')
  check(/sess-e2e#1 \[host-model\]/.test(au), 'b: provenance ref + host-model role recorded')

  console.log('> b) keyword search recalls the ingested assertion with provenance')
  const s1 = text(await call('curator.search', { query: 'stripe' }))
  console.log('--- search "stripe" ---')
  console.log(s1)
  console.log('--- /search ---')
  check(s1.includes('[curator memory]'), 'b: search returns a memory block')
  check(/source: sess-e2e#1/.test(s1), 'b: provenance mark sess-e2e#1 present')
  check(/id=host@1:payments\|RUNS_ON\|stripe/.test(s1), 'b: detail shows the host@1 assertion id')

  console.log('> b) revoke the source session -> assertions suppressed')
  const rv = text(await call('curator.revoke', { sessionId: 'sess-e2e' }))
  console.log(rv)
  const s2 = text(await call('curator.search', { query: 'stripe' }))
  check(/total assertions touched: 3/.test(rv), 'b: revoke affected all 3 session contributions')
  check(/no recall/.test(s2), 'b: revoked assertions no longer recalled')

  console.log('> b) tombstone a literal -> re-ingest of the same content blocked with count')
  const tb = text(await call('curator.tombstone', { literal: 'legacy-auth-v1', reason: 'smoke-test' }))
  console.log(tb)
  check(/matched assertions.*: 1/.test(tb), 'b: tombstone matched the legacy-auth-v1 assertion')
  const rb2 = text(
    await call('curator.ingest_assertions', {
      sessionId: 'sess-e2e',
      assertions: [
        // identical triple AND identical text — dup check would also fire, but
        // governance outranks bookkeeping: must report tombstoned, not duplicate
        { s: 'payments', p: 'USES_AUTH', o: 'legacy-auth-v1', text: 'payments still authenticates via legacy-auth-v1 (migration pending)', confidence: 0.9, turn: 9 },
      ],
    }),
  )
  console.log('--- re-ingest report ---')
  console.log(rb2)
  console.log('--- /report ---')
  check(/accepted=0 rejected=1 dups=0 tombstoned=1/.test(rb2), 'b: re-ingest blocked with tombstoned count')
  check(/tombstoned: content matches key/.test(rb2) && !/duplicate/.test(rb2), 'b: reason is tombstone (governance outranks dedup)')

  // ---- c) boilerplate denylist ----------------------------------------------
  console.log('> c) harness-boilerplate statements rejected by the exp-21 A4 denylist')
  const rc = text(
    await call('curator.ingest_assertions', {
      assertions: [
        { s: 'harness', p: 'SNAPSHOT', o: 'runtime-context', text: 'Current runtime context: 41 tools loaded, model glm, workdir C:/x' },
        { s: 'harness', p: 'REMINDER', o: 'system-reminder', text: '<system-reminder>skill catalog refresh at 12:00</system-reminder>' },
      ],
    }),
  )
  console.log('--- ingest report (c) ---')
  console.log(rc)
  console.log('--- /report ---')
  check(/accepted=0 rejected=2/.test(rc), 'c: both boilerplate assertions rejected')
  check((rc.match(/boilerplate-denylist/g) ?? []).length === 2, 'c: rejections name the boilerplate-denylist reason')

  st = text(await call('curator.status'))
  check(/hostIngests: accepted=5 rejected=7 dups=2 tombstoned=1/.test(st), 'c: lifetime host-ingest counters correct')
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
  console.log('smoke-ingest: FAIL')
  process.exit(1)
}
console.log('smoke-ingest: OK')
