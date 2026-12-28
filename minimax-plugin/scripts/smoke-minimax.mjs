// smoke-minimax.mjs — end-to-end check of this plugin against a throwaway CURATOR_HOME: every hook
// run through the exact command hooks/hooks.json declares (through the shell, with PLUGIN_ROOT,
// PLUGIN_DATA and MINIMAX_PROJECT_DIR set the way MiniMax Code sets them) and with the payloads
// its hook reference documents; the privacy gate in all its branches; the MCP server started as
// the manifest starts it (node ./mcp/launch.mjs from the package directory), including the
// launcher's own refusal of an unstamped write; and the static package check. No model, no
// network, nothing from a real store. Prints PASS/FAIL per check.
//
//   node scripts/smoke-minimax.mjs [--core=<dir with mcp/curator-server.mjs and vendor/curator-lib>]
//                                 [--package=<the plugin package to check>]
//
// Without --core the package's own curator/mcp/core.json is used, exactly as after installation;
// --package checks another copy of the package (default: the curator/ directory next to this
// script), e.g. the one install.mjs put into MiniMax Code's plugins directory.
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { validatePackage } from './validate-package.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const CORE = arg('core') ?? null // null: the package's recorded core, as installed
const PKG = resolve(arg('package') ?? join(HERE, '..', 'curator'))
const HOME = mkdtempSync(join(tmpdir(), 'curator-minimax-smoke-'))
const DATA = mkdtempSync(join(tmpdir(), 'curator-minimax-smoke-data-'))
const CRLF_ROOT = mkdtempSync(join(tmpdir(), 'curator-minimax-crlf-'))
const CRLF_PKG = join(CRLF_ROOT, 'curator')
const ALLOWED = 'C:\\Users\\someone\\projects\\smoke-api'
const EXCLUDED = 'C:\\Users\\someone\\teaching\\IOT106\\homework'
const SESSION = 'session_smoke_01'

