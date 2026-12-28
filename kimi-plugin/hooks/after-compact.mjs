// after-compact.mjs — Kimi Code PostCompact hook: forget what this session was shown.
//
// stdin : the PostCompact payload ({hook_event_name, session_id, cwd, trigger, estimated_token_count}); drained
// stdout: nothing; exit 0 always (the host does not use this hook's output)
//
// The UserPromptSubmit hook does not repeat a line it has already put into the session (the list
// is $CURATOR_HOME/injected/<session>.json). A compaction replaces the earlier turns by a summary,
// so those lines are no longer in front of the model: delete the list and they can be given again.
import { forgetSeen, readPayload } from './_lib.mjs'

try {
  const payload = (await readPayload(5000)) ?? {}
  forgetSeen(payload.session_id ?? 'unknown')
} catch {
  /* fail-open by design */
} finally {
  process.exit(0)
}
