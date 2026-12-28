// user-prompt.mjs — Kimi Code UserPromptSubmit hook: the curator block for this prompt. This is
// the only hook through which Kimi Code lets a plugin put text in front of the model: what the
// hook prints is passed on as <hook_result hook_event="UserPromptSubmit">.
//
// stdin : the UserPromptSubmit payload ({hook_event_name, session_id, cwd, prompt, is_steer})
// stdout: the memory block as plain text, or nothing; exit 0 always
//
// Two sources, the way the plugin core builds its block: shared phrase/fallback recall for the
// prompt text, then the workspace digest. So the first prompt of a session carries
// the digest for this workspace, and later prompts add what is new for the question. A line the
// session has already been given is not repeated (the list of injected ids lives under
// $CURATOR_HOME/injected/<session>; the PostCompact hook clears it, because after a compaction
// the earlier lines are gone from the context). Read-only. Privacy gate first: an excluded
// workspace gets no memory at all.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { HOME, STORE_PATH, deniedReason, loadLib, markSeen, projectTail, readPayload, safeId, say, seenIds } from './_lib.mjs'

const HINT =
  '\n(curator memory: lines above are cross-session facts with source marks. If any line is WRONG, say so — it can be precisely revoked ' +
  '(curator revoke_content, anchored on the stale value). Search curator for more; record durable facts at turn end.)'

// Kimi Code names the field "prompt" (read from its program); the other names are kept for a host that differs
const PROMPT_FIELDS = ['prompt', 'prompt_text', 'promptText', 'text', 'message', 'input', 'content']
const promptOf = (payload) => {
  for (const f of PROMPT_FIELDS) if (typeof payload[f] === 'string' && payload[f].trim() !== '') return payload[f].trim()
  return ''
}
/** A source mark a reader can tell apart: Kimi session ids all start the same way, so the head of the id is not enough. */
const shortRef = (sid) => {
  const id = String(sid).replace(/^kimi-/, '').replace(/^session_/, '')
  return id.length > 20 ? `${id.slice(0, 6)}…${id.slice(-6)}` : id
}
const log = (fields) => {
  try {
    mkdirSync(HOME, { recursive: true })
    appendFileSync(join(HOME, 'injections.jsonl'), JSON.stringify({ ts: Date.now(), host: 'kimi-code', ...fields }) + '\n')
  } catch {
    /* measurement must never break injection */
  }
}
const note = (error) => {
  try {
    mkdirSync(HOME, { recursive: true })
    appendFileSync(join(HOME, 'hook-errors.log'), `${new Date().toISOString()} user-prompt ${String(error?.stack ?? error).slice(0, 400)}\n`)
  } catch {
    /* nothing else to do */
  }
}

try {
  const payload = (await readPayload(8000)) ?? {}
  const sessionId = payload.session_id ?? 'unknown'
  const excluded = deniedReason(payload.cwd)
  if (excluded) {
    log({ hook: 'UserPromptSubmit', session_id: safeId(sessionId), excluded: true })
  } else if (existsSync(STORE_PATH)) {
    const { SqliteCuratorStore } = await loadLib('store/sqlite-store.js')
    const { SimpleScorer } = await loadLib('scoring/simple.js')
    const { renderMemoryBlock } = await loadLib('retrieval/render.js')
    const { DEFAULT_CONFIG } = await loadLib('config.js')
    const { selectDigest } = await loadLib('inject/pre-step.js')
    const { recall } = await loadLib('retrieval/recall.js')
    const scorer = new SimpleScorer({ recencyHalfLifeMs: DEFAULT_CONFIG.scoring.llr.halfLifeMs })
    const store = SqliteCuratorStore.open(STORE_PATH, { aggregate: (evidence) => scorer.aggregate(evidence) })
    const score = (a) => scorer.aggregate(a.evidence)
    const all = store.list()
    const prompt = promptOf(payload)
    let recalled = []
    try {
      recalled = prompt !== '' ? await recall(store, prompt, { limit: DEFAULT_CONFIG.inject.topK, list: () => all, project: projectTail(payload.cwd) }) : []
    } catch {
      recalled = [] // a prompt the search cannot take is not an error worth showing
    }
    // the first prompt of a session has no recall worth trusting yet: it is where the digest is given whole
    const digest = selectDigest(all, score, { cwd: payload.cwd, topN: DEFAULT_CONFIG.inject.sessionDigestTopN + 2, maxFill: 4, rotate: true, maxFillAgeMs: 28 * 24 * 3600 * 1000 })
    store.close?.()

    // what this session already carries; a session without the list is at its first prompt (or was compacted)
    const seen = seenIds(sessionId)
    const first = seen.size === 0
    const recalledIds = new Set(recalled.map((a) => a.id))
    const candidates = [...recalled, ...digest.filter((a) => !recalledIds.has(a.id))].filter((a) => a.status === 'active' && !seen.has(a.id))
    const shown = []
    let block = ''
    if (candidates.length > 0) {
      const nowMs = Date.now()
      const staleOf = (a) => {
        const ts = a.evidence.length > 0 ? Math.max(...a.evidence.map((e) => e.ts ?? 0)) : (a.updatedAt ?? 0)
        return nowMs - ts > 14 * 24 * 3600 * 1000
      }
      block = renderMemoryBlock(candidates, {
        maxTokens: DEFAULT_CONFIG.inject.maxTokens,
        maxFactTokens: 80,
        staleOf,
        renderMode: 'weighted',
        bands: { high: 0.8, medium: 0.5 }, // the simple engine's calibrated bands
        ref: (sid, seq) => `${shortRef(sid)}#${seq}`,
        emit: (a) => shown.push(a.id),
      })
    }
    // one line per prompt (ids and counts only, never the prompt or a line): the record that the hook ran in a real session
    const fields = { hook: 'UserPromptSubmit', session_id: safeId(sessionId), project: projectTail(payload.cwd), first, recalled: recalled.length, digest: digest.length, candidates: candidates.length, n: shown.length, chars: block.length }
    if (shown.length > 0) {
      say(block + HINT)
      markSeen(sessionId, shown)
      log({ ...fields, ids: shown })
    } else {
      log(fields)
    }
  } else {
    log({ hook: 'UserPromptSubmit', session_id: safeId(sessionId), project: projectTail(payload.cwd), store: false, n: 0 })
  }
} catch (error) {
  note(error)
} finally {
  process.exit(0)
}
