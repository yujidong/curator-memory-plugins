// verify boot drain: seed an undrained inbox event, boot the server, send only
// initialize, and check that cursor.json advanced without any tools/call.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const home = mkdtempSync(join(tmpdir(), 'curator-boot-drain-'))
mkdirSync(join(home, 'inbox'), { recursive: true })
writeFileSync(join(home, 'inbox', 'events.jsonl'), JSON.stringify({
  ts: Date.now(),
  hook: 'UserPromptSubmit',
  payload: { hookEventName: 'UserPromptSubmit', sessionId: 'sess_boottest', prompt: '请记住这个项目的包管理器是 pnpm', cwd: 'C:\\tmp' },
}) + '\n')

const server = spawn('node', [join(HERE, '..', 'mcp', 'curator-server.mjs')], {
  env: { ...process.env, CURATOR_HOME: home, CURATOR_LIB: join(HERE, '..', 'vendor', 'curator-lib') },
  stdio: ['pipe', 'pipe', 'pipe'],
})
let stderr = ''
server.stderr.on('data', (d) => (stderr += d))
server.stdout.on('data', () => {})
server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n')
await new Promise((r) => setTimeout(r, 2500))
server.stdin.end()
await new Promise((r) => server.on('close', r))

const cursor = JSON.parse(readFileSync(join(home, 'inbox', 'cursor.json'), 'utf8'))
console.log('stderr:', stderr.trim())
console.log('cursor.processed =', cursor.processed)
if (cursor.processed === 1 && existsSync(join(home, 'store.db'))) {
  console.log('BOOT DRAIN OK')
} else {
  console.log('BOOT DRAIN FAILED')
  process.exit(1)
}
