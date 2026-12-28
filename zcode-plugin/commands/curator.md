---
description: Operator command for the curator memory (/curator status|search|extract|audit|revoke|tombstone|untombstone)
---

# /curator — curator memory operator console

You are operating the curator cross-session memory (MCP server `curator`, all
local: store at `~/.curator/store.db`). Parse the user's subcommand and call the
matching MCP tool. Governance actions (revoke / tombstone / untombstone) are
**destructive**: always show the user what will be affected (run the audit
first when the subject is ambiguous) and get explicit confirmation before
calling the tool. Never perform them silently.

## Subcommands

- `/curator status` → call `curator.status`. Report engine + NLI mode (lite /
  sidecar / degraded), assertion counts by status, tombstones, inbox drain
  state. This is also the first diagnostic step for any curator problem.

- `/curator search <query>` → call `curator.search` with `{query}` (optionally
  `k`). Present the memory block exactly as returned, keeping provenance marks
  (`session#seq`); if conflicting-record footnotes are present, show both sides
  and note which is primary and why (status/score from the detail lines).

- `/curator extract` → run the **extraction protocol** (curator skill,
  "When to record assertions") over this session NOW: scan the conversation for
  durable facts — user-stated preferences/constraints, project facts you
  discovered, corrections of earlier beliefs — and send them in ONE
  `curator.ingest_assertions` call (1–8 assertions; `s`/`p`/`o`/`text` field
  rules and length caps per the skill; `confidence` 0.5 for anything
  uncertain; `sessionId` = this session if you know a stable id). Report the
  tool's accepted / rejected / dups summary to the user. Do NOT invent facts
  to fill the batch, do NOT re-send assertions already accepted, and do not
  extract boilerplate or code diffs (extract conclusions only). If nothing
  durable was established, say so and call nothing. This is also the ONLY
  sanctioned extraction path when `curator.status` reports
  `extract: mode=manual`.

- `/curator audit <subject>` → call `curator.audit` with `{subject}`. Summarize
  the evidence chain: where each assertion came from (session refs, timestamps,
  quotes), contradiction/supersession links, tombstones and revoke records.

- `/curator revoke <content>` → content-based revocation, two-step: call
  `curator.revoke_content` with `{query: <content>}` (dry-run, the default) and
  present the returned plan to the user in ONE compact message — what will be
  revoked, its sources, what gets suppressed / restored. Only on the user's
  explicit confirmation call with `{query, confirm: true, dryRun: false}` and
  report the result. v0.4 semantics: removal is ASSERTION-SCOPED (only matched
  assertions' evidence entries are removed — assertions sharing their
  session/turn survive); the plan is value-anchored on WHOLE literals
  ("5/10", "8081", quoted phrases — never digit subsets); weak matches sit in
  a "related" section that is not revoked by default; a query with no
  value-like literal auto-revokes NOTHING (say so and ask for the exact
  stale value); plans with more than maxMatches (25) auto-revokes ABORT —
  narrow the query, or pass `allowOverMax: true` only on explicit user intent.
  Never skip the confirmation step. Use this whenever the user describes WHAT
  to forget ("forget the 8081 thing"), not where it came from. If the user
  explicitly names a session id (with optional turns), the raw whole-turn path
  remains: confirm, then call `curator.revoke` with `{sessionId}`; `turns` may
  be a single turn number or `A-B` (send as integer or `[A, B]`). Omitted
  turns = revoke the whole session's contributions. Do not revoke for simple
  updates ("X changed to Y") — supersession handles those; revocation is for
  bad sources.

- `/curator tombstone <literal>` → confirm with the user ("content will be
  refused on re-ingest from now on; existing evidence is not purged"), then
  call `curator.tombstone` with `{literal, reason}`. Report the derived keys
  and matched assertions.

- `/curator untombstone <key>` → confirm, then call `curator.untombstone` with
  `{key}` (exact key or `prefix*`). Report removed keys.

## Rules

1. If the `curator` MCP tools are not available, say so and point at the
   plugin README troubleshooting section (diagnosing-mcp skill) — do not
   pretend memory state.
2. Always surface provenance when quoting memory; never strip `session#seq`.
3. If a search returns nothing in lite mode, retry once with distinctive
   keywords before concluding the memory is empty (keyword-shaped recall).
4. Governance actions: propose → confirm → act → report. No exceptions.
