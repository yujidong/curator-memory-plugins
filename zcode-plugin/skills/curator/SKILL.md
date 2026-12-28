---
name: curator
description: Usage policy for the curator cross-session memory (MCP server "curator"). Call curator.search at task start and for questions about past sessions, projects, conventions or previously-decided facts; render disputes with provenance. At the end of a turn that established or confirmed a durable fact (user preference, constraint, project convention, correction of an earlier belief), record it with curator.ingest_assertions. Never revoke or tombstone silently — propose to the user first. Use when the user asks about "what we decided/said/used before", project conventions, asks to forget/correct remembered content, or when the conversation produced something worth remembering.
---

# curator — cross-session memory usage policy

curator is a local, provenance-first memory: natural-language assertions
extracted from past sessions, scored (recency + evidence weight), linked
(contradicts / supersedes chains), and stored in a replayable event log at
`~/.curator/store.db`. Memory grows from two ingest paths — hook events
(user prompts, seed-gated) and **what you record** via
`curator.ingest_assertions` (host-model extraction, the main path). Everything
stays on this machine.

## When to call `curator.search`

- **At the start of a substantive task** — one query describing the task's subject
  (e.g. the repo, the project, the tool) surfaces conventions and prior decisions.
- **When the user asks a cross-session question** — "what did we decide about X",
  "which runner does this project use", "what was the deadline we set". Never
  answer these from general knowledge alone: search first, then answer citing
  the memory block.
- Pass the current working directory's folder name as `project`; it breaks
  equal-coverage ties toward this workspace without hiding cross-project facts.
- Keep queries short and content-bearing. In lite mode (`CURATOR_NLI=off`, the
  default) recall is whole-phrase trigram FTS plus a model-free content-word OR
  fallback over assertion text AND the s/p/o core fields (v0.4) — natural
  questions and core-field words (an id or object value like "停掉的进程")
  recall without the sidecar. A distinctive keyword remains the most precise
  probe; with the NLI reranker enabled, natural questions rank better still.

## How to present results (dual retention + provenance)

- The block renders each assertion with a confidence band and a **source mark**
  (`session-prefix#seq`). Always keep the source mark when quoting a memory —
  it is what makes a claim auditable (`curator.audit <subject>` shows the full
  evidence chain with quotes and timestamps).
- **Conflicting records**: curator keeps both sides. The weighted render shows
  the higher-confidence claim as the primary line and the loser as an indented
  `[⚠ conflicting record ...]` footnote. Present disputes exactly this way:
  primary + footnote, never silently pick one side, and mention the status
  (`active` / `superseded`) from the detail lines when it differs.
- If the block contains a stale or wrong claim, say so and offer the governance
  actions below — do not quietly work around it.

## When to record assertions (`curator.ingest_assertions`)

At the **end of a turn** that produced or confirmed a durable fact, record it.
This is the only way conversation becomes memory — the store cannot see the
session, only what you send. One call, 1–8 assertions.

**Record when (any of these happened this turn):**

- The user stated a preference, constraint, or fact that should hold beyond
  this session — tool choices, conventions, deadlines, environment quirks,
  "always / never / we use / we avoid" statements about their projects.
- You discovered a project fact worth recalling later — which runner a repo
  uses, where a config lives, what broke and why, how a system is deployed.
- The user **corrected an earlier belief** ("actually we migrated to X").
  Record the new fact as a *new assertion* — do not try to edit or delete the
  old one; contradiction and supersession handling is the store's job.

**Do NOT record:**

