// smoke-pipeline.mjs — end-to-end ingest -> search -> governance on a temp
// store, NLI=off (curator-lite). Writes fake hook events into the inbox, then
// drives the MCP server: status (drains + ingests), search, tombstone +
// re-ingest refusal, revoke, audit, untombstone + re-ingest recovery.
//
// Prompt choice is deliberate: the vendored seeds all contain "curator", so a
// prompt mentioning it would fire every seed (21-live F1 over-firing) and
// churn same-(s,p) siblings with epsilon score margins (C2). The prompts below
// each overlap exactly one seed via CJK tokens, making the expected store
// state deterministic. The preregister/stats-seeds pair shares
// (s=curator, p=HAS_CONVENTION), which is additive under A8: distinct conventions
// coexist instead of the later beta write superseding the earlier alpha one.
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = mkdtempSync(join(tmpdir(), 'curator-smoke-pipe-'))
const INBOX = join(HOME, 'inbox', 'events.jsonl')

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

const pushEvent = (hook, payload) => {
  mkdirSync(join(HOME, 'inbox'), { recursive: true })
  appendFileSync(INBOX, JSON.stringify({ ts: Date.now(), hook, payload }) + '\n')
}

const results = []
const check = (ok, label) => {
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`)
}

try {
  await request('initialize', { protocolVersion: '2024-11-05' })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  console.log(`# smoke-pipeline — CURATOR_HOME=${HOME}, CURATOR_NLI=off`)

  // 1) fake hook traffic: 2 genuine user turns (alpha), 1 boilerplate splice,
  //    1 denylisted cwd (beta fires the stats seed but must be REJECTED), and
  //    1 PostToolUse. A clean beta turn arrives in step 2.
  pushEvent('UserPromptSubmit', { session_id: 'sess-alpha', prompt: '预注册不可静默改,偏离必须记录 DEVIATIONS.md', cwd: 'C:/Users/dev/projects/curator' })
  pushEvent('UserPromptSubmit', { session_id: 'sess-alpha', prompt: '插件单测用 node --test,不引入 vitest' })
  pushEvent('UserPromptSubmit', { session_id: 'sess-alpha', prompt: '<system-reminder>Current runtime context snapshot …</system-reminder>' })
  pushEvent('UserPromptSubmit', { session_id: 'sess-beta', prompt: '统计纪律,实验至少 3 seeds', cwd: 'C:/teach/IOT106/hw' })
  pushEvent('PostToolUse', { session_id: 'sess-alpha', tool_name: 'Bash', tool_input: { command: 'ls' } })
  console.log('wrote 5 fake inbox events (2 genuine alpha turns, 1 boilerplate, 1 denylisted-cwd beta turn, 1 PostToolUse)')
  pushEvent('UserPromptSubmit', { session_id: 'sess-beta', prompt: '统计纪律,实验至少 3 seeds' })

  let st = text(await call('curator.status'))
  console.log('--- status after drain ---')
  console.log(st)
  console.log('--- /status ---')
  check(/active=3 superseded=0 revoked=0/.test(st), '3 assertions ingested: all active because additive conventions coexist (A8)')
  check(/droppedOrDenied=2/.test(st), 'boilerplate + denylisted-cwd events rejected by sanitizer (droppedOrDenied=2)')
  check(/nonUserSkipped=1/.test(st), 'PostToolUse recorded but not ingested (v0.1 policy)')

  // 2) search with provenance + timestamps (weighted render)
  const s1 = text(await call('curator.search', { query: '预注册' }))
  console.log('--- search "预注册" ---')
  console.log(s1)
  console.log('--- /search ---')
  check(s1.includes('[curator memory]'), 'search returns a [curator memory] block')
  check(/source: sess-alpha#\d/.test(s1), 'provenance mark (sess-alpha#seq) present')
  check(/last-evidence=\d{4}-\d{2}-\d{2}T/.test(s1), 'timestamp in detail line present')
  check(/\[active\]/.test(s1), 'active status is visible in the detail (F5 lesson: never render status-less memory)')
  const s2 = text(await call('curator.search', { query: 'vitest' }))
  check(s2.includes('[curator memory]') && /node --test/.test(s2), 'keyword search "vitest" recalls the AVOIDS assertion')

  // 3) audit chain
  const au = text(await call('curator.audit', { subject: 'DEVIATIONS' }))
  console.log('--- audit "DEVIATIONS" (head) ---')
  console.log(au.split('\n').slice(0, 8).join('\n'))
  console.log('--- /audit ---')
  check(au.includes('evidence:') && /sess-alpha#1 /.test(au), 'audit shows the evidence chain with session refs')

  // 4) tombstone: content policy blocks re-ingest
  const tb = text(await call('curator.tombstone', { literal: 'stats-seeds', reason: 'smoke-test' }))
  console.log('--- tombstone "stats-seeds" ---')
  console.log(tb)
  console.log('--- /tombstone ---')
  check(/keys added: (lit:|tok:|tri:)/.test(tb) && !/keys added: -/.test(tb), 'tombstone derived content keys (lit/tok/tri)')
  check(/matched assertions.*: 1/.test(tb), 'tombstone matched exactly the stats-seeds assertion')
  pushEvent('UserPromptSubmit', { session_id: 'sess-gamma', prompt: '统计纪律,实验至少 3 seeds' })
  st = text(await call('curator.status'))
  check(/droppedTombstone=1/.test(st), 're-submission of tombstoned content refused at ingest (droppedTombstone=1)')

  // 5) revoke by source: alpha contributed preregister + AVOIDS evidence only
  const rv = text(await call('curator.revoke', { sessionId: 'sess-alpha' }))
  console.log('--- revoke sess-alpha ---')
  console.log(rv)
  console.log('--- /revoke ---')
  check(/affected 2:/.test(rv), 'revoke removed sess-alpha evidence from its 2 assertions')
  const s3 = text(await call('curator.search', { query: '预注册' }))
  check(/no recall/.test(s3), 'revoked assertion (no remaining evidence) no longer recalled')

  // 6) untombstone: policy is reversible, content can be re-ingested.
  //    Literal-only derivation places 2 keys — lit/tok; matched assertions do not
  //    donate a triple key. The wildcard removes both.
  const ut = text(await call('curator.untombstone', { key: '*', reason: 'smoke-test' }))
  check(/untombstoned 2 key\(s\)/.test(ut), 'untombstone "*" removed both literal-derived tombstone keys')
  pushEvent('UserPromptSubmit', { session_id: 'sess-gamma', prompt: '统计纪律,实验至少 3 seeds' })
  st = text(await call('curator.status'))
  check(/droppedTombstone=1\b/.test(st) && !/droppedTombstone=2/.test(st), 'after untombstone the same content ingests again (no new drop)')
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
  console.log('smoke-pipeline: FAIL')
  process.exit(1)
}
console.log('smoke-pipeline: OK')
