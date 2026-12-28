// smoke-mcp.mjs — standalone MCP stdio handshake test against a throwaway
// CURATOR_HOME (NLI off): initialize -> notifications/initialized -> ping ->
// tools/list -> tools/call curator.status. Prints the trimmed transcript.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = mkdtempSync(join(tmpdir(), 'curator-smoke-mcp-'))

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
const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n')
const request = (method, params, timeoutMs = 20000) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), timeoutMs)
    pending.set(id, (msg) => {
      clearTimeout(t)
      resolve(msg)
    })
    send({ jsonrpc: '2.0', id, method, params })
  })

const results = []
const check = (ok, label) => {
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`)
}
const toolText = (resp) =>
  resp?.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(resp?.error ?? resp)

try {
  console.log(`# smoke-mcp — CURATOR_HOME=${HOME}, CURATOR_NLI=off`)
  console.log('> initialize')
  const init = await request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '0.0.0' },
  })
  check(init.result?.serverInfo?.name === 'curator', `initialize -> serverInfo ${JSON.stringify(init.result?.serverInfo)}`)
  console.log('> notifications/initialized (notification — expect NO response)')
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })

  const ping = await request('ping', {})
  check(ping.result !== undefined, 'ping -> result {}')

  console.log('> tools/list')
  const list = await request('tools/list', {})
  const names = (list.result?.tools ?? []).map((t) => t.name)
  const expect = [
    'curator.search',
    'curator.ingest_assertions',
    'curator.repair',
    'curator.audit',
    'curator.revoke',
    'curator.revoke_content',
    'curator.tombstone',
    'curator.untombstone',
    'curator.status',
  ]
  check(
    expect.every((n) => names.includes(n)) && names.length === expect.length,
    `tools/list -> ${names.join(', ')}`,
  )

  console.log('> tools/call curator.status {}')
  const status = await request('tools/call', { name: 'curator.status', arguments: {} })
  const st = toolText(status)
  check(/curator-zcode-plugin v/.test(st) && /store:/.test(st), 'status returns version + store line')
  check(/nli:.*mode=off/.test(st), 'status reports lite mode (nli off)')
  check(/extract:.*mode=skill/.test(st), 'status reports extract cadence mode=skill (default)')
  console.log('--- status output ---')
  console.log(st)
  console.log('--- /status ---')

  const badTool = await request('tools/call', { name: 'curator.nope', arguments: {} })
  check(badTool.error?.code === -32602, 'unknown tool -> JSON-RPC error -32602')
} catch (e) {
  results.push(false)
  console.log('FAIL smoke crashed:', e.message)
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
  console.log('smoke-mcp: FAIL')
  process.exit(1)
}
console.log('smoke-mcp: OK')
