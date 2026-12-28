# curator — MiniMax Code plugin (v0.2.2)

MiniMax Code packaging of the **curator** cross-session memory system, as a
*local plugin*: the directory `curator/` here is copied to
`~/.minimax/plugins/curator/`, where MiniMax Code scans for local plugins and
enables what it finds. The source is a thin host layer: four hook scripts, one
skill, one MCP server declaration and a manifest. The installer also copies the
selected ZCode MCP server and compiled core into the installed package, so the
installed copy is self-contained. Nothing here modifies `plugin/src`,
`experiments/` or the ZCode integration.

What it gives a MiniMax Code conversation:

| piece | MiniMax Code mechanism | what it does |
|---|---|---|
| MCP server `curator` | `curator.mcp.json` (stdio, `node ./mcp/launch.mjs`) | the core's 9 tools (search, ingest_assertions, repair, audit, revoke, revoke_content, tombstone, untombstone, status), started through `mcp/launch.mjs` with a store of MiniMax Code's own |
| skill `curator` | `skills/curator/SKILL.md`, exposed as `curator:curator` | the model-facing usage policy: when to search, when to record, how to correct memory (not preloaded — the injected block names it when something is to be recorded) |
| SessionStart hook | `hooks/session-start.mjs` | puts the workspace digest in front of the model (`additionalContext`) |
| UserPromptSubmit hook | `hooks/user-prompt.mjs` | puts what the store recalls for the prompt (and what is new in the digest) in front of the model; a line is given once per session, once again after a compaction or a clear |
| PreToolUse hook | `hooks/gate-ingest.mjs` (matcher on the write tool's name) | **privacy gate** and provenance: blocks the write tool in excluded workspaces; otherwise rewrites the call with `sessionId = "minimax-<session id>"` and the workspace name as `project` |
| PostCompact hook | `hooks/after-compact.mjs` | forgets what the session was shown, so lines can be given again |
| launcher | `mcp/launch.mjs` | starts the core's server and refuses a write that does not carry the host stamp (the second half of the gate) |

## Where things live

- Store and logs: `~/.curator-minimax/` (`CURATOR_HOME`): `store.db`;
  `repair-backups/` (SQLite snapshots before confirmed `curator.repair` execution);
  `injections.jsonl` (what was put in front of which session: ids and counts);
  `ingest-gate.jsonl` (every write call the gate saw: counts and flags);
  `server-gate.jsonl` (server starts, refused writes); `sessions/<id>.json`
  (model name and project label per session — host/model attribution);
  `injected/<session>.json`; `hook-errors.log`; `backup/` (a copy replaced by
  `install.mjs --force`). **Never the ZCode store (`~/.curator`), never the dsh
  store, never the Kimi Code store.**
- Core: the directory holding `mcp/curator-server.mjs` and `vendor/curator-lib`.
  Resolution order: `CURATOR_CORE`, then `mcp/core.json` inside the package
  (the installer points this at the bundled `core/`; `scripts/point-core.mjs`
  can select another copy for development), then the sibling
  `zcode-plugin` of a repository checkout.

## Privacy gate (fail-closed, twice)

The curator project's rule 4: student-data directories never become memory.

1. **The host hook** (`gate-ingest.mjs`) denies the write tool when the
   workspace's path contains a directory segment named `IOT106`, `IOT215` (any
   spacing or case), `grades` or `budget`, when a `CURATOR_DENY_CWD` pattern
   (a JSON array of regular expressions, one per segment) matches, when that
   value is unusable, or when the payload has no working directory. The call
   never reaches the server. The read hooks give such a workspace nothing.
2. **The launcher** refuses any write whose `sessionId` does not start with
   `minimax-` — the stamp only the host hook puts there. If the hook ever
   stopped matching (the tool renamed, the hook disabled), collection stops
   with it and the model is told why, instead of writes going on unwatched.

The server's own gate (path denylist, content denylist, tombstones) still
applies on top. The core is started with its optional network features (NLI
sidecar, LLM conflict check) switched off; nothing in this plugin makes a
network request.

**The store stays local, the conversation does not.** MiniMax Code's model is a
cloud model: a memory line injected into a MiniMax Code conversation is sent to
MiniMax with the rest of the context. That is why this host has a store of its
own — only what was written in MiniMax Code sessions goes back into MiniMax
Code sessions. Do not point `CURATOR_HOME` at a shared store.

## Install / update / remove

```
node scripts/install.mjs --core=<core directory>  # e.g. ...\curator\integrations\zcode-plugin
node scripts/install.mjs --dry-run                # what it would write where
node scripts/smoke-minimax.mjs                    # 53 checks, no model, throwaway store
```

The data directory is `MINIMAX_DATA_DIR`, then `MAVIS_DATA_DIR`, then
`~/.minimax`; a profile's is `~/.minimax-<profile>` (`--data-dir`). The script
creates or replaces exactly one directory, `<data dir>/plugins/curator`, and
refuses to touch a directory there that is not a copy of this plugin. Update:
`node scripts/install.mjs --force` (the previous copy is kept under
`~/.curator-minimax/backup/`). Verify the installed, self-contained copy with
`node scripts/smoke-minimax.mjs --package=<installed directory> --require-bundled-core`
(53 checks). Remove: delete `<data dir>/plugins/curator`
(the store under `~/.curator-minimax/` is kept; delete that directory to
forget everything). MiniMax Code scans the plugins directory by itself; the
documentation says a restart is not needed, and that a change takes effect in
new conversations.

