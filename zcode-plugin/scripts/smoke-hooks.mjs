// smoke-hooks.mjs — run the fail-open hook appender with fake events against a
// throwaway CURATOR_HOME and verify the inbox append. Exit 0 = pass.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOOK = join(HERE, '..', 'hooks', 'append-event.mjs')
const HOME = mkdtempSync(join(tmpdir(), 'curator-smoke-hooks-'))

const cases = [
  {
    label: 'UserPromptSubmit valid JSON',
    argv: ['UserPromptSubmit'],
    stdin: JSON.stringify({ session_id: 'sess-alpha', prompt: 'remember: the API port is 9090', cwd: 'C:/work/proj' }),
  },
  {
    label: 'PostToolUse valid JSON',
    argv: ['PostToolUse'],
    stdin: JSON.stringify({ session_id: 'sess-alpha', tool_name: 'Bash', tool_input: { command: 'ls' } }),
  },
  { label: 'Stop valid JSON', argv: ['Stop'], stdin: JSON.stringify({ session_id: 'sess-alpha', stop_reason: 'end_turn' }) },
  { label: 'malformed JSON (kept raw)', argv: ['UserPromptSubmit'], stdin: 'not json at all {' },
  { label: 'empty stdin', argv: ['UserPromptSubmit'], stdin: '' },
]

console.log(`# smoke-hooks — CURATOR_HOME=${HOME}`)
const ENV = { ...process.env, CURATOR_HOME: HOME }
const results = []
for (const c of cases) {
  const r = spawnSync(process.execPath, [HOOK, ...c.argv], { input: c.stdin, encoding: 'utf8', timeout: 15000, env: ENV })
  const ok = r.status === 0 && (r.stdout ?? '').length === 0
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${c.label} (exit=${r.status}, stdout=${(r.stdout ?? '').length}B, stderr=${(r.stderr ?? '').trim().slice(0, 100)})`)
}

const inbox = join(HOME, 'inbox', 'events.jsonl')
let lines = []
if (existsSync(inbox)) lines = readFileSync(inbox, 'utf8').split('\n').filter((l) => l.trim())
const parseOk = lines.length === cases.length && lines.every((l) => { try { JSON.parse(l); return true } catch { return false } })
results.push(parseOk)
console.log(`${parseOk ? 'PASS' : 'FAIL'} inbox has ${cases.length} parseable JSON lines (found ${lines.length})`)
const first = JSON.parse(lines[0])
const firstOk = first.hook === 'UserPromptSubmit' && first.payload.prompt.includes('9090') && typeof first.ts === 'number'
results.push(firstOk)
console.log(`${firstOk ? 'PASS' : 'FAIL'} first line shape: hook=${first.hook}, ts=${first.ts}, prompt kept`)
const raw = JSON.parse(lines[3])
const rawOk = raw.hook === 'UserPromptSubmit' && typeof raw.payload.unparsed === 'string'
results.push(rawOk)
console.log(`${rawOk ? 'PASS' : 'FAIL'} malformed input kept as {unparsed} without crashing`)

// SessionStart v0.5: empty store -> exits 0, prints nothing (fresh install).
const ss = spawnSync(process.execPath, [join(HERE, '..', 'hooks', 'session-start.mjs')], {
  input: JSON.stringify({ source: 'startup' }),
  encoding: 'utf8',
  timeout: 15000,
  env: ENV,
})
const ssOk = ss.status === 0 && (ss.stdout ?? '').length === 0
results.push(ssOk)
console.log(`${ssOk ? 'PASS' : 'FAIL'} session-start on empty store: exit 0, no stdout`)

// SessionStart v0.5: seeded store -> strict-JSON {additionalContext} with the
// rendered memory block (source marks included).
const seededHome = mkdtempSync(join(tmpdir(), 'curator-smoke-ss-'))
{
  // seed via the embedded kit against the throwaway home; the kit lives in the
  // repo next to this plugin (integrations/embedded/) — CURATOR_EMBED overrides
  // for cache/standalone copies where that sibling does not exist.
  const embedCandidates = [
    process.env.CURATOR_EMBED,
    join(HERE, '..', '..', 'embedded', 'curator-embed.mjs'),
  ].filter(Boolean)
  const embedPath = embedCandidates.find((p) => existsSync(p))
  if (!embedPath) throw new Error('embedded kit not found; set CURATOR_EMBED')
  const seed = spawnSync(
    process.execPath,
    ['-e', `
      import('${pathToFileURL(embedPath).href}').then(async (m) => {
        const mem = new m.CuratorMemory({ home: ${JSON.stringify(seededHome)} })
        const ingest = await mem.ingestAssertions({ sessionId: 's-smoke', seq: 1, cwd: '/tmp/x', project: 'x', assertions: [
          { s: 'smoke-svc', p: 'RUNS_ON', o: 'port 4242', text: 'The smoke service runs on port 4242.' },
        ] })
        console.log('embedded ingest:', JSON.stringify(ingest))
        console.log('embedded audit:', JSON.stringify(await mem.audit('smoke-svc')))
        await mem.close()
      })`],
    { encoding: 'utf8', timeout: 60000, env: { ...process.env, CURATOR_NLI: 'off' } },
  )
  const seeded = seed.status === 0 && !seed.stderr.includes('Error')
  console.log('embedded seed stdout:', seed.stdout)
  console.log('embedded seed stderr:', seed.stderr)
  results.push(seeded)
  console.log(`${seeded ? 'PASS' : 'FAIL'} seeded store via embedded kit (exit=${seed.status})`)
}
const ss2 = spawnSync(process.execPath, [join(HERE, '..', 'hooks', 'session-start.mjs')], {
  input: JSON.stringify({ source: 'startup', cwd: '/tmp/x' }),
  encoding: 'utf8',
  timeout: 15000,
  env: { ...ENV, CURATOR_HOME: seededHome },
})
let ss2Ok = ss2.status === 0 && (ss2.stdout ?? '').length > 0
let injected = ''
if (ss2Ok) {
  try {
    const parsed = JSON.parse(ss2.stdout)
    const keys = Object.keys(parsed)
    injected = parsed.additionalContext ?? ''
    ss2Ok = keys.length === 1 && keys[0] === 'additionalContext' && injected.includes('4242') && injected.includes('s-smoke')
  } catch {
    ss2Ok = false
  }
}
results.push(ss2Ok)
if (!ss2Ok) {
  console.log('session-start diagnostics:', { status: ss2.status, stdout: ss2.stdout, stderr: ss2.stderr })
  const errorLog = join(seededHome, 'hook-errors.log')
  if (existsSync(errorLog)) console.log(readFileSync(errorLog, 'utf8'))
}
console.log(`${ss2Ok ? 'PASS' : 'FAIL'} session-start injects {additionalContext} (strict JSON, block with source marks)`)
rmSync(seededHome, { recursive: true, force: true })

rmSync(HOME, { recursive: true, force: true })
if (results.some((r) => !r)) {
  console.log('smoke-hooks: FAIL')
  process.exit(1)
}
console.log('smoke-hooks: OK')
