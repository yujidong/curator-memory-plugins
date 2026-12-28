# curator — Kimi Code plugin (v0.2.1)

Kimi Code packaging of the **curator** cross-session memory system. The source
tree is a thin host layer: three hook scripts, one skill and a manifest. The
installer copies the selected ZCode MCP server and compiled core into the
installed package, so the installed copy is self-contained and cannot drift
from the hooks shipped beside it. Nothing here modifies `plugin/src`,
`experiments/` or the ZCode integration.

What it gives a Kimi Code session:

| piece | Kimi Code mechanism | what it does |
|---|---|---|
| MCP server `curator` | `mcpServers` in `kimi.plugin.json` | the core's 9 tools, named `mcp__plugin-curator_curator__curator_<tool>` for the model (`search`, `ingest_assertions`, `repair`, `audit`, `revoke_content`, `revoke`, `tombstone`, `untombstone`, `status`); started through `mcp/launch.mjs` by Kimi Code's own script runtime, with a store of Kimi Code's own |
| skill `curator` | `skills/`, loaded at session start (`sessionStart`) | the model-facing usage policy: when to search, when to record, how to correct memory — and this session's curator session id |
| UserPromptSubmit hook | `hooks/user-prompt.mjs` | puts the memory block in front of the model with each prompt: what the store recalls for the prompt, plus the workspace digest; a line is given once per session |
| PostCompact hook | `hooks/after-compact.mjs` | forgets what the session was shown, so lines can be given again after a compaction |
| PreToolUse hook | `hooks/gate-ingest.mjs` (matcher `ingest_assertions`) | **privacy gate** (refuses the write tool in excluded workspaces) and **provenance gate** (refuses a write that does not say which session it comes from) |

## How Kimi Code talks to a plugin (read from its program)

Everything below was read from `kimi.exe` 0.29.1 on 2026-12-15, in both of its
hook engines — not from documentation. v0.1.0 of this plugin was written
against documented fields that the program does not have (`additionalContext`,
`updatedInput`) and would have put nothing in front of the model.

- A hook gets one JSON object on stdin: `{hook_event_name, session_id, cwd, …}`
  plus the event's fields in snake case — `prompt`, `is_steer`
  (UserPromptSubmit); `tool_name`, `tool_input`, `tool_call_id` (PreToolUse);
  `trigger`, `estimated_token_count` (PostCompact). `cwd` is always the
  session's working directory. There is no model name in the payload.
- A hook answers on stdout with exit code 0: one JSON object
  `{message?, hookSpecificOutput: {message?, permissionDecision: "deny",
  permissionDecisionReason}}`. Exit code 2 with a message on stderr also blocks.
- **UserPromptSubmit**: what the hook prints (its message, or its raw output)
  is put in front of the model as `<hook_result hook_event="UserPromptSubmit">`.
  The prompt waits for the hook. This is the only way a plugin adds context.
- **SessionStart** and **PostCompact**: the output is not used. (So there is no
  session-start hook here; the first prompt carries the digest.)
- **PreToolUse**: `permissionDecision: "deny"` refuses the call and the reason
  goes back to the model. A hook **cannot change a call's arguments**.
- A skill's text has `${KIMI_SESSION_ID}` and `${KIMI_SKILL_DIR}` expanded.
  `sessionStart.skill` is injected once per session (as
  `<plugin_session_start>`), which is how the model learns its session id.
