// smoke-kimi.mjs — end-to-end check of this plugin against a throwaway CURATOR_HOME: every hook
// with the payload Kimi Code actually passes (read from its program, 0.29.1: {hook_event_name,
// session_id, cwd, ...} plus snake-case event fields), what each hook may print under Kimi Code's
// contract (plain text from UserPromptSubmit; {hookSpecificOutput: {permissionDecision: "deny"}}
// from the gate; nothing from PostCompact), the privacy gate, the provenance check, and the MCP
// server as Kimi Code starts it (mcp/launch.mjs: the core integration's server with curator's own
// store). No model, no network, nothing from a real store. Prints PASS/FAIL per check.
//
//   node scripts/smoke-kimi.mjs [--core=<dir with mcp/curator-server.mjs and vendor/curator-lib>]
//
// --core defaults to the sibling zcode-plugin of this directory. CURATOR_CORE is honoured.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const PLUGIN = resolve(arg('plugin') ?? join(HERE, '..'))
const recordedCore = existsSync(join(PLUGIN, 'mcp', 'core.json')) ? JSON.parse(readFileSync(join(PLUGIN, 'mcp', 'core.json'), 'utf8')).core : undefined
const CORE = resolve(arg('core') ?? process.env.CURATOR_CORE ?? recordedCore ?? join(PLUGIN, '..', 'zcode-plugin'))
if (!existsSync(join(CORE, 'mcp', 'curator-server.mjs'))) throw new Error(`no curator core at ${CORE}`)
const HOME = mkdtempSync(join(tmpdir(), 'curator-kimi-smoke-'))
const ALLOWED = 'C:\\Users\\someone\\projects\\smoke-api'
const EXCLUDED = 'C:\\Users\\someone\\teaching\\IOT106\\homework'
// the shape of a Kimi Code session id
const SESSION = 'sesn_011CZkZAtmR3yMPDzynEDxu7'
const SESSION_B = 'sesn_011CZkZAtmR3yMPDzynEDxu8'
const SESSION_C = 'sesn_011CZkZAtmR3yMPDzynEDxu9'

