// session-start.mjs — MiniMax Code SessionStart hook: the session's first curator memory block.
//
// stdin : {hook_event_name: "SessionStart", session_id, cwd, source?, model?, ...}
// stdout: {"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": "<memory block>"}}
//         or nothing; exit 0 always
//
// The block is the plugin core's own digest for this workspace (see openReader in _lib.mjs).
// Read-only: the hook opens the store, reads, closes. The privacy gate comes first: an excluded
// workspace gets no memory at all and is not written into the session index.
//
// `source` says what became of the conversation (MiniMax's hook reference): after `clear` or
// `compact` the lines given earlier are no longer in front of the model, so the record of what
// this session was given starts over; after `resume` the context is still there and only what is
// new is added. Whatever is given here is recorded as seen, so the first prompt does not repeat it.
import {
  deadline,
  deniedReason,
  emit,
  forgetSeen,
  HOOK_DEADLINE_MS,
  injections,
  markSeen,
  noteError,
  noteSession,
  openReader,
  projectTail,
  readPayload,
  safeId,
  seenIds,
} from './_lib.mjs'

const HINT =
  '\n(curator memory: top established facts above, with source marks; entries marked ·stale have not been re-confirmed in 14+ days. ' +
  'If any line is WRONG, say so — it can be precisely revoked. To record a durable fact from this turn, or to search further, ' +
  'load the curator skill (curator:curator).)'

const timer = deadline(HOOK_DEADLINE_MS)
try {
  const payload = (await readPayload(4000)) ?? {}
  const sessionId = payload.session_id ?? 'unknown'
  const source = typeof payload.source === 'string' ? payload.source.slice(0, 32) : ''
  // the payload may name the session's model: kept with the session, so every injection and every
  // write can be attributed to host and model (names only)
  const model = typeof payload.model === 'string' && payload.model.trim() !== '' ? payload.model.trim().slice(0, 80) : null
  const excluded = deniedReason(payload.cwd)
  if (excluded) {
    forgetSeen(sessionId)
    injections({ hook: 'SessionStart', session_id: safeId(sessionId), model, source, excluded: true })
  } else {
    noteSession(sessionId, { model, project: projectTail(payload.cwd) })
    if (source === 'clear' || source === 'compact') forgetSeen(sessionId)
    const reader = await openReader(payload.cwd)
    if (reader) {
      try {
        const seen = seenIds(sessionId)
        const candidates = reader.digest(10).filter((a) => a.status === 'active' && !seen.has(a.id))
        const shown = []
        const block = reader.render(candidates, (id) => shown.push(id))
        if (shown.length > 0) {
          emit('SessionStart', { additionalContext: block + HINT })
          markSeen(sessionId, shown)
          injections({ hook: 'SessionStart', session_id: safeId(sessionId), model, source, project: projectTail(payload.cwd), n: shown.length, chars: block.length, ids: shown })
        }
      } finally {
        reader.close()
      }
    }
  }
} catch (error) {
  noteError('session-start')(error)
} finally {
  clearTimeout(timer)
  process.exit(0)
}
