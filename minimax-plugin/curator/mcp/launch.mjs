// launch.mjs — the curator MCP server for MiniMax Code.
//
// The server itself is the core integration's (mcp/curator-server.mjs of the ZCode integration;
// this plugin keeps no copy of it, so it cannot drift). Started as:
//
//   node ./mcp/launch.mjs        (package directory; stdin and stdout are the MCP protocol)
//
// What this launcher adds:
//   - the store location: MiniMax Code has a curator store of its own (~/.curator-minimax), never
//     the one ZCode, dsh or Kimi Code write to. CURATOR_CORE / CURATOR_HOME / CURATOR_STORE
//     override, as everywhere;
//   - a second gate on the write tool. The PreToolUse hook (hooks/gate-ingest.mjs) refuses writes
//     from workspaces that never become memory and stamps every other write with the host's
//     session id ("minimax-…"). The launcher refuses a write that carries no such stamp: if that
//     hook ever stopped running — a renamed tool, a disabled hook — collection would stop with it
//     instead of going on unwatched. Fail-closed and visible: the model gets the reason, the log
//     under the curator home gets the count.
//
// Everything else passes through untouched, byte for byte, in both directions.
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { CORE, HOME, SESSION_PREFIX, STORE_PATH } from '../hooks/_lib.mjs'

const note = (fields) => {
  try {
    mkdirSync(HOME, { recursive: true })
    appendFileSync(join(HOME, 'server-gate.jsonl'), JSON.stringify({ ts: Date.now(), host: 'minimax-code', ...fields }) + '\n')
  } catch {
    /* measurement must never break the server */
  }
}

const child = spawn(process.execPath, [join(CORE, 'mcp', 'curator-server.mjs')], {
  // the core makes no network call unless it is configured to (NLI sidecar, LLM conflict check):
  // both switched off here, whatever the environment of the host says
  env: {
    ...process.env,
    CURATOR_HOME: HOME,
    CURATOR_STORE: STORE_PATH,
    CURATOR_NLI: 'off',
    CURATOR_CONFLICT_URL: '',
    CURATOR_CONFLICT_MODEL: '',
    CURATOR_EXTRACT: 'skill',
  },
  stdio: ['pipe', 'pipe', 'inherit'], // stderr is the core's log; stdout is the protocol
  windowsHide: true,
})
child.on('error', (error) => {
  console.error(`[curator-minimax] cannot start the core server at ${join(CORE, 'mcp', 'curator-server.mjs')}: ${error?.message ?? error}`)
  process.exit(1)
})
child.on('exit', (code) => process.exit(code ?? 0))
child.stdin.on('error', () => process.exit(0)) // the core is gone; nothing is left to answer
child.stdout.pipe(process.stdout)
note({ event: 'launch', core: CORE })

const REFUSED =
  'curator: nothing was stored. This write did not come through the curator hook that applies the ' +
  'workspace rules before anything is written, so the store will not take it. Nothing is broken for ' +
  'the rest of the conversation: tell the user that the curator plugin\u2019s PreToolUse hook is not ' +
  'running in MiniMax Code (its log is under the curator home, ingest-gate.jsonl), and do not pass ' +
  'sessionId yourself.'

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  const text = line.trim()
  if (text === '') return
  let msg
  try {
    msg = JSON.parse(text)
  } catch {
    child.stdin.write(text + '\n') // not ours to judge: the core reports it
    return
  }
  const args = msg?.params?.arguments
  if (msg?.method === 'tools/call' && /ingest_assertions$/.test(String(msg.params?.name ?? '')) && !(typeof args?.sessionId === 'string' && args.sessionId.startsWith(SESSION_PREFIX))) {
    note({ event: 'write-refused', unstamped: true, hasSessionId: typeof args?.sessionId === 'string', assertions: Array.isArray(args?.assertions) ? args.assertions.length : null })
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: REFUSED }], isError: true },
      }) + '\n',
    )
    return
  }
  child.stdin.write(text + '\n')
})
process.stdin.on('end', () => child.stdin.end())
