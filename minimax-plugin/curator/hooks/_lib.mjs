// _lib.mjs — what the four curator hooks for MiniMax Code share: where things live, the privacy
// gate, the per-session bookkeeping, the read path, stdin and stdout. Hooks are fail-open by
// contract: a memory must never block a conversation, so every hook script catches its own errors,
// prints nothing on failure and exits 0. The write tool is the one place where failing must not
// mean "open": its gate runs twice — here, before the call leaves the host, and again in
// mcp/launch.mjs, which refuses a write that this host did not stamp.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

export const HOST = 'minimax-code'
/** Evidence written from MiniMax Code carries this prefix on its session id (host attribution). */
export const SESSION_PREFIX = 'minimax-'
/** curator's own directory for this host (never the ZCode, the dsh or the Kimi Code store). */
export const HOME = process.env.CURATOR_HOME ?? join(homedir(), '.curator-minimax')
export const STORE_PATH = process.env.CURATOR_STORE ?? join(HOME, 'store.db')

/**
 * The core integration directory: the one that holds `mcp/curator-server.mjs` and
 * `vendor/curator-lib` (the compiled plugin core). This plugin is a thin host layer and keeps no
 * copy of the core, so it cannot drift from the ZCode integration it is pointed at. Resolution:
 * CURATOR_CORE, then the path recorded at install time (mcp/core.json, machine-local), then the
 * sibling `integrations/zcode-plugin` of this directory (when the package sits in a repository
 * checkout). Without any of the three nothing works — loudly in the launcher, in hook-errors.log
 * in the hooks.
 */
function resolveCore() {
  if (typeof process.env.CURATOR_CORE === 'string' && process.env.CURATOR_CORE.trim() !== '') return process.env.CURATOR_CORE.trim()
  const recorded = join(HERE, '..', 'mcp', 'core.json')
  if (existsSync(recorded)) {
    try {
      const core = JSON.parse(readFileSync(recorded, 'utf8')).core
      if (typeof core === 'string' && core.trim() !== '') return core.trim()
    } catch {
      /* fall through */
    }
  }
  return join(HERE, '..', '..', '..', 'zcode-plugin')
}
export const CORE = resolveCore()
export const loadLib = (rel) => import(pathToFileURL(join(CORE, 'vendor', 'curator-lib', rel)).href)

// ---- privacy gate (fail-closed) -------------------------------------------------------------
// Workspaces whose content must never become memory. The built-in names are the student-data
// directories named by the curator project's own working rules (AGENTS.md, iron rule 4); a
// directory SEGMENT equal to one of them excludes the workspace. CURATOR_DENY_CWD adds regular
// expressions (a JSON array of strings, each matched against one segment, case-insensitive).
// A payload without a working directory is excluded as well: nothing is injected or stored.
const BUILTIN = ['iot[ _-]?106', 'iot[ _-]?215', 'grades', 'budget']
function extraDeny() {
  const raw = process.env.CURATOR_DENY_CWD
  if (raw === undefined || raw.trim() === '') return { ok: true, patterns: [] }
  try {
    const list = JSON.parse(raw)
    if (!Array.isArray(list) || !list.every((p) => typeof p === 'string')) throw new Error('not an array of strings')
    for (const p of list) new RegExp(p, 'i') // throws on an invalid expression
    return { ok: true, patterns: list }
  } catch {
    return { ok: false, patterns: [] } // an unusable extension closes the gate for every workspace
  }
}
/** Why this working directory is excluded from curator (null when it is not). */
export function deniedReason(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return 'the session has no working directory, so curator cannot apply its collection rules'
  const extra = extraDeny()
  if (!extra.ok) return 'CURATOR_DENY_CWD is not a JSON array of regular expressions'
  const segments = cwd.replace(/\\+/g, '/').replace(/\/+$/, '').split('/')
  const patterns = [...BUILTIN, ...extra.patterns].map((p) => new RegExp(`^${p}$`, 'i'))
  if (segments.some((s) => s !== '' && patterns.some((re) => re.test(s)))) return 'this workspace is on the list of directories that never become memory'
  return null
}

// ---- stdin / stdout ------------------------------------------------------------------------
/** The hook payload (an object), or null when stdin is empty or not JSON. Never hangs. */
export async function readPayload(watchdogMs) {
  const watchdog = setTimeout(() => process.exit(0), watchdogMs)
  try {
    let raw = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) raw += chunk
    if (raw.trim() === '') return null
    try {
      const parsed = JSON.parse(raw)
      return parsed !== null && typeof parsed === 'object' ? parsed : null
    } catch {
      return null
    }
  } finally {
    clearTimeout(watchdog)
  }
}
/** The handler timeout declared in hooks/hooks.json is 9 s (the host allows 10 s per handler). */
export const HOOK_DEADLINE_MS = 8500
/** A hook that is still running by then ends itself quietly, before the host would kill it. */
export function deadline(ms) {
  const t = setTimeout(() => process.exit(0), ms)
  t.unref()
  return t
}
/** The one structured answer a hook gives (MiniMax hook contract: hookEventName names the event). */
export const emit = (hookEventName, output) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, ...output } }))
/** The cwd tail (lower-case), the project label the plugin core uses. */
export const projectTail = (cwd) => String(cwd ?? '').toLowerCase().split(/[\\/]+/).filter(Boolean).pop() ?? ''
/** A file name safe part for a session id (letters, digits, dash, dot, underscore). */
export const safeId = (id) => String(id ?? 'unknown').replace(/[^\w.-]+/g, '_').slice(0, 120)