const results = []
const check = (ok, label, detail = '') => {
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${!ok && detail ? `\n       ${String(detail).slice(0, 300)}` : ''}`)
}
/** Run one hook with a payload; returns {out, code}. */
const hook = async (name, payload, env = {}) => {
  const child = spawn(process.execPath, [join(PLUGIN, 'hooks', name)], { env: { ...process.env, CURATOR_HOME: HOME, CURATOR_CORE: CORE, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (err += d))
  child.stdin.end(payload === undefined ? '' : JSON.stringify(payload))
  const code = await new Promise((r) => child.on('exit', (c) => r(c ?? -1)))
  if (err !== '') process.stderr.write(`[${name} stderr] ${err}`)
  return { out: out.trim(), code }
}
const isJson = (out) => {
  try {
    return out === '' ? false : JSON.parse(out) !== null && typeof JSON.parse(out) === 'object'
  } catch {
    return false
  }
}
const readLines = (file) => (existsSync(join(HOME, file)) ? readFileSync(join(HOME, file), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
/** A block for the model under Kimi Code's contract: plain text (not a JSON object) that names itself. */
const isMemoryText = (out) => out !== '' && !isJson(out) && /^\[curator memory\]/m.test(out) && !out.includes('additionalContext')

// ---- MCP client (stdio, newline-delimited JSON-RPC) -----------------------------------------
const server = spawn(process.execPath, [join(PLUGIN, 'mcp', 'launch.mjs')], {
  env: { ...process.env, CURATOR_HOME: HOME, CURATOR_CORE: CORE, CURATOR_NLI: 'off', CURATOR_EXTRACT: 'skill' },
  stdio: ['pipe', 'pipe', 'pipe'],
})
let buf = ''
const pending = new Map()
server.stdout.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    try {
      const msg = JSON.parse(line)
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
      }
    } catch {
      /* a non-JSON line on stdout is a bug the checks below will show */
    }
  }
})
let serverErr = ''
server.stderr.on('data', (d) => (serverErr += d))
let nextId = 1
const request = (method, params, timeoutMs = 30000) =>
  new Promise((resolveRequest, reject) => {
    const id = nextId++
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), timeoutMs)
    pending.set(id, (msg) => {
      clearTimeout(t)
      resolveRequest(msg)
    })
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
const toolText = (resp) => resp?.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(resp?.error ?? resp)

console.log(`# smoke-kimi — core ${CORE}\n#            CURATOR_HOME=${HOME}`)
try {
  // ---- 0. the manifest and the skill, as Kimi Code reads them --------------------------------
  const manifest = JSON.parse(readFileSync(join(PLUGIN, 'kimi.plugin.json'), 'utf8'))
  const KIMI_HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionResult', 'UserPromptSubmit', 'Stop', 'StopFailure', 'Interrupt', 'SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop', 'PreCompact', 'PostCompact', 'Notification']
  check(/^[a-z0-9][a-z0-9_-]{0,63}$/.test(manifest.name) && manifest.name === 'curator', 'the manifest name is a valid plugin id')
  check(Array.isArray(manifest.hooks) && manifest.hooks.every((h) => KIMI_HOOK_EVENTS.includes(h.event) && typeof h.command === 'string' && (h.timeout === undefined || (Number.isInteger(h.timeout) && h.timeout >= 1 && h.timeout <= 600))), 'every hook is an event Kimi Code knows, with a command and a timeout it accepts')
  // a SessionStart hook's output is not used by Kimi Code: the plugin must not rely on one
  check(!manifest.hooks.some((h) => h.event === 'SessionStart'), 'no SessionStart hook (Kimi Code does not use what it prints)')
  const skillFile = join(PLUGIN, 'skills', 'curator', 'SKILL.md')
  check(manifest.skills === './skills/' && existsSync(skillFile) && /^name: curator$/m.test(readFileSync(skillFile, 'utf8')) && manifest.sessionStart?.skill === 'curator', 'the session-start skill exists where the manifest says')
  check(readFileSync(skillFile, 'utf8').includes('kimi-${KIMI_SESSION_ID}'), 'the skill names the session id through the placeholder Kimi Code expands')
  const hookCode = readdirSync(join(PLUGIN, 'hooks')).filter((f) => f.endsWith('.mjs')).map((f) => readFileSync(join(PLUGIN, 'hooks', f), 'utf8').split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n')).join('\n')
  check(!/additionalContext/.test(hookCode) && !/updatedInput/.test(hookCode), 'no hook prints a field Kimi Code does not read (additionalContext, updatedInput)')
  check(existsSync(join(PLUGIN, 'hooks', 'session-start.mjs')) === false, 'the unused session-start hook is gone')
  if (process.argv.includes('--require-bundled-core')) {
    check(existsSync(join(PLUGIN, 'core', 'mcp', 'curator-server.mjs')) && existsSync(join(PLUGIN, 'core', 'vendor', 'curator-lib', 'store', 'sqlite-store.js')), 'the installed copy contains its complete curator core')
    check(CORE === join(PLUGIN, 'core'), 'the installed copy resolves its bundled core, not a source checkout')
  }

  // ---- 1. before anything is stored ----------------------------------------------------------
  const prompt = (session, cwd, text) => ({ hook_event_name: 'UserPromptSubmit', session_id: session, cwd, prompt: text, is_steer: false })
  let r = await hook('user-prompt.mjs', prompt(SESSION, ALLOWED, 'which node does the api run on'))
  check(r.code === 0 && r.out === '', 'user-prompt on an empty store prints nothing', r.out)
  r = await hook('user-prompt.mjs', prompt(SESSION, EXCLUDED, 'which node does the api run on'))
  check(r.code === 0 && r.out === '', 'user-prompt in an excluded workspace prints nothing', r.out)
  r = await hook('user-prompt.mjs', prompt(SESSION, undefined, 'which node does the api run on'))
  check(r.code === 0 && r.out === '', 'user-prompt without a working directory prints nothing (fail-closed)', r.out)
  r = await hook('user-prompt.mjs', prompt(SESSION, ALLOWED, 'which node'), { CURATOR_DENY_CWD: '{not json' })
  check(r.code === 0 && r.out === '', 'an unusable CURATOR_DENY_CWD closes the gate', r.out)
  r = await hook('user-prompt.mjs', prompt(SESSION, 'C:\\Users\\someone\\projects\\smoke-api\\GRADES', 'which node'))
  check(r.code === 0 && r.out === '', 'the built-in names match any path segment, any case', r.out)

  // ---- 2. the MCP server, started the way the plugin manifest starts it --------------------
  const init = await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke-kimi', version: '0.0.0' } })
  check(init.result?.serverInfo?.name === 'curator', `launch.mjs starts the core's MCP server (serverInfo ${JSON.stringify(init.result?.serverInfo)})`, serverErr.slice(-300))
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const list = await request('tools/list', {})
  const names = (list.result?.tools ?? []).map((t) => t.name)
  check(['curator.search', 'curator.ingest_assertions', 'curator.repair', 'curator.audit', 'curator.revoke_content', 'curator.revoke', 'curator.tombstone', 'curator.untombstone', 'curator.status'].every((n) => names.includes(n)), `tools/list has the curator tools (${names.length}: ${names.join(', ')})`)
  check(init.result?.instructions === undefined || typeof init.result.instructions === 'string', 'the server initializes without an error')
  const ing = await request('tools/call', {
    name: 'curator.ingest_assertions',
    arguments: {
      project: 'smoke-api',
      sessionId: `kimi-${SESSION}`,
      assertions: [
        { s: 'smoke-api', p: 'RUNS_ON', o: 'Node 22', text: 'smoke-api runs on Node 22', confidence: 0.95 },
        { s: 'smoke-api', p: 'USES_TEST_RUNNER', o: 'node --test', text: 'smoke-api tests with node --test, not jest', confidence: 0.9 },
      ],
    },
  })
  check(/accepted=2/.test(toolText(ing)), 'ingest_assertions stores two assertions', toolText(ing))
  const search = await request('tools/call', { name: 'curator.search', arguments: { query: 'smoke-api test runner' } })
  check(/smoke-api/.test(toolText(search)) && /source:/.test(toolText(search)), 'search finds them with source marks', toolText(search))
  server.stdin.end()
  await new Promise((r2) => setTimeout(r2, 300))

  // ---- 3. the memory block, given with a prompt ---------------------------------------------
  check(existsSync(join(HOME, 'store.db')), 'the store was written under CURATOR_HOME (curator-kimi), not elsewhere')
  r = await hook('user-prompt.mjs', prompt(SESSION, ALLOWED, 'which node does the api run on'))
  check(r.code === 0 && isMemoryText(r.out) && /smoke-api/.test(r.out), 'the first prompt gets the memory block as plain text', r.out.slice(0, 200))
  const firstLog = readLines('injections.jsonl').at(-1)
  check(firstLog?.hook === 'UserPromptSubmit' && firstLog?.session_id === SESSION && firstLog?.first === true && Array.isArray(firstLog?.ids) && firstLog.ids.length > 0 && !('text' in firstLog) && !('prompt' in firstLog), 'the injection log records session, ids and counts only (never the prompt or a line)')
  r = await hook('user-prompt.mjs', prompt(SESSION, ALLOWED, 'which node does the api run on'))
  check(r.code === 0 && r.out === '', 'the same prompt again repeats nothing', r.out.slice(0, 200))
  r = await hook('user-prompt.mjs', prompt(SESSION, ALLOWED, 'and which test runner'))
  check(r.code === 0 && (r.out === '' || isMemoryText(r.out)), 'a later prompt adds only lines not given yet, as plain text', r.out.slice(0, 200))
  r = await hook('user-prompt.mjs', { hook_event_name: 'UserPromptSubmit', session_id: SESSION_B, cwd: ALLOWED, prompt: 'which node does the api run on', is_steer: true })
  check(r.code === 0 && isMemoryText(r.out) && /smoke-api/.test(r.out), 'another session gets the block with its own first prompt (a steer message counts)', r.out.slice(0, 200))
  r = await hook('user-prompt.mjs', prompt(SESSION_C, ALLOWED, 'tell me which test runner smoke-api uses'))
  check(r.code === 0 && isMemoryText(r.out) && /node --test/.test(r.out), 'a natural-language prompt recalls the matching fact', r.out.slice(0, 200))
  check(readLines('injections.jsonl').at(-1)?.recalled > 0, 'the natural-language prompt produces recall hits, not only digest fill-ins')
  r = await hook('user-prompt.mjs', prompt(SESSION, EXCLUDED, 'which node does the api run on'))
  check(r.out === '', 'user-prompt in an excluded workspace injects nothing', r.out.slice(0, 200))
  check(readLines('injections.jsonl').some((l) => l.hook === 'UserPromptSubmit' && l.excluded === true && l.session_id === SESSION), 'the excluded prompt is logged as excluded')
  await hook('after-compact.mjs', { hook_event_name: 'PostCompact', session_id: SESSION, cwd: ALLOWED, trigger: 'auto', estimated_token_count: 1200 })
  r = await hook('user-prompt.mjs', prompt(SESSION, ALLOWED, 'which node does the api run on'))
  check(r.code === 0 && isMemoryText(r.out) && /smoke-api/.test(r.out), 'after a compaction the lines are given again', r.out.slice(0, 200))

  // ---- 4. the gate on the write tool ---------------------------------------------------------
  const TOOL = 'mcp__plugin-curator_curator__curator_ingest_assertions'
  const one = [{ s: 'x', p: 'RUNS_ON', o: 'y', text: 'x runs on y' }]
  const call = { hook_event_name: 'PreToolUse', session_id: SESSION, cwd: ALLOWED, tool_name: TOOL, tool_call_id: 'call_1', tool_input: { project: 'smoke-api', sessionId: `kimi-${SESSION}`, assertions: one } }
  r = await hook('gate-ingest.mjs', call)
  check(r.code === 0 && r.out === '', 'gate: a call with the session id and a project goes through untouched', r.out)
  r = await hook('gate-ingest.mjs', { ...call, tool_input: { assertions: one } })
  let o = isJson(r.out) ? JSON.parse(r.out) : null
  check(r.code === 0 && o?.hookSpecificOutput?.permissionDecision === 'deny' && o.hookSpecificOutput.permissionDecisionReason.includes(`sessionId "kimi-${SESSION}"`) && o.hookSpecificOutput.permissionDecisionReason.includes('project "smoke-api"'), 'gate: a call without provenance is refused, naming the values to use', r.out)
  r = await hook('gate-ingest.mjs', { ...call, tool_input: { sessionId: `kimi-${SESSION_B}`, assertions: one } })
  o = isJson(r.out) ? JSON.parse(r.out) : null
  check(o?.hookSpecificOutput?.permissionDecision === 'deny', 'gate: another session\'s id is refused too', r.out)
  r = await hook('gate-ingest.mjs', { ...call, tool_input: { assertions: one } })
  check(r.out === '', 'gate: after two refusals the call goes through (no lock-out)', r.out)
  r = await hook('gate-ingest.mjs', { ...call, cwd: EXCLUDED })
  o = isJson(r.out) ? JSON.parse(r.out) : null
  check(r.code === 0 && o?.hookSpecificOutput?.permissionDecision === 'deny' && /Nothing from this workspace is stored/.test(o.hookSpecificOutput.permissionDecisionReason), 'gate: an excluded workspace is always denied, before the call leaves the host', r.out)
  r = await hook('gate-ingest.mjs', { ...call, cwd: 'C:\\Users\\someone\\courses\\budget-2026' }, { CURATOR_DENY_CWD: '["budget.*"]' })
  check(isJson(r.out) && JSON.parse(r.out).hookSpecificOutput?.permissionDecision === 'deny', 'gate: an extension pattern denies its directory', r.out)
  r = await hook('gate-ingest.mjs', { ...call, cwd: ALLOWED }, { CURATOR_DENY_CWD: '{broken' })
  check(isJson(r.out) && JSON.parse(r.out).hookSpecificOutput?.permissionDecision === 'deny', 'gate: an unusable extension denies everything (fail-closed)', r.out)
  r = await hook('gate-ingest.mjs', { ...call, cwd: undefined })
  check(isJson(r.out) && JSON.parse(r.out).hookSpecificOutput?.permissionDecision === 'deny', 'gate: no working directory in the payload means deny', r.out)
  r = await hook('gate-ingest.mjs', { ...call, tool_name: 'mcp__plugin-curator_curator__curator_search', tool_input: { query: 'x' } })
  check(r.out === '', 'gate: other tools are left alone', r.out)
  r = await hook('gate-ingest.mjs', { ...call, tool_name: 'Write', tool_input: { file_path: 'a.js', content: 'assertions' } })
  check(r.out === '', 'gate: a write of a file that merely mentions assertions is not touched', r.out)
  r = await hook('gate-ingest.mjs', { ...call, tool_input: { project: 'smoke-api', sessionId: `kimi-${SESSION}`, assertions: [] } })
  check(r.out === '', 'gate: an ingest with nothing to store is left alone', r.out)
  const gateLog = readLines('ingest-gate.jsonl')
  check(gateLog.length >= 8 && gateLog.every((l) => !('text' in l) && typeof l.assertions === 'number' && !('tool_input' in l)), 'the gate log holds counts and flags only')
  check(readLines('hook-errors.log').length === 0, 'no hook recorded an error')
} catch (error) {
  check(false, `smoke aborted: ${error?.stack ?? error}`)
} finally {
  server.kill()
  rmSync(HOME, { recursive: true, force: true })
}
const failed = results.filter((x) => !x).length
console.log(`\n${results.length - failed}/${results.length} checks passed`)
process.exit(failed > 0 ? 1 : 0)