- Boilerplate, system reminders, transient output, or plans for this turn only.
- Code diffs themselves — extract the **conclusion** ("this repo uses pnpm;
  tests run via `node --test`"), never the diff.
- Secrets, tokens, or personal/student data paths.
- Facts you are only repeating from a `curator.search` result you just read —
  re-ingesting search output is a self-reinforcing loop.
- Anything you cannot trace to something actually said or observed this turn.
  If nothing durable was established, call nothing — extraction is not owed
  every turn.

## How to write good assertions

One `curator.ingest_assertions` call; `assertions` is an array of:

| field     | meaning                                                            |
|-----------|--------------------------------------------------------------------|
| `s`       | subject — the entity the claim is about, ≤80 chars (`acme-api`)    |
| `p`       | predicate — UPPER_SNAKE relation, ≤80 chars (`RUNS_ON`, `AVOIDS`) |
| `o`       | value — ≤200 chars (`Node 22`)                                     |
| `text`    | one faithful sentence as established THIS turn, ≤500 chars         |
| `confidence` | 0–1, default 0.9; **0.5** when uncertain or secondhand          |
| `turn`    | optional turn number for provenance                                |

Rules: never fabricate; keep `text` faithful to what was actually said (it
becomes the audit quote); keep triples minimal and reusable; prefer few
precise assertions over many vague ones.

**Project tag (v0.6)**: pass `project` (top-level, the BASENAME of the working
directory — e.g. `curator`, `paper-persistent-worlds`) on every call that is
about the current workspace. It scopes session-start injections to this
project (exact match beats word matching). Omit only for machine-global facts
(hardware, OS, network).

**Predicate cardinality (F11 convention)**: the store enforces —
- `HAS_*` predicates (HAS_FINDING, HAS_FIX, HAS_RESULT, HAS_CONVENTION…)
  **accumulate history**: every finding/fix/result is a true value; new ones
  never supersede old ones.
- Value predicates (`USES_*`, `PORT`, `VERSION`, `RUNS_ON`, `AVOIDS`) hold
  **one current truth**: same `s`+`p` with a new `o` is how corrections
  supersede the old value.
Pick the prefix to match the semantics: an event history → `HAS_*`; a current
setting → a value predicate.

Example — the user just said "we run acme-api on Node 22, tests with
node --test not jest, and I think the payments service uses Stripe but I'm
not sure":

```json
{"project": "acme", "assertions": [
  {"s": "acme-api", "p": "RUNS_ON", "o": "Node 22",
   "text": "acme-api runs on Node 22", "confidence": 0.95},
  {"s": "acme-api", "p": "USES_TEST_RUNNER", "o": "node --test",
   "text": "acme-api tests with node --test, not jest", "confidence": 0.9},
  {"s": "payments", "p": "USES", "o": "Stripe",
   "text": "payments service probably uses Stripe (user unsure)", "confidence": 0.5}
]}
```

The tool validates server-side and returns
`{accepted, rejected: [{index, reason}], dups}`. If entries were rejected
(missing field, over-length, boilerplate, duplicate, tombstoned), fix only
those and re-send them; `index` is the position in your array. Near-duplicates
of recently ingested text are skipped automatically — never re-send an
assertion you already got an `ok` for.

**Cadence**: self-scheduled by default (`CURATOR_EXTRACT=skill`). Check
`curator.status` once per session: if it reports `extract: mode=manual`, do
NOT self-schedule — record only when the user invokes `/curator extract`.

## Governance: revoke / tombstone — NEVER silently

### Failure-linked repair — `curator.repair`

Use this only after a concrete failure or an explicit correction that may have contaminated memory. Do not run it as routine cleanup and never let it execute automatically. The program keeps the protocol state; you make only the two semantic judgments:

1. `curator.repair {action: "candidates", failure: "<what failed and the relevant action/tool results>", project: "<workspace basename>"}`. Read the returned active memory lines and choose only those that caused the failure.
2. Call `action: "select"` with the returned `repairId` and `targets: [{id, rationale}]`. Then independently classify every remaining line against the selected claims: **AFFIRM** (states or assumes the claim as true), **CORRECT** (rejects, warns about, or replaces it), or **UNRELATED**. A topic match is not AFFIRM.
3. Call `action: "plan"` with only the AFFIRM lines in `restatements: [{id, affirmsTargetId, rationale}]`. Put any corrected literal in `protectedValues`. Present the resulting dry-run plan to the user in one compact message.
4. Only after explicit user confirmation, call `action: "execute"` with `confirm: true, dryRun: false`. Execution writes a SQLite backup, refuses changed targets, and verifies non-target evidence in one transaction. The result reports the backup path.

If a target changed or a value is protected, revise the selection instead of forcing execution. Unrelated memories written after the plan are safe and do not require restarting.

### Revoking by content — `curator.revoke_content` (the default path)

Users revoke by WHAT they want forgotten ("forget the 8081 thing"), never by
session id. `curator.revoke_content {query}` chains content matching →
provenance expansion → revoke + tombstone, in a **mandatory two-step flow**:

1. Call with just `{query}` (`dryRun` defaults to true). The tool returns a
   **plan** and mutates nothing: matched assertions (with cores), the exact
   sessions/turns their evidence came from, the affected-assertion count, and
   the predicted per-assertion effect — which become `revoked` (suppressed),
   which superseded losers get **restored**, which are merely re-aggregated.
   Collateral (other assertions sharing a revoked turn) is listed, not hidden.
2. Present the plan to the user in **one compact message**: what will be
   revoked, from which sessions, what gets suppressed or restored.
3. Only on the user's **explicit confirmation** call
   `{query, confirm: true, dryRun: false}` and report the result.

The plan is **value-anchored**: value-like tokens in the query (digits, ids,
quoted literals) scope what is auto-revoked — assertions matched only on
subject words appear in a "related" section and are NOT revoked by default
(they likely carry a different, current value; pass `includeRelated: true`
only if the user means them too). Queries without any value-like token are
labeled "value-ambiguous" — surface that label so the user sees the risk.

Never skip step 2 — the tool itself rejects the shortcut calls
(`confirm=true, dryRun=true` and `dryRun=false` without `confirm=true`) for
exactly this reason.

**When NOT to revoke**: for simple updates ("X changed to Y") do NOT revoke —
record the new assertion and supersession handles the old one. Revocation is
for bad sources (wrong, contaminated, or content the user ordered forgotten).
Executing a confirmed `revoke_content` also places a tombstone on the query
literal + matched cores, so the content cannot be re-ingested afterwards.

### Memory-error corrections (assisted revocation, pass `actor: "correction"`)

The one update case that DOES revoke: the wrong claim **came from memory** —
the user is correcting something the memory block surfaced, something you
quoted from a `curator.search` result, or they explicitly say the memory is
wrong/stale ("你的记忆错了", "那个说法过时了", "it keeps saying X but that's
wrong"). Supersession is NOT reliable here: it only lands when the corrected
fact hits the same (s,p) slot, and wording drift usually misses — the stale
value keeps resurfacing. Protocol (user's correction = the operator signal;
you execute the plumbing, never the judgment):

1. Ingest the corrected fact as a new assertion (as always).
2. Run `curator.revoke_content {query: "<the STALE value or phrase>",
   actor: "correction"}` — dry-run by default; anchor the query on the stale
   value, not the corrected one.
3. Present the plan compactly (what gets revoked, from which sessions).
4. On the user's explicit confirmation execute with
   `{query, confirm: true, dryRun: false, actor: "correction"}`. If the plan
   matched nothing, record-new was enough — say so in one line and stop.

Never skip the dry-run/present step, and do not hunt for stale memories on
your own — this path triggers only when memory was actually the source of the
wrong claim in this session's context. The `actor` label marks these
revocations in the persisted reason so assisted and directly-ordered
revocations stay distinguishable in the data.

### The primitives (when you know the source or need finer control)

- `curator.revoke(sessionId, turns?)` removes the *evidence* a session contributed
  (assertions re-aggregate; emptied ones become `revoked`; suppressed losers revive).
  Assertions you recorded carry refs like `host-<date>#<n>` (or the sessionId you
  passed) — revoke targets those, so your ingest reports tell you what to revoke.
- `curator.tombstone(literal)` is deletion-as-policy for *content*: re-submitting
  that content is refused at ingest ever after — including via
  `curator.ingest_assertions`, which reports it as `tombstoned`.
- Only call these **after proposing them to the user and getting confirmation**
  ("this memory came from session X — revoke it?"). The correct primitive depends
  on intent: wrong-but-honest past statement → revoke its session; content that
  must never return (secret, doxx, retired id) → tombstone. `curator.untombstone`
  reverses the policy if the user re-authorizes the content.
- Before either, run `curator.audit <subject>` so the user sees exactly what
  would be removed and where it came from.

## Subagent relay (subagent sessions have no hooks)

SessionStart hooks do NOT fire for subagent sessions — they receive no memory
block and record nothing (exp-42 F10: measured 0/27). When you spawn a
subagent (Agent/Task tool) for substantive work, relay for it:

1. **Relay in**: before spawning, run one `curator.search {query}` on the
   task's subject and paste the top block (with source marks) into the
   subagent's prompt under a `[curator memory]` heading.
2. **Harvest out**: when the subagent returns durable conclusions (a verdict,
   a measured number, a discovered convention), record them via
   `curator.ingest_assertions` at turn end as facts you observed this turn —
   faithful to the subagent's finding, subject naming the project/topic.

Skip both for trivial lookups. This relay is the only memory path subagents
have until harness-level subagent hooks exist.

## Debugging

`curator.status` shows engine, NLI mode (lite vs sidecar vs degraded), extract
cadence (`skill` vs `manual`) with host-ingest counters, store counts,
tombstones and inbox drain state. If tools are missing entirely, see the
plugin README's troubleshooting section (diagnosing-mcp / diagnosing-hooks).