const results = []
const check = (ok, label, detail = '') => {
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${!ok && detail ? `\n       ${String(detail).slice(0, 300)}` : ''}`)
}

// ---- hooks, exactly as hooks/hooks.json declares them -----------------------------------------
const hookDoc = JSON.parse(readFileSync(join(PKG, 'hooks', 'hooks.json'), 'utf8'))
/** The command of the first handler of an event, with ${PLUGIN_ROOT} substituted the way the host does it. */
const commandOf = (event) => {
  const handler = hookDoc.hooks[event][0].hooks[0]
  const command = process.platform === 'win32' ? (handler.commandWindows ?? handler.command) : handler.command
  return command.replace(/\$\{PLUGIN_ROOT\}/g, () => PKG)
}
const hookEnv = (workspace, extra = {}) => ({
  ...process.env,
  CURATOR_HOME: HOME,
  ...(CORE ? { CURATOR_CORE: CORE } : {}),
  PLUGIN_ROOT: PKG,
  PLUGIN_DATA: DATA,
  MINIMAX_PROJECT_DIR: workspace,
  ...extra,
})
/** Runs one hook the way the host would: its declared command through a shell, cwd = the workspace, the payload on stdin. `launcher`: 'default' is the platform shell (cmd.exe on Windows); 'powershell' and 'sh' are the other shells a Windows host might use. */
async function run(event, payload, env = {}, launcher = 'default') {
  const workspace = typeof payload.cwd === 'string' ? payload.cwd : ALLOWED
  const started = Date.now()
  const options = { cwd: existsSync(workspace) ? workspace : tmpdir(), env: hookEnv(workspace, env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
  const command = commandOf(event)
  const child =
    launcher === 'powershell'
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], options)
      : spawn(command, { ...options, shell: launcher === 'sh' ? 'sh' : process.platform === 'win32' ? true : '/bin/sh' })
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (err += d))
  child.stdin.on('error', () => {}) // the command may be gone before stdin is written
  child.stdin.end(JSON.stringify(payload))
  const code = await new Promise((r) => {
    child.on('exit', (c) => r(c ?? -1))
    child.on('error', () => r(-2)) // -2: the shell itself is not there
  })
  if (err !== '') process.stderr.write(`[${event} stderr] ${err}`)
  return { out: out.trim(), code, ms: Date.now() - started }
}
const hook = (event, payload, env) => run(event, payload, env)
const skip = (label) => console.log(`SKIP ${label}`)
const parsed = (out) => {
  try {
    return out === '' ? null : JSON.parse(out)
  } catch {
    return { error: 'not JSON', raw: out }
  }
}
const readLines = (file) => (existsSync(join(HOME, file)) ? readFileSync(join(HOME, file), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
const snapshot = (dir, base = dir, out = []) => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) snapshot(full, base, out)
    else out.push(`${full.slice(base.length)}:${statSync(full).size}:${statSync(full).mtimeMs}`)
  }
  return out.sort()
}

// ---- MCP client (stdio, newline-delimited JSON-RPC) -------------------------------------------
const mcpEnv = JSON.parse(readFileSync(join(PKG, 'curator.mcp.json'), 'utf8')).mcpServers.curator
const server = spawn(mcpEnv.command, mcpEnv.args, {
  cwd: PKG, // relative args are package-relative
  env: { ...process.env, ...mcpEnv.env, CURATOR_HOME: HOME, ...(CORE ? { CURATOR_CORE: CORE } : {}) },
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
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
const context = (r) => r?.hookSpecificOutput?.additionalContext

const before = snapshot(PKG)
console.log(`# smoke-minimax — package ${PKG}\n#                 CURATOR_HOME=${HOME}`)
try {
  // ---- 0. the package itself ---------------------------------------------------------------
  const statics = validatePackage(PKG)
  check(statics.every((r) => r.ok), `static package check (${statics.filter((r) => r.ok).length}/${statics.length})`, statics.filter((r) => !r.ok).map((r) => r.label).join('; '))
  cpSync(PKG, CRLF_PKG, { recursive: true })
  const skillPath = join(CRLF_PKG, 'skills', 'curator', 'SKILL.md')
  writeFileSync(skillPath, readFileSync(skillPath, 'utf8').replace(/\r?\n/g, '\r\n'))
  const crlfStatics = validatePackage(CRLF_PKG)
  check(crlfStatics.every((r) => r.ok), 'a CRLF checkout passes the same static package validation', crlfStatics.filter((r) => !r.ok).map((r) => r.label).join('; '))
  if (process.argv.includes('--require-bundled-core')) {
    check(existsSync(join(PKG, 'core', 'mcp', 'curator-server.mjs')) && existsSync(join(PKG, 'core', 'vendor', 'curator-lib', 'store', 'sqlite-store.js')), 'the installed copy contains its complete curator core')
    const recorded = existsSync(join(PKG, 'mcp', 'core.json')) ? JSON.parse(readFileSync(join(PKG, 'mcp', 'core.json'), 'utf8')).core : undefined
    check(recorded === join(PKG, 'core'), 'the installed copy resolves its bundled core, not a source checkout')
  }

  // ---- 1. before anything is stored ----------------------------------------------------------
  let r = await hook('SessionStart', { hook_event_name: 'SessionStart', session_id: SESSION, cwd: ALLOWED, source: 'startup', model: 'MiniMax-M3' })
  check(r.code === 0 && r.out === '', 'session-start on an empty store prints nothing', r.out)
  check(r.ms < 3000, `session-start answers quickly (${r.ms} ms)`)
  r = await hook('SessionStart', { hook_event_name: 'SessionStart', session_id: 'session_excluded', cwd: EXCLUDED, source: 'startup' })
  check(r.code === 0 && r.out === '', 'session-start in an excluded workspace prints nothing', r.out)
  r = await hook('SessionStart', { hook_event_name: 'SessionStart', session_id: 'session_nocwd' })
  check(r.code === 0 && r.out === '', 'session-start without a working directory prints nothing (fail-closed)', r.out)
  r = await hook('SessionStart', { hook_event_name: 'SessionStart', session_id: SESSION, cwd: ALLOWED }, { CURATOR_DENY_CWD: '{not json' })
  check(r.code === 0 && r.out === '', 'an unusable CURATOR_DENY_CWD closes the gate', r.out)
  check(
    !existsSync(join(HOME, 'sessions', 'session_excluded.json')) && !existsSync(join(HOME, 'sessions', 'session_nocwd.json')),
    'an excluded workspace or a payload without one is not written into the session index',
    readdirSync(join(HOME, 'sessions')).join(', '),
  )
  r = await hook('SessionStart', { hook_event_name: 'SessionStart', session_id: SESSION, cwd: ALLOWED, source: 'startup', model: 'MiniMax-M3' })
  check(existsSync(join(HOME, 'sessions', `${SESSION}.json`)), 'an allowed workspace is written into the session index even while the store is empty')

  // ---- 2. the MCP server, started the way the manifest starts it --------------------------
  const init = await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke-minimax', version: '0.0.0' } })
  check(init.result?.serverInfo?.name === 'curator', `launch.mjs passes the core's MCP server through (serverInfo ${JSON.stringify(init.result?.serverInfo)})`, serverErr.slice(-300))
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const list = await request('tools/list', {})
  const names = (list.result?.tools ?? []).map((t) => t.name)
  check(['curator.search', 'curator.ingest_assertions', 'curator.repair', 'curator.audit', 'curator.revoke_content', 'curator.status'].every((n) => names.includes(n)), `tools/list has the curator tools (${names.length}: ${names.join(', ')})`)
  const assertions = [
    { s: 'smoke-api', p: 'RUNS_ON', o: 'Node 22', text: 'smoke-api runs on Node 22', confidence: 0.95 },
    { s: 'smoke-api', p: 'USES_TEST_RUNNER', o: 'node --test', text: 'smoke-api tests with node --test, not jest', confidence: 0.9 },
  ]
  const unstamped = await request('tools/call', { name: 'curator.ingest_assertions', arguments: { project: 'smoke-api', assertions } })
  check(unstamped.result?.isError === true && /nothing was stored/.test(toolText(unstamped)), 'the launcher refuses a write without the host stamp', toolText(unstamped))
  check(/PreToolUse hook is not running/.test(toolText(unstamped)), '…and tells the model what is missing', toolText(unstamped))
  const foreign = await request('tools/call', { name: 'curator.ingest_assertions', arguments: { project: 'smoke-api', sessionId: 'kimi-some-session', assertions } })
  check(foreign.result?.isError === true, "the launcher refuses a stamp that is not this host's", toolText(foreign))
  const refusedLog = readLines('server-gate.jsonl').filter((l) => l.event === 'write-refused')
  check(refusedLog.length === 2 && refusedLog.every((l) => !('text' in l) && typeof l.assertions === 'number'), 'the launcher log holds counts only')
  check(readLines('server-gate.jsonl').some((l) => l.event === 'launch'), 'the launcher log records that the server started')
  const nothing = await request('tools/call', { name: 'curator.search', arguments: { query: 'smoke-api runs on Node 22' } })
  check(!/smoke-api runs on/.test(toolText(nothing)), 'a refused write left nothing in the store', toolText(nothing).slice(0, 300))

  // ---- 3. the write gate stamps a call; the server takes exactly that call ---------------
  const call = { hook_event_name: 'PreToolUse', session_id: SESSION, cwd: ALLOWED, tool_name: 'mcp__curator__curator_ingest_assertions', tool_use_id: 'toolu_01', tool_input: { assertions } }
  r = await hook('PreToolUse', call)
  let o = parsed(r.out)
  const stamped = o?.hookSpecificOutput?.updatedInput
  check(r.code === 0 && o?.hookSpecificOutput?.hookEventName === 'PreToolUse' && stamped?.sessionId === `minimax-${SESSION}` && stamped?.project === 'smoke-api', 'gate: an allowed workspace gets the call back with the host session id and the project label', r.out)
  check(stamped?.assertions?.length === 2 && stamped?.tool_use_id === undefined, 'gate: the rewritten input is the whole call (assertions kept, nothing else added)', r.out)
  const ing = await request('tools/call', { name: 'curator.ingest_assertions', arguments: stamped })
  check(/accepted=2/.test(toolText(ing)), 'the server stores the stamped call', toolText(ing))
  const search = await request('tools/call', { name: 'curator.search', arguments: { query: 'smoke-api test runner' } })
  check(/smoke-api/.test(toolText(search)) && /source:/.test(toolText(search)), 'search finds them with source marks', toolText(search))
  const repair = await request('tools/call', { name: 'curator.repair', arguments: { action: 'candidates', failure: 'node --test failed', project: 'smoke-api' } })
  check(/repairId: \S+/.test(toolText(repair)) && /nothing changed/.test(toolText(repair)), 'the launcher forwards curator.repair candidates without weakening the write gate', toolText(repair))
  const audit = await request('tools/call', { name: 'curator.audit', arguments: { subject: 'smoke-api' } })
  check(/minimax-session_smoke_01/.test(toolText(audit)), 'the evidence carries the host prefix (host attribution)', toolText(audit).slice(0, 400))
  server.stdin.end()
  await new Promise((r2) => setTimeout(r2, 400))

  // ---- 4. hooks on a store that has content -------------------------------------------------
  check(existsSync(join(HOME, 'store.db')), 'the store was written under CURATOR_HOME (curator-minimax), not elsewhere')
  r = await hook('SessionStart', { hook_event_name: 'SessionStart', session_id: SESSION, cwd: ALLOWED, source: 'startup', model: 'MiniMax-M3' })
  o = parsed(r.out)
  check(r.code === 0 && o?.hookSpecificOutput?.hookEventName === 'SessionStart' && typeof context(o) === 'string' && /\[curator memory\]/.test(context(o)) && /smoke-api/.test(context(o)), 'session-start injects the digest as hookSpecificOutput.additionalContext', r.out.slice(0, 300))
  check(/curator:curator/.test(context(parsed(r.out)) ?? ''), '…and names the skill to load when something is to be recorded', r.out.slice(-200))
  check(r.ms < 3000, `session-start answers quickly on a store (${r.ms} ms)`)
  const startLog = readLines('injections.jsonl').find((l) => l.hook === 'SessionStart' && l.ids?.length > 0)
  check(startLog?.session_id === SESSION && startLog?.model === 'MiniMax-M3' && !('text' in startLog) && !('context' in startLog), 'the injection log records session, model, ids and counts only')
  const info = JSON.parse(readFileSync(join(HOME, 'sessions', `${SESSION}.json`), 'utf8'))
  check(info.model === 'MiniMax-M3' && info.project === 'smoke-api', 'the session index holds the model and the project label')
  r = await hook('UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', session_id: SESSION, cwd: ALLOWED, prompt: 'which node does the api run on' })
  check(r.code === 0 && r.out === '', 'the first prompt after session start repeats nothing', r.out.slice(0, 200))
  r = await hook('UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', session_id: SESSION, cwd: EXCLUDED, prompt: 'which node does the api run on' })
  check(r.out === '', 'a prompt in an excluded workspace injects nothing', r.out.slice(0, 200))
  r = await hook('SessionStart', { hook_event_name: 'SessionStart', session_id: SESSION, cwd: ALLOWED, source: 'resume' })
  check(r.code === 0 && r.out === '', 'a resumed session is not given the same lines again', r.out.slice(0, 200))
  r = await hook('UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', session_id: 'session_smoke_02', cwd: ALLOWED, prompt: 'which node does the api run on' })
  o = parsed(r.out)
  check(r.code === 0 && o?.hookSpecificOutput?.hookEventName === 'UserPromptSubmit' && typeof context(o) === 'string' && /smoke-api/.test(context(o)), 'a session that never saw a session start (hook installed mid-conversation) gets the lines with its first prompt', r.out.slice(0, 300))
  check(readLines('injections.jsonl').at(-1)?.recalled > 0, 'a natural-language prompt produces recall hits, not only digest fill-ins')
  r = await hook('UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', session_id: 'session_smoke_02', cwd: ALLOWED, prompt: 'which node does the api run on' })
  check(r.out === '', 'the same prompt again repeats nothing', r.out.slice(0, 200))
  r = await hook('PostCompact', { hook_event_name: 'PostCompact', session_id: SESSION, cwd: ALLOWED, trigger: 'auto' })
  check(r.code === 0 && r.out === '', 'post-compact prints nothing (an observation event)', r.out)
  r = await hook('UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', session_id: SESSION, cwd: ALLOWED, prompt: 'and the tests' })
  o = parsed(r.out)
  check(r.code === 0 && typeof context(o) === 'string' && /smoke-api/.test(context(o)), 'after a compaction the lines are given again', r.out.slice(0, 200))
  r = await hook('SessionStart', { hook_event_name: 'SessionStart', session_id: 'session_smoke_03', cwd: ALLOWED, source: 'startup' })
  r = await hook('SessionStart', { hook_event_name: 'SessionStart', session_id: 'session_smoke_03', cwd: ALLOWED, source: 'clear' })
  check(typeof context(parsed(r.out)) === 'string', 'a cleared conversation gets the digest again', r.out.slice(0, 200))

  // ---- 5. the gate on the write tool ---------------------------------------------------------
  r = await hook('PreToolUse', { ...call, tool_input: { assertions: [{ s: 'x', p: 'RUNS_ON', o: 'z', text: 'x runs on z' }] } })
  check(parsed(r.out)?.hookSpecificOutput?.updatedInput?.project === 'smoke-api', 'gate: the working directory name becomes the project label when the model gave none', r.out)
  r = await hook('PreToolUse', { ...call, tool_name: 'mcp__curator__curator.ingest_assertions', tool_input: JSON.stringify({ assertions }) })
  o = parsed(r.out)
  check(o?.hookSpecificOutput?.updatedInput?.sessionId === `minimax-${SESSION}` && o?.hookSpecificOutput?.updatedInput?.project === 'smoke-api', 'gate: the dotted tool name and a JSON-string input are understood', r.out)
  r = await hook('PreToolUse', { ...call, cwd: EXCLUDED })
  o = parsed(r.out)
  check(r.code === 0 && o?.hookSpecificOutput?.hookEventName === 'PreToolUse' && o?.hookSpecificOutput?.permissionDecision === 'deny' && /Nothing from this workspace is stored/.test(o.hookSpecificOutput.permissionDecisionReason), 'gate: an excluded workspace is denied before the call leaves the host', r.out)
  r = await hook('PreToolUse', { ...call, cwd: 'C:\\Users\\someone\\courses\\budget-2026' }, { CURATOR_DENY_CWD: '["budget.*"]' })
  check(parsed(r.out)?.hookSpecificOutput?.permissionDecision === 'deny', 'gate: an extension pattern denies its directory', r.out)
  r = await hook('PreToolUse', { ...call, cwd: ALLOWED }, { CURATOR_DENY_CWD: '{broken' })
  check(parsed(r.out)?.hookSpecificOutput?.permissionDecision === 'deny', 'gate: an unusable extension denies everything (fail-closed)', r.out)
  r = await hook('PreToolUse', { ...call, cwd: 'C:\\Users\\someone\\teaching\\Grades' })
  check(parsed(r.out)?.hookSpecificOutput?.permissionDecision === 'deny', 'gate: a built-in name matches any path segment, any case', r.out)
  r = await hook('PreToolUse', { ...call, cwd: undefined })
  check(parsed(r.out)?.hookSpecificOutput?.permissionDecision === 'deny', 'gate: no working directory in the payload means deny', r.out)
  r = await hook('PreToolUse', { ...call, tool_name: 'mcp__curator__curator_search', tool_input: { query: 'x' } })
  check(r.out === '', 'gate: other tools are left alone', r.out)
  r = await hook('PreToolUse', { ...call, tool_name: 'write', tool_input: { file_path: 'a.js', content: 'assertions' } })
  check(r.out === '', 'gate: a file write that merely mentions assertions is not touched', r.out)
  const gateLines = readLines('ingest-gate.jsonl')
  check(gateLines.length > 0 && gateLines.every((l) => !('text' in l) && typeof l.assertions === 'number'), 'the gate log holds counts and flags only')
  check(gateLines.filter((l) => l.denied === false && l.session_id === SESSION).every((l) => l.model === 'MiniMax-M3'), 'the gate log names the model the session started with')
  check(!existsSync(DATA) || readdirSync(DATA).length === 0, 'the host-owned plugin data folder is left to the host (curator keeps its state in its own home)')

  // ---- 5b. the declared commands under the other shells a Windows host may use ------------
  if (process.platform === 'win32') {
    const payloads = {
      SessionStart: { hook_event_name: 'SessionStart', session_id: 'session_shell', cwd: EXCLUDED, source: 'startup' },
      UserPromptSubmit: { hook_event_name: 'UserPromptSubmit', session_id: 'session_shell', cwd: EXCLUDED, prompt: 'which node does the api run on' },
      PreToolUse: { ...call, cwd: EXCLUDED },
      PostCompact: { hook_event_name: 'PostCompact', session_id: 'session_shell', cwd: EXCLUDED, trigger: 'auto' },
    }
    for (const launcher of ['powershell', 'sh']) {
      const rows = []
      for (const [event, payload] of Object.entries(payloads)) rows.push({ event, reference: await hook(event, payload), other: await run(event, payload, {}, launcher) })
      if (rows.every((x) => x.other.code === -2)) {
        skip(`${launcher} is not installed here: the declared commands were not run under it`)
        continue
      }
      check(
        rows.every((x) => x.other.code === 0 && x.other.out === x.reference.out && (x.other.out !== '' || x.event !== 'PreToolUse')),
        `the declared commandWindows runs under ${launcher} and gives the same answers as under cmd`,
        rows.filter((x) => x.other.code !== 0 || x.other.out !== x.reference.out).map((x) => `${x.event}: code ${x.other.code}, out ${x.other.out.slice(0, 80) || x.reference.out.slice(0, 80)}`).join(' | '),
      )
    }
  }

  // ---- 6. the package is not written to ------------------------------------------------------
  check(JSON.stringify(snapshot(PKG)) === JSON.stringify(before), 'the package directory is not written to (state and logs go to the curator home)')
} catch (error) {
  check(false, `smoke aborted: ${error?.stack ?? error}`)
} finally {
  server.kill()
  rmSync(HOME, { recursive: true, force: true })
  rmSync(DATA, { recursive: true, force: true })
  rmSync(CRLF_ROOT, { recursive: true, force: true })
}
const failed = results.filter((x) => !x).length
console.log(`\n${results.length - failed}/${results.length} checks passed`)
process.exit(failed > 0 ? 1 : 0)
