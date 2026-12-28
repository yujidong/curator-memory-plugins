// append-event.mjs — fail-open ZCode hook appender (v0.1).
//
// Contract (kept deliberately tiny so the harness can NEVER be blocked):
//   stdin  : one JSON event object (hook payload) — unparsable input is kept raw.
//   argv[2]: event name (UserPromptSubmit | PostToolUse | Stop), from hooks.json.
//   stdout : nothing. exit 0 ALWAYS, even on errors (fail-open).
//   effect : one JSON line appended to $CURATOR_HOME/inbox/events.jsonl
//            (default ~/.curator/inbox/events.jsonl).
//
// The MCP server (mcp/curator-server.mjs) drains this inbox into the sqlite
// store. Hooks never touch sqlite — no cross-process locking, no latency.
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOME = process.env.CURATOR_HOME ?? join(homedir(), '.curator')

// Watchdog: if stdin never closes (harness quirk), exit anyway — never hang a hook.
const watchdog = setTimeout(() => process.exit(0), 5000)

try {
  let raw = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) raw += chunk

  let payload
  try {
    payload = raw.trim() ? JSON.parse(raw) : null
  } catch {
    payload = { unparsed: raw.slice(0, 2000) } // keep something auditable, capped
  }
  const event = process.argv[2] ?? payload?.hook_event_name ?? 'unknown'

  const line = JSON.stringify({ ts: Date.now(), hook: event, payload }) + '\n'
  mkdirSync(join(HOME, 'inbox'), { recursive: true })
  appendFileSync(join(HOME, 'inbox', 'events.jsonl'), line)
} catch {
  // fail-open by design: swallow everything
} finally {
  clearTimeout(watchdog)
  process.exit(0)
}