// ---- logs (ids, names and counts only, never content) -----------------------------------------
const appendLine = (file, fields) => {
  try {
    mkdirSync(HOME, { recursive: true })
    appendFileSync(join(HOME, file), JSON.stringify({ ts: Date.now(), host: HOST, ...fields }) + '\n')
  } catch {
    /* measurement must never break a hook */
  }
}
/** what was put in front of which session, and what the write gate decided */
export const injections = (fields) => appendLine('injections.jsonl', fields)
export const gateLog = (fields) => appendLine('ingest-gate.jsonl', fields)
export const noteError = (hook) => (error) => {
  try {
    mkdirSync(HOME, { recursive: true })
    appendFileSync(join(HOME, 'hook-errors.log'), `${new Date().toISOString()} ${hook} ${String(error?.stack ?? error).slice(0, 400)}\n`)
  } catch {
    /* nothing else to do */
  }
}

// ---- per-session bookkeeping ---------------------------------------------------------------
const sessionFile = (dir, sessionId) => join(HOME, dir, `${safeId(sessionId)}.json`)
const readJson = (file) => {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    return null
  }
}

/** The ids of the memory lines a session has already been given (empty when none). */
export function seenIds(sessionId) {
  const list = readJson(sessionFile('injected', sessionId))
  return new Set(Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [])
}
export function markSeen(sessionId, ids) {
  if (ids.length === 0) return
  try {
    const file = sessionFile('injected', sessionId)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify([...new Set([...seenIds(sessionId), ...ids])]))
  } catch {
    /* the worst case is a repeated line */
  }
}
export function forgetSeen(sessionId) {
  try {
    rmSync(sessionFile('injected', sessionId), { force: true })
  } catch {
    /* nothing was given, or it cannot be removed: a repeated line is the worst case */
  }
}

/**
 * What the host said about a session — the model name and the project label — written when the
 * session starts and read by the write gate, so every injection and every write can be attributed
 * to host, model and project without looking into any conversation.
 */
export function noteSession(sessionId, fields) {
  try {
    const file = sessionFile('sessions', sessionId)
    mkdirSync(dirname(file), { recursive: true })
    const known = readJson(file) ?? {}
    const next = { ...known }
    for (const [k, v] of Object.entries(fields)) if (typeof v === 'string' && v !== '') next[k] = v
    next.lastSeen = Date.now()
    if (typeof known.firstSeen !== 'number') next.firstSeen = Date.now()
    writeFileSync(file, JSON.stringify(next))
  } catch {
    /* attribution is measurement; it must not break a hook */
  }
}
export const sessionInfo = (sessionId) => readJson(sessionFile('sessions', sessionId))

// ---- read path ------------------------------------------------------------------------------
/**
 * Opens this host's store read-only, with the plugin core's own selection for a workspace:
 * `digest()` is what the core injects at a session start (project layering, lexical relevance,
 * at most three lines per subject, a few global fill-ins that rotate by day), `search()` is what
 * it recalls for a prompt, `render()` draws either the way the dsh plugin draws it. Null when
 * there is no store yet (nothing has ever been written from this host).
 */
export async function openReader(cwd) {
  if (!existsSync(STORE_PATH)) return null
  const [{ SqliteCuratorStore }, { SimpleScorer }, { renderMemoryBlock }, { DEFAULT_CONFIG }, { selectDigest }, { recall }] = await Promise.all([
    loadLib('store/sqlite-store.js'),
    loadLib('scoring/simple.js'),
    loadLib('retrieval/render.js'),
    loadLib('config.js'),
    loadLib('inject/pre-step.js'),
    loadLib('retrieval/recall.js'),
  ])
  const scorer = new SimpleScorer({ recencyHalfLifeMs: DEFAULT_CONFIG.scoring.llr.halfLifeMs })
  const store = SqliteCuratorStore.open(STORE_PATH, { aggregate: (evidence) => scorer.aggregate(evidence) })
  const score = (a) => scorer.aggregate(a.evidence)
  const nowMs = Date.now()
  return {
    store,
    digest: (topN = DEFAULT_CONFIG.inject.sessionDigestTopN) =>
      selectDigest(store.list(), score, { cwd, topN, maxFill: 4, rotate: true, maxFillAgeMs: 28 * 24 * 3600 * 1000 }),
    search: (prompt) => recall(store, prompt, { limit: DEFAULT_CONFIG.inject.topK, project: projectTail(cwd) }),
    render: (items, onShown) =>
      renderMemoryBlock(items, {
        maxTokens: DEFAULT_CONFIG.inject.maxTokens,
        maxFactTokens: 80,
        staleOf: (a) => {
          const ts = a.evidence.length > 0 ? Math.max(...a.evidence.map((e) => e.ts ?? 0)) : (a.updatedAt ?? 0)
          return nowMs - ts > 14 * 24 * 3600 * 1000
        },
        renderMode: 'weighted',
        bands: { high: 0.8, medium: 0.5 }, // the simple engine's calibrated bands
        ref: (sid, seq) => `${String(sid).slice(0, 12)}#${seq}`,
        ...(onShown ? { emit: (a) => onShown(a.id) } : {}),
      }),
    close: () => store.close?.(),
  }
}
