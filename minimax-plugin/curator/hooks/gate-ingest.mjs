// gate-ingest.mjs — MiniMax Code PreToolUse hook on curator's write tool.
//
// stdin : {hook_event_name: "PreToolUse", session_id, cwd, tool_name, tool_input, tool_use_id, ...}
// stdout: {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
//           "permissionDecisionReason": "..."}} when the workspace is excluded from memory collection
//         — the call is blocked before it reaches the server;
//         {"hookSpecificOutput": {"hookEventName": "PreToolUse", "updatedInput": {...}}} otherwise —
//         the same call with the provenance fields the host knows better than the model:
//         sessionId = "minimax-<MiniMax Code session id>" and, unless the model gave one, project =
//         the working directory's name;
//         nothing when the call is not an ingest; exit 0 always (a failing hook must not block a tool).
//
// The privacy gate (see _lib.mjs) is the hard part of the rule "some workspaces never become
// memory": the model cannot talk the server into a write from an excluded workspace, because the
// call never leaves the host. The stamp is the other half: mcp/launch.mjs refuses any write that
// does not carry it, so a hook that silently stopped matching would stop collection, not the gate.
import { deadline, deniedReason, emit, gateLog, projectTail, readPayload, safeId, SESSION_PREFIX, sessionInfo } from './_lib.mjs'

// the tool name as the model sees it, e.g. mcp__curator__curator_ingest_assertions (the server's
// name, then the core's tool name); only the core's part is matched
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

const timer = deadline(5500)
try {
  const payload = (await readPayload(3000)) ?? {}
  const input = toolInput(payload)
  const isIngest = /ingest_assertions$/.test(toolName(payload)) && Array.isArray(input?.assertions)
  if (!isIngest) process.exit(0) // another tool, or an ingest with nothing to store
  const sessionId = payload.session_id ?? 'unknown'
  // the model is named at session start, not on a tool call: read it back from the session index
  const model =
    typeof payload.model === 'string' && payload.model.trim() !== ''
      ? payload.model.trim().slice(0, 80)
      : (sessionInfo(sessionId)?.model ?? null)
  const excluded = deniedReason(payload.cwd)
  if (excluded) {
    gateLog({ hook: 'PreToolUse', session_id: safeId(sessionId), model, denied: true, assertions: input.assertions.length })
    emit('PreToolUse', { permissionDecision: 'deny', permissionDecisionReason: `curator: ${excluded}. Nothing from this workspace is stored as memory.` })
  } else {
    // provenance: the host's session id, so evidence can be joined with MiniMax Code's own session records
    const updatedInput = { ...input, sessionId: `${SESSION_PREFIX}${sessionId}` }
    if (typeof updatedInput.project !== 'string' || updatedInput.project.trim() === '') {
      const tail = projectTail(payload.cwd)
      if (/^[\w.-]{1,60}$/.test(tail)) updatedInput.project = tail
    }
    gateLog({ hook: 'PreToolUse', session_id: safeId(sessionId), model, denied: false, assertions: input.assertions.length, tagged: updatedInput.project ?? null })
    emit('PreToolUse', { updatedInput })
  }
} catch {
  /* fail-open by design: the launcher still refuses a write without the host's stamp */
} finally {
  clearTimeout(timer)
  process.exit(0)
}