- Hooks are run with `shell: true` from the plugin root: `node` must be on the
  PATH. An MCP server with command `node` is run by Kimi Code's own runtime
  (`kimi.exe __plugin_run_node <entry>`; Node 24.15 on this machine, where the
  core's `node:sqlite` store works).

## Where things live

- Store and logs: `~/.curator-kimi/` (`CURATOR_HOME`): `store.db`,
  `repair-backups/` (SQLite snapshots before confirmed `curator.repair` execution),
  `injections.jsonl` (one line per prompt: session, project, counts, and the
  ids of the lines given — never a prompt, never a line), `ingest-gate.jsonl`
  (every write call the gate saw: counts and flags), `gate/<session>.json`
  (how often a session was refused for missing provenance),
  `injected/<session>.json`, `hook-errors.log`. **Never the ZCode store
  (`~/.curator`) and never the dsh store.**

**The store stays local, the conversation does not.** A memory line injected
into a Kimi Code conversation is sent to the configured model provider with the
rest of the context. Each host therefore has its own store; do not point
`CURATOR_HOME` at a store shared with another host.
- Core: the directory holding `mcp/curator-server.mjs` and `vendor/curator-lib`.
  Resolution order: `CURATOR_CORE`, then `mcp/core.json` (the installer points
  this at the bundled `core/`; `scripts/point-core.mjs` can select another copy
  for development), then the sibling `../zcode-plugin` of this directory.

## Privacy gate (fail-closed)

The curator project's rule 4: student-data directories never become memory.
In this plugin that rule is enforced by the host, not by the model:

- A workspace whose path contains a directory segment named `IOT106`, `IOT215`
  (any spacing/case), `grades` or `budget` gets **no memory injected and
  cannot write memory** (the call is refused before it reaches the server).
- `CURATOR_DENY_CWD` adds patterns: a JSON array of regular expressions, each
  matched against one path segment. An unusable value closes the gate for
  every workspace.
- A hook payload without a working directory is treated as excluded.

The server's own gate (path denylist, content denylist, tombstones) still
applies on top of this.

## Provenance gate

Every write must carry the session it came from: `sessionId =
"kimi-<Kimi session id>"` (the skill names it for the session through
`${KIMI_SESSION_ID}`) and a `project` tag. A call without them is refused with
the exact values to use, so the model calls again with them. A session is
refused at most twice for this; then the call goes through and the server's
defaults apply — provenance is enforced, a session is never locked out. If the
refusal count cannot be kept, the call goes through.

## Install / update / remove

Kimi Code keeps local plugins in `<Kimi Code home>/plugins/managed/<id>/` and
lists them in `plugins/installed.json`. `scripts/install-kimi.mjs` does what
`/plugins install <this directory>` does — copies the directory there through a
staging folder and adds one record — and backs the registry up first:

```
node scripts/install-kimi.mjs --core=<core directory>  # e.g. ...\curator\integrations\zcode-plugin
node scripts/smoke-kimi.mjs                            # 41 checks, no model, throwaway store
node scripts/install-kimi.mjs --check                  # what is installed
node scripts/install-kimi.mjs --remove                 # undo (the store under ~/.curator-kimi is kept)
```

Then, inside Kimi Code: `/reload` (or a new session). To verify an installed
copy with its bundled core, run
`node scripts/smoke-kimi.mjs --plugin=<installed directory> --require-bundled-core`
(43 checks). The same can be done with `/plugins install <this directory>` and
`/plugins remove curator`.

## What is verified, and what is not

- **Verified for v0.2.1 (2026-12-29):** natural-language prompt hooks use the
  shared fallback recall and pass the workspace project; the MCP search accepts
  the same optional `project`; the installed package contains its complete core.
  Source smoke: 41/41. A temporary installed copy with no source-core dependency:
  43/43, including real MCP ingest/search and hook injection. A separate
  online-update regression installs while a process occupies the managed
  directory and verifies that the previous copy is backed up.
- **Verified in a real Kimi Code session** (2026-12-15, CLI 0.29.1,
  `kimi -p`, three prompts in the `curator-smoke` workspace, model
  Kimi's own): the plugin loads; the model lists all 8 tools with the names
  above; the UserPromptSubmit hook fires with the real payload (one log line
  per prompt, project label `curator-smoke`, no hook error); the skill's
  session id reaches the model (`kimi-session_…`); a write that carries the
  session id and a project passes the gate and is stored (`accepted=1`,
  `session=kimi-session_…`); the next prompt gets the `[curator memory]` block
  with that line, source mark and all.
- **Verified without a model** (`scripts/smoke-kimi.mjs`, 41/41 against two
  core directories; `kimi.exe __plugin_run_node` starting the installed copy):
  the memory block as plain text, no repeats, a new session, a compaction; the
  gate in every branch — excluded workspace, extension pattern, unusable
  extension, no working directory, missing and wrong session id, the
  refusal cap; the server's 8 tools.
- **Not verified**: the two refusals in a real session (an excluded workspace;
  a write without provenance — only in the smoke test); PostCompact in a real
  session; the desktop app (it shares the registry; it was not reloaded while
  this was checked); subagents (they get no memory block); how the 512-token
  block behaves once the store holds many facts of one project.
- Known beside this plugin: `kimi doctor` reports `config.toml:
  experimental.desktop: expected boolean, received object` — that was there
  before the install and is not touched.

## Layout

```
kimi-plugin/
  kimi.plugin.json          manifest (name "curator"): skills, sessionStart, hooks, one MCP server
  hooks/_lib.mjs            shared: paths, the privacy gate, stdin, how to answer the host
  hooks/user-prompt.mjs     UserPromptSubmit: recall for the prompt + the workspace digest
  hooks/after-compact.mjs   PostCompact: clear the session's injected list
  hooks/gate-ingest.mjs     PreToolUse: privacy gate + provenance gate on the write tool
  mcp/launch.mjs            starts the core's server with curator's own store location
  mcp/core.json             (machine-local, not committed) where the core lives
  skills/curator/SKILL.md   usage policy for the model
  scripts/point-core.mjs    record the core directory
  scripts/smoke-kimi.mjs    end-to-end check without a model
  scripts/install-kimi.mjs  install / update / check / remove, as /plugins does
```
