// after-compact.mjs — MiniMax Code PostCompact hook: forget what this session was shown.
//
// stdin : {hook_event_name: "PostCompact", session_id, cwd, trigger, ...}; drained
// stdout: nothing (PostCompact is an observation event); exit 0 always
//
// The UserPromptSubmit hook does not repeat a line it has already put into the session (the list
// is $CURATOR_HOME/injected/<session>.json). A compaction replaces the earlier turns by a summary,
// so those lines are no longer in front of the model: delete the list and they can be given again.
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { HOME, readPayload, safeId } from './_lib.mjs'

try {
  const payload = (await readPayload(3000)) ?? {}
  const file = join(HOME, 'injected', `${safeId(payload.session_id ?? 'unknown')}.json`)
  if (existsSync(file)) rmSync(file, { force: true })
} catch {
  /* fail-open by design */
} finally {
  process.exit(0)
}