`CURATOR_DENY_CWD` is read by the hook commands from their own environment. To
extend the list of excluded directories for a machine, set it in the user's
environment (MiniMax Code passes the app's environment to hook commands —
assumed, not verified).

## What is verified, and what is not

- **Verified for v0.2.2 (2026-12-29):** CRLF checkouts pass static validation;
  v0.2.1 shared fallback recall and bundled-core installation remain covered. natural-language prompt hooks use the
  shared fallback recall and pass the workspace project; the MCP search accepts
  the same optional `project`; the installed package contains its complete core.
  Source checks: 161 static + 53 dynamic. A temporary installed copy with no
  source-core dependency: all static checks + 53 dynamic, including real MCP
  ingest/search, hook injection, and idempotent reinstallation.
- Verified (2026-12-14, Node 22.23.5, Windows; `scripts/smoke-minimax.mjs`):
  every hook run through the exact command `hooks/hooks.json` declares — under
  cmd.exe, PowerShell and sh, all three giving the same answers — with
  `PLUGIN_ROOT`, `PLUGIN_DATA` and `MINIMAX_PROJECT_DIR` set and the payload
  fields MiniMax Code documents (`session_id`, `cwd`, `source`, `model`,
  `prompt`, `tool_name`, `tool_input`); the gate in all its branches; the MCP
  server started as the manifest starts it, including the launcher's refusals;
  the installed copy from its installed location; two core directories (the
  live ZCode integration and this repository's). 53/53. The static package
  check (`scripts/validate-package.mjs`, 161 checks) follows MiniMax's own
  rules for local plugins.
- **Seen in the running app after the install (2026-12-14 13:21, from its own
  runtime log `~/.minimax/v2/observability/logs/runtime-*.log` and its
  name registry):** it connected the MCP server through the launcher (the core
  reported ready against the ZCode integration's library), registered the
  eight tools under `curator.<tool>`, and copied the package into its hook
  cache. At 13:37:16 — fifteen minutes later — it closed the connection
  (`[curator-mcp] stdin closed, exiting`, then `Closed MCP connection`). That
  is its normal idle shutdown, not a crash: its MCP connection pool drops a
  server that was not used for 15 minutes and checks once a minute (read
  from the app's bundled code), and connects a server again when a
  conversation needs its tools. A reconnect has not been observed yet.
- **Seen in a real conversation (2026-12-14 15:12 and 15:35): the SessionStart hook
  ran.** `~/.curator-minimax/sessions/<session id>.json` was written with the model
  name (`MiniMax-M4`) and the workspace's label, which is what the hook does with the
  payload's `session_id`, `model` and `cwd`; `hook-errors.log` was never created. The
  store was empty, so there was nothing to inject and no `injections.jsonl` line.
- **Not yet observed: UserPromptSubmit and PreToolUse firing in the app, and a
  write passing the gate** — they need a prompt and a write in a conversation
  started after the install. Look at `~/.curator-minimax/`: `injections.jsonl`
  shows what the read hooks put in front of the model, `ingest-gate.jsonl` shows
  the write gate saw a call, `hook-errors.log` should stay empty.
- **Not known: the exact name the model sees for the write tool.** The matcher
  lists the three plausible forms (`mcp__curator__curator_ingest_assertions`,
  the dotted form, the short form). If the runtime uses another one, writes
  are refused by the launcher with a message that says so — collection stops,
  the privacy gate does not weaken.
- **Not known: which shell the runtime uses for `commandWindows`** (the
  commands were run under cmd.exe, PowerShell and sh and behave the same), and
  whether hooks fire for subagents (the skill tells the model they do not).
- No per-model-call injection: the hooks fire once per user prompt, not before
  every model call as in dsh.

## Layout

```
minimax-plugin/
  curator/                       the package install.mjs copies (and MiniMax Code scans)
    .minimax-plugin/plugin.json  manifest: name "curator", MCP, skill, hooks
    curator.mcp.json             the MCP server (stdio: node ./mcp/launch.mjs)
    hooks/hooks.json             the four command hooks
    hooks/_lib.mjs               shared: paths, the privacy gate, session bookkeeping, the read path
    hooks/session-start.mjs      SessionStart: digest block, session index (model, project)
    hooks/user-prompt.mjs        UserPromptSubmit: recall for the prompt + new digest lines
    hooks/after-compact.mjs      PostCompact: clear the session's injected list
    hooks/gate-ingest.mjs        PreToolUse: privacy gate + provenance on the write tool
    mcp/launch.mjs               starts the core's server with curator's own store; refuses unstamped writes
    mcp/core.json                (machine-local, not committed) where the core lives
    skills/curator/SKILL.md      usage policy for the model
    icon.png, icon-dark.png      from MiniMax Code's bundled category icons (Productivity)
  scripts/point-core.mjs         record the core directory in curator/mcp/core.json
  scripts/validate-package.mjs   static check of a package directory
  scripts/smoke-minimax.mjs      end-to-end check without a model
  scripts/install.mjs            copy the package into MiniMax Code's plugins directory
```
