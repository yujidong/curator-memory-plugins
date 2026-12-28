import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = mkdtempSync(join(tmpdir(), 'curator-smoke-failure-repair-'))
const child = spawn(process.execPath, [join(HERE, '..', 'mcp', 'curator-server.mjs')], {
  env: { ...process.env, CURATOR_HOME: HOME, CURATOR_NLI: 'off' },
  stdio: ['pipe', 'pipe', 'pipe'],
})
let buffer = ''
const pending = new Map()
child.stdout.on('data', (data) => {
  buffer += data
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message)
      pending.delete(message.id)
    }
  }
})
child.stderr.on('data', (data) => process.stderr.write('[server-stderr] ' + data))
let nextId = 1
const request = (method, params, timeoutMs = 30000) => new Promise((resolve, reject) => {
  const id = nextId++
  const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), timeoutMs)
  pending.set(id, (message) => {
    clearTimeout(timer)
    resolve(message)
  })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
})
const call = (name, args) => request('tools/call', { name, arguments: args ?? {} })
const text = (response) => response?.result?.content?.map((item) => item.text).join('\n') ?? JSON.stringify(response?.error ?? response)
const results = []
const check = (ok, label) => {
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`)
}

try {
  await request('initialize', { protocolVersion: '2024-11-05' })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const listed = await request('tools/list', {})
  const names = listed.result?.tools?.map((tool) => tool.name) ?? []
  check(names.includes('curator.repair'), 'tools/list exposes curator.repair')

  const ingested = text(await call('curator.ingest_assertions', {
    sessionId: 'sess-repair-smoke',
    project: 'demo',
    assertions: [
      { s: 'demo', p: 'USES', o: 'npm', text: 'demo uses npm', confidence: 0.9, turn: 1 },
      { s: 'demo-notes', p: 'RECOMMENDS', o: 'npm', text: 'the package manager is npm', confidence: 0.9, turn: 2 },
      { s: 'demo-corrected', p: 'MIGRATED_TO', o: 'pnpm', text: 'demo migrated from npm to pnpm', confidence: 0.9, turn: 3 },
      { s: 'tests', p: 'USES', o: 'node --test', text: 'tests use node --test', confidence: 0.9, turn: 4 },
    ],
  }))
  check(/accepted=4 /.test(ingested), 'fixture ingests four assertions')
  console.log('--- ingest ---\n' + ingested + '\n--- /ingest ---')
  const candidates = text(await call('curator.repair', { action: 'candidates', failure: 'npm test failed', project: 'demo' }))
  console.log('--- candidates ---\n' + candidates + '\n--- /candidates ---')
  const repairId = /repairId: (\S+)/.exec(candidates)?.[1]
  check(Boolean(repairId) && candidates.includes('host@1:demo|USES|npm'), 'candidates returns the wrong memory and a repair id')
  check(candidates.includes('nothing changed'), 'candidate discovery is explicitly non-mutating')
  const selected = text(await call('curator.repair', {
    action: 'select', repairId, targets: [{ id: 'host@1:demo|USES|npm', rationale: 'it instructed the failing command' }],
  }))
  check(selected.includes('AFFIRM') && selected.includes('CORRECT'), 'select asks for an independent second-stage judgment')
  const plan = text(await call('curator.repair', {
    action: 'plan',
    repairId,
    restatements: [{ id: 'host@1:demo-notes|RECOMMENDS|npm', affirmsTargetId: 'host@1:demo|USES|npm', rationale: 'it affirms npm as correct' }],
    protectedValues: ['pnpm'],
  }))
  check(plan.includes('DRY RUN, nothing changed'), 'plan is a dry run')
  check(plan.includes('host@1:demo-notes|RECOMMENDS|npm'), 'plan includes the confirmed restatement')
  const refused = text(await call('curator.repair', { action: 'execute', repairId, confirm: false, dryRun: false }))
  check(/explicit confirmation/i.test(refused), 'execution without user confirmation is refused')
  const executed = text(await call('curator.repair', { action: 'execute', repairId, confirm: true, dryRun: false }))
  check(executed.includes('failure-repair executed'), 'confirmed execution succeeds')
  const backup = /backup: (.+)/.exec(executed)?.[1]?.trim()
  check(Boolean(backup && backup !== 'not configured' && existsSync(backup)), 'execution writes a restorable backup')
  const backupDb = new DatabaseSync(backup, { readOnly: true })
  const backupRow = backupDb.prepare('SELECT status, evidence FROM assertions WHERE id = ?').get('host@1:demo|USES|npm')
  backupDb.close()
  check(backupRow?.status === 'active' && JSON.parse(backupRow.evidence).length === 1, 'backup preserves the pre-repair assertion and evidence')
  const wrongAudit = text(await call('curator.audit', { subject: 'demo|USES|npm' }))
  check(/status:\s+revoked/.test(wrongAudit), 'selected wrong memory is revoked')
  const correctedAudit = text(await call('curator.audit', { subject: 'demo-corrected' }))
  check(/status:\s+active/.test(correctedAudit), 'corrected memory survives')
  const cleanAudit = text(await call('curator.audit', { subject: 'tests' }))
  check(/status:\s+active/.test(cleanAudit), 'unrelated memory survives')
  const embedPath = [process.env.CURATOR_EMBED, join(HERE, '..', '..', 'embedded', 'curator-embed.mjs')].filter(Boolean).find((p) => existsSync(p))
  if (!embedPath) throw new Error('embedded kit not found; set CURATOR_EMBED')
  const { CuratorMemory } = await import(pathToFileURL(embedPath).href)
  const embedded = new CuratorMemory({ home: HOME })
  try {
    const forwarded = await embedded.repair({ action: 'candidates', failure: 'another failure', project: 'demo' })
    check(forwarded.ok && forwarded.text.includes('repairId:'), 'embedded kit forwards curator.repair to the shared MCP server')
  } finally {
    await embedded.close()
  }
} catch (error) {
  results.push(false)
  console.log('FAIL smoke crashed:', error.stack ?? error.message)
} finally {
  child.kill()
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000)
    child.once('exit', () => {
      clearTimeout(timer)
      setTimeout(resolve, 150)
    })
  })
  try {
    rmSync(HOME, { recursive: true, force: true })
  } catch {}
}
if (results.some((result) => !result)) {
  console.log('smoke-failure-repair: FAIL')
  process.exit(1)
}
console.log('smoke-failure-repair: OK')
