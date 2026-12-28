// gate-ingest.mjs — Kimi Code PreToolUse hook on curator's write tool.
//
// stdin : the PreToolUse payload ({hook_event_name, session_id, cwd, tool_name, tool_input, tool_call_id})
// stdout: {"hookSpecificOutput": {"permissionDecision": "deny", "permissionDecisionReason": "..."}} when the
//         call is refused — the reason goes back to the model; nothing when the call goes through.
//         exit 0 always (a failing hook must not block a tool).
//
// What a PreToolUse hook can do in Kimi Code is refuse a call; it cannot change the call's
// arguments (read from the program, 0.29.1). So the two rules are both enforced by refusal:
//
// 1. Privacy (fail-closed). The model cannot talk the server into a write from an excluded
//    workspace (see _lib.mjs: the student-data directories, CURATOR_DENY_CWD, a payload without a
//    working directory), because the call never leaves the host.
// 2. Provenance. Every write must carry the session it came from — sessionId "kimi-<Kimi session
//    id>", the value the skill text names for this session (${KIMI_SESSION_ID}) — and a project tag.
//    A call without them is refused with the exact values to use; at most MAX_PROVENANCE_DENIALS
//    times per session, so a model that cannot comply is not locked out (the server's own defaults
//    then apply).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { HOME, curatorSessionId, deniedReason, deny, projectTail, readPayload, safeId } from './_lib.mjs'

const MAX_PROVENANCE_DENIALS = 2
// Kimi Code names the fields tool_name / tool_input (read from its program); the other names are kept for a host that differs
const TOOL_NAME_FIELDS = ['tool_name', 'toolName', 'name', 'tool']
const INPUT_FIELDS = ['tool_input', 'toolInput', 'input', 'arguments', 'args']
const toolName = (payload) => {
  for (const f of TOOL_NAME_FIELDS) if (typeof payload[f] === 'string') return payload[f]
  return ''
}
const toolInput = (payload) => {
  for (const f of INPUT_FIELDS) {
    const v = payload[f]
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) return v
    if (typeof v === 'string' && v.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(v)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
      } catch {
        /* not JSON */
      }
    }
  }
  return null
}
const log = (fields) => {
  try {
    mkdirSync(HOME, { recursive: true })
    appendFileSync(join(HOME, 'ingest-gate.jsonl'), JSON.stringify({ ts: Date.now(), host: 'kimi-code', ...fields }) + '\n')
  } catch {
    /* logging must never block a tool */
  }
}
/** This session's count of refusals for missing provenance after adding one, or null when the count cannot be kept. */
function bumpDenials(sessionId) {
  const file = join(HOME, 'gate', `${safeId(sessionId)}.json`)
  try {
    const n = existsSync(file) ? Number(JSON.parse(readFileSync(file, 'utf8')).n ?? 0) || 0 : 0
    mkdirSync(join(HOME, 'gate'), { recursive: true })
    writeFileSync(file, JSON.stringify({ n: n + 1, ts: Date.now() }))
    return n + 1
  } catch {
    return null // the count cannot be kept: never refuse for provenance, or a session could be locked out
  }
}

try {
  const payload = (await readPayload(5000)) ?? {}
  const input = toolInput(payload)
  if (!/ingest_assertions/.test(toolName(payload)) || !Array.isArray(input?.assertions) || input.assertions.length === 0) process.exit(0) // another tool, or an ingest with nothing to store
  const sessionId = payload.session_id ?? 'unknown'
  const excluded = deniedReason(payload.cwd)
  if (excluded) {
    log({ hook: 'PreToolUse', session_id: safeId(sessionId), denied: 'privacy', assertions: input.assertions.length })
    deny(`curator: ${excluded}. Nothing from this workspace is stored as memory.`)
  } else {
    const expected = curatorSessionId(sessionId)
    const tail = projectTail(payload.cwd)
    const hasProject = typeof input.project === 'string' && input.project.trim() !== ''
    if (input.sessionId === expected && hasProject) {
      log({ hook: 'PreToolUse', session_id: safeId(sessionId), denied: false, provenance: 'ok', assertions: input.assertions.length })
    } else {
      // refuse with the values to use, at most MAX_PROVENANCE_DENIALS times in this session
      const denials = bumpDenials(sessionId)
      if (denials !== null && denials <= MAX_PROVENANCE_DENIALS) {
        log({ hook: 'PreToolUse', session_id: safeId(sessionId), denied: 'provenance', hadSession: typeof input.sessionId === 'string', hadProject: hasProject, denials, assertions: input.assertions.length })
        deny(`curator: a write must say which session it comes from. Call curator_ingest_assertions again with the same assertions and add sessionId "${expected}" and project "${tail}" (the workspace folder name).`)
      } else {
        log({ hook: 'PreToolUse', session_id: safeId(sessionId), denied: false, provenance: 'missing', passed: denials === null ? 'count unavailable' : 'cap', assertions: input.assertions.length })
      }
    }
  }
} catch {
  /* fail-open for a broken hook: the privacy rule is enforced again by the server's own gate on what it is given */
} finally {
  process.exit(0)
}
