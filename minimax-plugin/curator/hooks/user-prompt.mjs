// user-prompt.mjs — MiniMax Code UserPromptSubmit hook: the curator block for this prompt.
//
// stdin : {hook_event_name: "UserPromptSubmit", session_id, cwd, prompt, ...}
// stdout: {"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": "<memory block>"}}
//         or nothing; exit 0 always
//
// Two sources, the way the plugin core builds its block: shared phrase/fallback recall for the
// prompt text, then the workspace digest. A line the session has already been
// given is not repeated (the list of injected ids lives under $CURATOR_HOME/injected/<session>;
// the PostCompact hook clears it, because after a compaction the earlier lines are gone). So the
// first prompt of a session usually adds nothing — the SessionStart hook already carried the
// digest — and later prompts add what is new for the question. Read-only. Privacy gate first.
import {
  deadline,
  deniedReason,
  emit,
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
  '\n(curator memory: lines above are cross-session facts with source marks. If any line is WRONG, say so — it can be precisely revoked. ' +
  'Search curator for more (skill curator:curator); record durable facts at turn end.)'

// `prompt` is the documented field; the others are kept so a renamed field does not silence recall
const PROMPT_FIELDS = ['prompt', 'prompt_text', 'promptText', 'text', 'message', 'input', 'content']
const promptOf = (payload) => {
  for (const f of PROMPT_FIELDS) if (typeof payload[f] === 'string' && payload[f].trim() !== '') return payload[f].trim().slice(0, 2000)
  return ''
}

const timer = deadline(HOOK_DEADLINE_MS)
try {
  const payload = (await readPayload(4000)) ?? {}
  const sessionId = payload.session_id ?? 'unknown'
  const excluded = deniedReason(payload.cwd)
  if (excluded) {
    injections({ hook: 'UserPromptSubmit', session_id: safeId(sessionId), excluded: true })
  } else {
    noteSession(sessionId, { project: projectTail(payload.cwd) })
    const reader = await openReader(payload.cwd)
    if (reader) {
      try {
        const prompt = promptOf(payload)
        let recalled = []
        try {
          recalled = prompt !== '' ? await reader.search(prompt) : []
        } catch {
          recalled = [] // a prompt the search cannot take is not an error worth showing
        }
        const seen = seenIds(sessionId)
        const recalledIds = new Set(recalled.map((a) => a.id))
        const candidates = [...recalled, ...reader.digest().filter((a) => !recalledIds.has(a.id))].filter((a) => a.status === 'active' && !seen.has(a.id))
        const shown = []
        const block = reader.render(candidates, (id) => shown.push(id))
        if (shown.length > 0) {
          emit('UserPromptSubmit', { additionalContext: block + HINT })
          markSeen(sessionId, shown)
          injections({ hook: 'UserPromptSubmit', session_id: safeId(sessionId), project: projectTail(payload.cwd), recalled: recalled.length, n: shown.length, chars: block.length, ids: shown })
        }
      } finally {
        reader.close()
      }
    }
  }
} catch (error) {
  noteError('user-prompt')(error)
} finally {
  clearTimeout(timer)
  process.exit(0)
}
