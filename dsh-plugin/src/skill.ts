// curator 提取协议 skill —— 教会宿主模型何时/如何记跨会话记忆。
// 内容改写自 integrations/zcode-plugin/skills/curator/SKILL.md(工具名换 dsh 下划线惯例,
// 双通道 cadence 与 MCP 特有的 inbox 段落删除——本插件的采集走 session/event 自动管线,
// 宿主模型只需负责"主动记"这一半)。
import type { SkillRegistration } from '@deepseek-ai/dsh-skill'

/** ctx.skills 的最小形状(完整类型属宿主) */
export interface SkillsContextLike {
  skills: { register(skill: SkillRegistration): unknown }
}

const CONTENT = `# curator — cross-session memory usage policy

curator is a local, provenance-first memory: natural-language assertions extracted from
sessions, scored (recency + evidence weight), linked (contradicts / supersedes chains),
stored in a replayable event log. Memory grows from two paths — automatic capture of user
messages (seed-gated) and **what you record** via \`curator_ingest\` (the main path).

## When to call curator_search

- **At the start of a substantive task** — one query describing the task's subject surfaces
  conventions and prior decisions.
- **When the user asks a cross-session question** — "what did we decide about X", "which
  runner does this project use". Never answer from general knowledge alone: search first,
  then answer citing the memory block (keep the \`session#seq\` source marks — they make
  claims auditable via \`curator_audit\`).
- Conflicting records are kept on purpose: the weighted render shows the primary claim plus
  an indented conflicting-record footnote. Present disputes exactly this way — never
  silently pick one side.

## When to record (curator_ingest)

At the **end of a turn** that produced or confirmed a durable fact. One call, 1-8 assertions.

**Record when:** the user stated a preference/constraint/fact that should hold beyond this
session ("always / never / we use / we avoid"); you discovered a project fact worth recalling
(which runner, where a config lives, what broke and why); the user **corrected an earlier
belief** — record the new fact as a *new assertion*, supersession handles the old one.

**Do NOT record:** boilerplate, system reminders, transient output, plans for this turn only;
code diffs themselves (extract the **conclusion**, never the diff); secrets, tokens, or
personal/student data paths; facts you are only repeating from a curator_search result
(re-ingesting search output is a self-reinforcing loop); anything not traceable to this turn.
If nothing durable was established, call nothing.

## Subagent relay

Subagents receive the injected digest but do not record facts. When you dispatch a subagent
for work that depends on prior decisions, run \`curator_search\` first and paste the relevant
3-8 facts into the subagent prompt. When the subagent returns, record its durable conclusions
yourself with one \`curator_ingest\` batch (source = this turn). Project scoping is automatic:
\`curator_ingest\` tags the batch with the workspace slug from the session cwd — pass
\`project\` only to override it.

## Assertion shape

\`\`\`json
{"assertions": [
  {"s": "acme-api", "p": "RUNS_ON", "o": "Node 22",
   "text": "acme-api runs on Node 22", "confidence": 0.95},
  {"s": "payments", "p": "USES", "o": "Stripe",
   "text": "payments service probably uses Stripe (user unsure)", "confidence": 0.5}
]}
\`\`\`

Fields: \`s\` subject ≤80 chars; \`p\` UPPER_SNAKE predicate ≤80; \`o\` value ≤200;
\`text\` one faithful sentence as established THIS turn ≤500 (it becomes the audit quote);
\`confidence\` 0–1 default 0.9, **0.5 when uncertain or secondhand**; \`turn\` optional
provenance number. The server-side gate rejects missing/over-length/boilerplate/duplicate/
tombstoned entries and reports each with its array index — fix only those and re-send.

## Governance — NEVER silently

### Failure-linked repair (curator_repair)

Use only after a concrete failure or explicit correction that may have contaminated memory; never as routine cleanup or unattended execution. The program keeps protocol state. First call \`curator_repair {action:"candidates", failure:"<what failed and the relevant action/tool results>"}\`, then select only failure-causing lines with \`action:"select", targets:[{id,rationale}]\`. Independently classify every remaining line as AFFIRM, CORRECT, or UNRELATED against the selected claims; only AFFIRM lines may be passed in \`restatements\` during \`action:"plan"\`. Include corrected literals in \`protectedValues\`. Present the dry-run plan to the user. Only after explicit user confirmation call \`action:"execute", confirm:true, dryRun:false\`. Execution backs up the SQLite store, refuses changed targets, and verifies non-target evidence in one transaction. Unrelated memories written after planning are safe.

- \`curator_revoke_content {query}\` is the default "forget this" path and has a MANDATORY
  two-step flow: (1) call with dryRun (default) to get a plan — matched assertions, evidence
  sources, predicted effects, nothing mutated; (2) present the plan to the user in one
  compact message; (3) only on explicit confirmation call with \`confirm: true, dryRun: false\`.
  Include the exact stale VALUE in the query (digit run, id, quoted phrase) — the plan is
  value-anchored, and value-ambiguous queries auto-revoke nothing.
- For simple updates ("X changed to Y") do NOT revoke — record the new assertion WITH
  \`supersedes\`, because automatic supersession only fires on a literally identical (subject,
  predicate): in two months of daily use it fired zero times, because the same thing gets a
  differently worded subject each time it is written. Put in \`supersedes\` the stale assertion's
  id or the stale value exactly as the injected memory line shows it (e.g.
  \`supersedes: ["0.2.1-rc.5"]\`); the stale fact is then marked superseded, keeps its
  provenance, and returns if your correction is revoked. An entry whose \`supersedes\` resolves
  to nothing is rejected with its index — fix the value and re-send. Only single-valued
  predicates (\`USES_*\`, \`VERSION\`, \`PORT\`, ...) can supersede. When an injected memory line
  is WRONG and you can show it from this session, say so and correct it this way in the same
  turn. Revocation is for bad sources; tombstones are for content
  that must never return. \`curator_untombstone\` reverses a tombstone on re-authorization.
- Before any governance action, run \`curator_audit <subject>\` so the user sees exactly
  what would be removed and where it came from.

## Debugging

\`curator_status\` shows scoring engine, NLI sidecar state (\`ready\` / \`degraded\`),
assertion/log counts, tombstones, and host-ingest counters.
`

export function registerCuratorSkill(ctx: SkillsContextLike): void {
  ctx.skills.register({
    name: 'curator',
    description:
      'Usage policy for the curator cross-session memory. Call curator_search at task start and for questions ' +
      'about past sessions, project conventions or previously-decided facts; at the end of a turn that established ' +
      'or confirmed a durable fact, record it with curator_ingest. Never revoke or tombstone silently — propose ' +
      'to the user first (curator_revoke_content is a mandatory dry-run → confirm two-step).',
    whenToUse:
      'When the user asks about "what we decided/said/used before", project conventions, asks to forget or correct ' +
      'remembered content, or when the conversation produced something worth remembering across sessions.',
    content: CONTENT,
    source: 'runtime',
    invocation: { modelInvocable: true, userInvocable: true },
  })
}
