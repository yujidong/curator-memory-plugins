// _lib.mjs — what the three curator hooks for Kimi Code share: where things live, the privacy
// gate, stdin, stdout. Hooks are fail-open by contract: a memory must never block a session, so
// every hook script catches its own errors, prints nothing on failure and exits 0.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** curator's own directory for this host (never the ZCode or the dsh store). */
export const HOME = process.env.CURATOR_HOME ?? join(homedir(), '.curator-kimi')
export const STORE_PATH = process.env.CURATOR_STORE ?? join(HOME, 'store.db')

/**
 * The core integration directory: the one that holds `mcp/curator-server.mjs` and
 * `vendor/curator-lib` (the compiled plugin core). This plugin is a thin host layer and keeps no
 * copy of the core, so it cannot drift from the ZCode integration it is pointed at. Resolution:
 * CURATOR_CORE, then the path recorded at install time (mcp/core.json, machine-local), then the
 * sibling `../zcode-plugin` of this directory (when the plugin runs from a repository checkout).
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
  return join(HERE, '..', '..', 'zcode-plugin')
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
/** The cwd tail (lower-case), the project label the plugin core uses. */
export const projectTail = (cwd) => String(cwd ?? '').toLowerCase().split(/[\\/]+/).filter(Boolean).pop() ?? ''
/** A file name safe part for a session id (letters, digits, dash, dot, underscore). */
export const safeId = (id) => String(id ?? 'unknown').replace(/[^\w.-]+/g, '_').slice(0, 120)

// ---- speaking to the host -------------------------------------------------------------------
// Kimi Code's hook contract, read from its own program (0.29.1, 2026-12-15; the same in both of
// its hook engines): a hook exits 0 and may print one JSON object {message?, hookSpecificOutput:
// {message?, permissionDecision?: "deny", permissionDecisionReason?}}. There is no
// "additionalContext", and a PreToolUse hook cannot change a call's arguments. What a
// UserPromptSubmit hook prints (its message, or its raw output) is put in front of the model as
// <hook_result hook_event="UserPromptSubmit">; the output of SessionStart and PostCompact hooks
// is not used at all.
/** Text for the model (UserPromptSubmit): plain output, passed on as the hook's message. */
export const say = (text) => process.stdout.write(String(text))
/** Refuse the tool call (PreToolUse); the reason goes back to the model. */
export const deny = (reason) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: String(reason) } }))
/** The curator session id of a Kimi Code session: what every write from it must carry. */
export const curatorSessionId = (sessionId) => `kimi-${sessionId}`

// ---- what a session has already been given ---------------------------------------------------
const seenFile = (sessionId) => join(HOME, 'injected', `${safeId(sessionId)}.json`)
/** The ids of the memory lines a session has already been given (empty when none). */
export function seenIds(sessionId) {
  const file = seenFile(sessionId)
  try {
    if (!existsSync(file)) return new Set()
    const list = JSON.parse(readFileSync(file, 'utf8'))
    return new Set(Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}
export function markSeen(sessionId, ids) {
  if (ids.length === 0) return
  try {
    mkdirSync(join(HOME, 'injected'), { recursive: true })
    writeFileSync(seenFile(sessionId), JSON.stringify([...new Set([...seenIds(sessionId), ...ids])]))
  } catch {
    /* the worst case is a repeated line */
  }
}
export function forgetSeen(sessionId) {
  try {
    rmSync(seenFile(sessionId), { force: true })
  } catch {
    /* nothing was given, or it cannot be removed: a repeated line is the worst case */
  }
}
