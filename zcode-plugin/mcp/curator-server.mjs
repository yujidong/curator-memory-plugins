#!/usr/bin/env node
// curator-server.mjs — stdio MCP server wrapping the curator memory core (v0.3).
//
// v0.2 added curator.ingest_assertions: host-model extraction (the session LLM
// submits durable facts per the skill protocol; this server gates + writes
// them), making curator-lite end-to-end with zero model deployment.
// v0.3 adds curator.revoke_content: revoke by WHAT the user wants forgotten
// ("forget the 8081 thing") instead of by session id — content matching ->
// provenance expansion -> mandatory dry-run plan -> confirmed revoke +
// tombstone on the query literal and matched cores.
// v0.3.1 makes revoke_content VALUE-ANCHORED: query value-like tokens (digits,
// ids, quoted literals) scope the auto-revoke set; subject-word-only matches
// are "related" and survive by default (over-revocation fix — without this,
// "gateway port 8081" also revoked the superseding 9090 assertion).
// v0.4.0 fixes the top exp-40 frictions (experiments/40-plugin-usability):
//   D1: lite search gains a model-free content-word OR fallback (assertion
//       text via the store's FTS index per word + s/p/o core fields via
//       substring, which the index does not cover), coverage-ranked — natural
//       questions and id/core-word memories ("停掉的进程"-style subjects) now
//       recall without the sidecar (0/25 → keyword-retry-level, <100 ms).
//   D2: revoke_content becomes ASSERTION-SCOPED (only matched assertions'
//       evidence entries are removed — turn-mates survive), literal-normalized
//       value anchoring ("5/10" is one whole token, never digit subsets that
//       match "mem0"/"5090"), a relevance floor (coverage/jaccard) routing
//       weak matches to "related", a maxMatches abort (default 25) with an
//       explicit allowOverMax override, value-ambiguous queries auto-revoking
//       NOTHING by default, and plan hygiene (full listing, capped tombstone
//       preview, over-generic keys dropped).
//
// Transport: hand-rolled minimal JSON-RPC 2.0 over line-delimited stdio.
//   Why no @modelcontextprotocol/sdk: not present in this repo's node_modules
//   nor the global npm root (inspected 2026-10-05), and a marketplace install
//   copies the plugin directory — any node_modules dependency would need an
//   install step inside the cache. The curator core itself is dependency-free
//   (node:sqlite + node builtins), so a zero-dependency hand-rolled server
//   keeps the plugin copy-and-run. MCP surface used: initialize,
//   notifications/initialized, ping, tools/list, tools/call.
//
// Embeds: plugin/lib (vendored copy at vendor/curator-lib, refreshed by
//   `npm run sync-vendor`). Env overrides for dev against a live plugin/:
//   CURATOR_LIB (path to a plugin/lib dir), CURATOR_SEEDS (seeds dir),
//   CURATOR_SIDECAR (path to nli-sidecar/server.py).
//
// Layout (default ~/.curator/, override CURATOR_HOME):
//   store.db            sqlite event-sourced KG store (plugin store/sqlite-store)
//   inbox/events.jsonl  hook-appended raw events (drained by this server)
//   inbox/cursor.json   { processed: n, seq: { sessionId: lastSeq } }
//   nli-cache/          persistent NLI memo cache (one JSON per model)
//
// Modes:
//   CURATOR_NLI=off (shipped default) — "curator-lite": SimpleScorer
//     (model-free), search = trigram FTS plus the shared content-word fallback,
//     revocation/tombstones fully functional, no python, no model.
//   CURATOR_NLI=on|sidecar — lazy: first search spawns
//     vendor/nli-sidecar/server.py (python, CPU by default) when /health is
//     not already answering; scoring switches to UncalibratedLLRScorer and
//     search uses rerankRecall (content-word broaden + dual-direction NLI
//     rerank — the 30-reranker fix, recall@5 0.756 on live S3). If the sidecar
//     cannot come up (no transformers/model cache/timeout) the server degrades
//     to lite mode per call and reports it via curator.status.
import { createInterface } from 'node:readline'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const VERSION = '0.6.1'  // 0.6.1: shared fallback recall with optional project-aware tie-breaking

// ---------------------------------------------------------------------------
// Paths & env
// ---------------------------------------------------------------------------

const HOME = process.env.CURATOR_HOME ?? join(homedir(), '.curator')
const STORE_PATH = process.env.CURATOR_STORE ?? join(HOME, 'store.db')
const INBOX_DIR = join(HOME, 'inbox')
const INBOX_FILE = join(INBOX_DIR, 'events.jsonl')
const CURSOR_FILE = join(INBOX_DIR, 'cursor.json')
const NLI_CACHE_DIR = join(HOME, 'nli-cache')

const NLI_MODE = process.env.CURATOR_NLI === 'on' || process.env.CURATOR_NLI === 'sidecar' ? 'lazy' : 'off'
const NLI_PORT = Number(process.env.CURATOR_NLI_PORT ?? 8765)
const NLI_URL = process.env.CURATOR_NLI_URL ?? `http://127.0.0.1:${NLI_PORT}`
// A11(P3/Tier2):LLM 冲突检测——CURATOR_CONFLICT_URL 设置时启用(OpenAI 兼容端点)
const CONFLICT_URL = process.env.CURATOR_CONFLICT_URL ?? ''
const CONFLICT_MODEL = process.env.CURATOR_CONFLICT_MODEL ?? ''

/** A11:LLM 冲突检测器——值谓词压制前判"共存 vs 改变"(100% 二元准确,1.4s,零 GPU) */
async function llmConflictCheck(existingText, newText) {
  if (CONFLICT_URL === '' || CONFLICT_MODEL === '') return 'replace' // 未配置 → 回退默认压制
  const controller = new AbortController()
  const t = setTimeout(() => controller.abort(), 15_000)
  try {
    const resp = await fetch(`${CONFLICT_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: CONFLICT_MODEL, temperature: 0, max_tokens: 80,
        messages: [
          { role: 'system', content: 'You are a fact-checker. Given an EXISTING claim and a NEW claim about the same subject, determine if they COEXIST (different aspects, both valid) or if the NEW REPLACES the OLD. Respond ONLY as JSON: {"verdict": "coexist" | "replace", "confidence": 0.0-1.0}' },
          { role: 'user', content: `EXISTING: ${existingText}\nNEW: ${newText}` },
        ],
      }),
      signal: controller.signal,
    })
    if (!resp.ok) return 'replace' // API 失败 → fail-safe 回退压制
    const data = await resp.json()
    const raw = data.choices?.[0]?.message?.content?.trim() ?? ''
    const m = raw.match(/\{[^}]+\}/)
    if (m === null) return 'replace'
    const parsed = JSON.parse(m[0])
    return parsed.verdict === 'coexist' ? 'coexist' : 'replace'
  } catch { return 'replace' } // 网络/超时 → fail-safe
  finally { clearTimeout(t) }
}
const NLI_DEVICE = process.env.CURATOR_NLI_DEVICE ?? 'cpu'
const NLI_MODEL = 'cross-encoder/nli-deberta-v3-large' // frozen instrument (config.ts)
const NLI_STARTUP_TIMEOUT_MS = Number(process.env.CURATOR_NLI_STARTUP_TIMEOUT_MS ?? 90_000)

const TOP_K = 5
const MAX_TOKENS = 512
// exp-21 A4 lesson: harness boilerplate must never enter memory.
// F9 (2026-10-26, L1 audit): student-correspondence markers — a pasted student
// email must never contribute memory (iron rule 4); narrow greeting anchors only.
const CONTENT_DENYLIST = ['^Current runtime context', '^<system-reminder>', '^\\[curator memory\\]', 'Dear Professor', 'Dear Prof[.:]']
// v0.2 host-model extraction cadence: "skill" = the session model self-schedules
// per SKILL.md (default); "manual" = only via the /curator extract command.
// Soft policy — surfaced to the model via curator.status ("extract:" line),
// which the skill tells it to check once per session.
const EXTRACT_MODE = process.env.CURATOR_EXTRACT === 'manual' ? 'manual' : 'skill'

// v0.4 revoke_content safety knobs (exp-40 D2): plans whose auto-revoke set
// exceeds maxMatches abort with "narrow the query" guidance unless the caller
// passes allowOverMax=true explicitly. The relevance floor routes matches
// below BOTH thresholds to "related" (never auto-revoked, excluded even from
// includeRelated — they are lexical noise, not content).
const REVOKE_MAX_MATCHES = (() => {
  const n = Number.parseInt(process.env.CURATOR_REVOKE_MAX_MATCHES ?? '25', 10)
  return Number.isFinite(n) && n >= 1 ? n : 25
})()
const REVOKE_FLOOR = { minCoverage: 0.4, minJaccard: 0.15 }

const log = (...args) => console.error('[curator-mcp]', ...args) // stderr only; stdout is the protocol

// ---------------------------------------------------------------------------
// Vendored core loading
// ---------------------------------------------------------------------------

async function resolveLibRoot() {
  if (process.env.CURATOR_LIB) {
    if (!existsSync(join(process.env.CURATOR_LIB, 'store', 'sqlite-store.js')))
      throw new Error(`CURATOR_LIB=${process.env.CURATOR_LIB} has no store/sqlite-store.js`)
    return process.env.CURATOR_LIB
  }
  return join(HERE, '..', 'vendor', 'curator-lib') // vendored copy (npm run sync-vendor)
}

const lib = {}
async function loadLib() {
  const root = await resolveLibRoot()
  const mod = (rel) => import(pathToFileURL(join(root, rel)).href)
  Object.assign(lib, {
    root,
    SqliteCuratorStore: (await mod('store/sqlite-store.js')).SqliteCuratorStore,
    IngestPipeline: (await mod('ingest/pipeline.js')).IngestPipeline,
    SeedFileExtractor: (await mod('ingest/extractor.js')).SeedFileExtractor,
    SimpleScorer: (await mod('scoring/simple.js')).SimpleScorer,
    UncalibratedLLRScorer: (await mod('scoring/uncalibrated.js')).UncalibratedLLRScorer,
    SidecarNliBackend: (await mod('scoring/nli-sidecar.js')).SidecarNliBackend,
    renderMemoryBlock: (await mod('retrieval/render.js')).renderMemoryBlock,
    rerankRecall: (await mod('retrieval/rerank.js')).rerankRecall,
    contentWordFallback: (await mod('retrieval/recall.js')).contentWordFallback,
    MemoizedNliBackend: (await mod('retrieval/rerank.js')).MemoizedNliBackend,
    DEFAULT_CONFIG: (await mod('config.js')).DEFAULT_CONFIG,
    literalTombstoneKeys: (await mod('governance/tombstone.js')).literalTombstoneKeys,
    assertionTombstoneKeys: (await mod('governance/tombstone.js')).assertionTombstoneKeys,
    matchedAssertionTombstoneKeys: (await mod('governance/tombstone.js')).matchedAssertionTombstoneKeys,
    idLikeTokens: (await mod('governance/tombstone.js')).idLikeTokens,
    trigramJaccard: (await mod('scoring/lex.js')).trigramJaccard,
    contentWords: (await mod('retrieval/rerank.js')).contentWords,
    EvidenceMask: (await mod('governance/evidence-mask.js')).EvidenceMask,
    FailureRepairService: (await mod('governance/failure-repair.js')).FailureRepairService,
  })
}

function loadSeeds() {
  const seedsDir = process.env.CURATOR_SEEDS ?? join(HERE, '..', 'vendor', 'seeds')
  const entries = []
  try {
    for (const f of readdirSync(seedsDir)) {
      if (!f.endsWith('.json')) continue
      entries.push(...JSON.parse(readFileSync(join(seedsDir, f), 'utf8')))
    }
  } catch {
    // no seeds: extractor runs empty — pure incremental memory (plugin precedent)
  }
  return entries
}

// ---------------------------------------------------------------------------
// Store + NLI backend
// ---------------------------------------------------------------------------

let store = null
const nli = { state: NLI_MODE === 'off' ? 'off' : 'idle', backend: null, cacheHits: 0, cacheMisses: 0 }
let sidecarChild = null

// Assertion-scoped removal and failure repair use the same core EvidenceMask.
// The mask remains beside curator_log because assertion-scoped removal is
// narrower than the log's turn-shaped revoke record; boot re-applies it after
// any raw rebuild. Legacy server tables are migrated by EvidenceMask.bind().
// ---------------------------------------------------------------------------
let evidenceMask = null
let failureRepair = null

function initEvidenceMask() {
  evidenceMask.bind(store)
}

function maskedAggregate(evidence) {
  return evidenceMask.wrapAggregate((entries) => simpleScorer().aggregate(entries))(evidence)
}

function recordMaskedEntries(a, reason, now) {
  evidenceMask.record(a, reason, now)
}

// Strip every masked entry still present in the view (idempotent), then
// mirror store.revoke's restore (superseded losers whose suppressors all die
// revive) and link-prune passes. One transaction. Returns ids flipped to
// revoked. Used by revoke_content execution AND the boot-time re-apply.
function applyEvidenceMask(reason, now) {
  return evidenceMask.apply(reason, now, (evidence) => simpleScorer().aggregate(evidence))
}

function evidenceMaskRecords() {
  return evidenceMask?.records() ?? []
}

async function openStore() {
  if (store) return store
  mkdirSync(dirname(STORE_PATH), { recursive: true })
  evidenceMask = new lib.EvidenceMask()
  const aggregate = evidenceMask.wrapAggregate((evidence) => simpleScorer().aggregate(evidence))
  store = lib.SqliteCuratorStore.open(STORE_PATH, { aggregate, functionalPredicates: lib.DEFAULT_CONFIG.governance.functionalPredicates })
  initEvidenceMask()
  failureRepair = new lib.FailureRepairService({
    store,
    mask: evidenceMask,
    aggregate: (evidence) => simpleScorer().aggregate(evidence),
    backupDirectory: join(HOME, 'repair-backups'),
  })
  applyEvidenceMask('evidence-mask re-apply (boot)', Date.now())
  return store
}

// Model-free scorer (lite mode + store aggregate; also the degraded fallback).
let _simple = null
function simpleScorer() {
  if (!_simple) _simple = new lib.SimpleScorer({ recencyHalfLifeMs: lib.DEFAULT_CONFIG.scoring.llr.halfLifeMs })
  return _simple
}

// Persistent file memo cache: key = premise \u0000 hyps \u0001-joined (the lib's
// MemoizedNliBackend keying, but durable across server restarts).
class FileMemoNliBackend {
  constructor(inner, cacheFile) {
    this.inner = inner
    this.modelId = inner.modelId
    this.file = cacheFile
    try {
      this.disk = JSON.parse(readFileSync(cacheFile, 'utf8'))
    } catch {
      this.disk = {}
    }
    this.dirty = 0
  }
  async probs(premise, hypotheses) {
    const key = `${premise}\u0000${hypotheses.join('\u0001')}`
    if (key in this.disk) {
      nli.cacheHits++
      return this.disk[key]
    }
    nli.cacheMisses++
    const out = await this.inner.probs(premise, hypotheses)
    this.disk[key] = out
    if (++this.dirty >= 8) this.flush()
    return out
  }
  flush() {
    try {
      mkdirSync(NLI_CACHE_DIR, { recursive: true })
      writeFileSync(this.file, JSON.stringify(this.disk))
      this.dirty = 0
    } catch (e) {
      log('nli cache flush failed:', e?.message ?? e)
    }
  }
}

async function httpGetJson(url, timeoutMs = 3000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ctrl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

async function sidecarHealthy() {
  try {
    const j = await httpGetJson(`${NLI_URL}/health`, 2500)
    return j?.ok === true ? j : null
  } catch {
    return null
  }
}

// Lazy sidecar bring-up: probe /health; if down, spawn python server.py once
// and poll until healthy / child exits / timeout. Degrades gracefully.
async function ensureNli() {
  if (NLI_MODE === 'off') return null
  if (nli.state === 'ready') return nli.backend
  if (nli.state === 'spawning' || nli.state === 'unavailable') return null

  if (await sidecarHealthy()) {
    nli.state = 'ready'
    nli.backend = makeNliBackend()
    log('sidecar already healthy at', NLI_URL)
    return nli.backend
  }

  nli.state = 'spawning'
  const serverPy = process.env.CURATOR_SIDECAR ?? join(HERE, '..', 'vendor', 'nli-sidecar', 'server.py')
  log('spawning NLI sidecar:', serverPy, '--port', NLI_PORT, '--device', NLI_DEVICE)
  let exited = false
  try {
    sidecarChild = spawn('python', [serverPy, '--port', String(NLI_PORT), '--device', NLI_DEVICE], {
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    })
    sidecarChild.on('exit', () => {
      exited = true
    })
    sidecarChild.unref()
  } catch (e) {
    nli.state = 'unavailable'
    log('sidecar spawn failed:', e?.message ?? e)
    return null
  }

  const deadline = Date.now() + NLI_STARTUP_TIMEOUT_MS
  while (Date.now() < deadline && !exited) {
    await new Promise((r) => setTimeout(r, 1500))
    if (await sidecarHealthy()) {
      nli.state = 'ready'
      nli.backend = makeNliBackend()
      log('sidecar healthy after', NLI_URL)
      return nli.backend
    }
  }
  nli.state = 'unavailable'
  log('sidecar not healthy (exited=' + exited + ') — degrading to lite mode for this call')
  return null
}

function makeNliBackend() {
  const sidecar = new lib.SidecarNliBackend(NLI_MODEL, { baseUrl: NLI_URL, timeoutMs: 60_000 })
  const fileMemo = new FileMemoNliBackend(sidecar, join(NLI_CACHE_DIR, `nli-${NLI_MODEL.replaceAll('/', '_')}.json`))
  return new lib.MemoizedNliBackend(fileMemo) // process memo over durable memo over HTTP
}

// Scorer for ingest: uncalibrated LLR when NLI is actually available,
// simple otherwise (lite / degraded). Chosen per drain, never throws.
async function makeScorer() {
  const backend = await ensureNli()
  if (!backend) return { scorer: simpleScorer(), engine: 'simple' }
  const c = lib.DEFAULT_CONFIG.scoring.llr
  return {
    scorer: new lib.UncalibratedLLRScorer(backend, {
      clip: c.clip,
      topK: c.topK,
      sigmaVp: c.sigmaVp,
      sigmaRp: c.sigmaRp,
      wPrior: c.wPrior,
      contradictionThreshold: lib.DEFAULT_CONFIG.scoring.contradictionThreshold,
      halfLifeMs: c.halfLifeMs,
      obsKind: 'diff', // uncalibrated arm accepts 'entail'|'diff' (diff-lex is calibrated-only)
    }),
    engine: 'llr-uncalibrated',
  }
}

// ---------------------------------------------------------------------------
// Inbox drain → IngestPipeline
// ---------------------------------------------------------------------------

const counters = { ingested: 0, skippedBoilerplate: 0, skippedNonUser: 0, droppedTombstone: 0 }
let seedsPromise = null

function readCursor() {
  try {
    return JSON.parse(readFileSync(CURSOR_FILE, 'utf8'))
  } catch {
    return { processed: 0, seq: {} }
  }
}

function writeCursor(c) {
  try {
    mkdirSync(INBOX_DIR, { recursive: true })
    writeFileSync(CURSOR_FILE, JSON.stringify(c))
  } catch (e) {
    log('cursor write failed:', e?.message ?? e)
  }
}

// Drain the hook inbox into the store. Returns {drained, ingested} for status.
async function drainInbox() {
  await openStore()
  const cursor = readCursor()
  let lines = []
  if (existsSync(INBOX_FILE)) {
    lines = readFileSync(INBOX_FILE, 'utf8').split('\n').filter((l) => l.trim().length > 0)
  }
  if (lines.length < cursor.processed) cursor.processed = 0 // inbox rotated/truncated
  if (lines.length === cursor.processed) return { drained: 0 }

  if (!seedsPromise) seedsPromise = Promise.resolve(loadSeeds())
  const seeds = await seedsPromise
  const { scorer, engine } = await makeScorer()
  const pipeline = new lib.IngestPipeline({
    store,
    scorer,
    extractor: new lib.SeedFileExtractor(seeds),
    sanitizer: {
      pathDenylist: lib.DEFAULT_CONFIG.sanitizer.pathDenylist,
      contentDenylist: CONTENT_DENYLIST,
    },
    provenanceEnabled: true,
    contradictionThreshold: lib.DEFAULT_CONFIG.scoring.contradictionThreshold,
    governance: { tombstones: true, functionalPredicates: lib.DEFAULT_CONFIG.governance.functionalPredicates }, // curator.tombstone actually blocks re-ingest; A8 functional whitelist
    ...(CONFLICT_URL ? { conflictChecker: { check: llmConflictCheck } } : {}), // A11:LLM 冲突检测(配置时启用)
  })

  let drained = 0
  for (let i = cursor.processed; i < lines.length; i++) {
    drained++
    let ev
    try {
      ev = JSON.parse(lines[i])
    } catch {
      continue // malformed line: skip past it (cursor advances), never loop forever
    }
    const hook = ev.hook ?? ev.payload?.hook_event_name
    if (hook !== 'UserPromptSubmit') {
      counters.skippedNonUser++ // PostToolUse/Stop are recorded for audit, not ingested (v0.1)
      continue
    }
    const p = ev.payload ?? {}
    const text = String(p.prompt ?? p.user_prompt ?? '').trim()
    if (text.length === 0) continue
    cursor.seq[p.session_id ?? p.sessionId ?? 'unknown'] =
      (cursor.seq[p.session_id ?? p.sessionId ?? 'unknown'] ?? 0) + 1
    const before = pipeline.counters.droppedTombstone
    const records = await pipeline.ingest({
      sessionId: String(p.session_id ?? p.sessionId ?? 'unknown'),
      seq: cursor.seq[p.session_id ?? p.sessionId ?? 'unknown'],
      role: 'user',
      text,
      cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
    })
    counters.droppedTombstone += pipeline.counters.droppedTombstone - before
    counters.ingested += records.length
    // Honest accounting of sanitizer rejections (no content recorded).
    if (records.length === 0 && pipeline.counters.droppedTombstone === before) {
      counters.skippedBoilerplate++ // includes denylist drops AND zero-extraction turns
    }
  }
  cursor.processed = lines.length
  writeCursor(cursor)
  log(`drained ${drained} inbox line(s), engine=${engine}`)
  return { drained, engine }
}

// ---------------------------------------------------------------------------
// Host-model assertion ingest (v0.2 lite-mode extraction)
//
// The session's own LLM extracts durable facts per the skill protocol and
// submits them here; this tool is the SERVER-SIDE quality gate + writer:
//   - structural validation (fields present, length caps, confidence range)
//   - exp-21 A4 boilerplate denylist on the statement text
//   - governance first: tombstoned content is refused before any dedup
//   - near-duplicate suppression (character-trigram Jaccard ≥ 0.8) within the
//     batch and against the last N accepted texts (this process)
// Valid entries go through the regular IngestPipeline (same event log, same
// provenance/supersession/contradiction machinery as hook ingests). Evidence
// weight λ is a FIXED map from the caller's confidence — no NLI, no model.
// ---------------------------------------------------------------------------

const INGEST = { batchMax: 12, lenS: 80, lenP: 80, lenO: 200, lenText: 500, dupOverlap: 0.8, recentN: 32 }
const hostCounters = { accepted: 0, rejected: 0, dups: 0, tombstoned: 0 }
const recentIngested = [] // ring of {text, label} — accepted texts only, process lifetime
const hostSeq = new Map() // sessionId -> last seq assigned by this tool

const clamp01 = (x) => Math.min(1, Math.max(0, x))

// Default provenance when the caller doesn't know a session id: date-derived
// key groups one working day ("host-session" + timestamp-derived turn key).
function defaultHostSessionId() {
  return `host-${new Date().toISOString().slice(0, 10)}`
}

// Monotonic per-session seq for auto-numbered turns, seeded from the store view
// so a server restart doesn't reuse numbers. Corner (benign, documented): refs
// whose evidence was fully revoked disappear from the view and their seq can be
// reused — same host-session family, so revoke-by-turn stays coarse there.
function nextHostSeq(sessionId) {
  if (!hostSeq.has(sessionId)) {
    let max = 0
    for (const a of store.list())
      for (const e of a.evidence)
        if (e.ref?.sessionId === sessionId && Number.isInteger(e.ref?.seq)) max = Math.max(max, e.ref.seq)
    hostSeq.set(sessionId, max)
  }
  const n = hostSeq.get(sessionId) + 1
  hostSeq.set(sessionId, n)
  return n
}

function rejectHostAssertion(a) {
  if (typeof a !== 'object' || a === null || Array.isArray(a)) return 'entry must be an object'
  for (const f of ['s', 'p', 'o', 'text']) {
    const v = a[f]
    if (typeof v !== 'string' || v.trim().length === 0) return `missing field: ${f}`
  }
  if (a.s.trim().length > INGEST.lenS) return `s too long: ${a.s.trim().length} > ${INGEST.lenS}`
  if (a.p.trim().length > INGEST.lenP) return `p too long: ${a.p.trim().length} > ${INGEST.lenP}`
  if (a.o.trim().length > INGEST.lenO) return `o too long: ${a.o.trim().length} > ${INGEST.lenO}`
  if (a.text.trim().length > INGEST.lenText) return `text too long: ${a.text.trim().length} > ${INGEST.lenText}`
  const c = a.confidence ?? 0.9
  if (typeof c !== 'number' || !Number.isFinite(c) || c < 0 || c > 1) return 'confidence must be a number in [0,1]'
  if (a.turn !== undefined && (!Number.isInteger(a.turn) || a.turn < 0)) return 'turn must be a non-negative integer'
  for (const pattern of CONTENT_DENYLIST)
    if (new RegExp(pattern, 'i').test(a.text)) return `boilerplate-denylist: /${pattern}/`
  return null // valid
}

// One-shot extractor: candidates are pre-validated by the tool and ride on the
// event object; the pipeline treats them exactly like seed-extracted ones.
// Confidence rides in a side map keyed by candidate id: the pipeline's
// integrate() rebuilds the candidate for scorer.observe() without extraneous
// fields, and the vendored core is not forked for this.
const hostConfById = new Map()
let _hostPipeline = null
function hostPipeline() {
  if (!_hostPipeline) {
    _hostPipeline = new lib.IngestPipeline({
      store,
      // lite-mode evidence weight: λ = confidence (fixed map; aggregate stays
      // SimpleScorer's recency sum — λ is audit/future-LLR bookkeeping here)
      scorer: {
        name: 'simple+host-conf',
        observe: async (obs) => {
          const c = clamp01(Number(hostConfById.get(obs.candidate?.id) ?? 0.9))
          return { lambda: c, pi: 1, obs: c }
        },
        aggregate: (ev) => maskedAggregate(ev),
      },
      extractor: { name: 'host-model@1', extract: async (event) => event.candidates ?? [] },
      sanitizer: {
        pathDenylist: lib.DEFAULT_CONFIG.sanitizer.pathDenylist,
        contentDenylist: CONTENT_DENYLIST,
      },
      provenanceEnabled: true,
      contradictionThreshold: lib.DEFAULT_CONFIG.scoring.contradictionThreshold,
      governance: { tombstones: true, functionalPredicates: lib.DEFAULT_CONFIG.governance.functionalPredicates },
      ...(CONFLICT_URL ? { conflictChecker: { check: llmConflictCheck } } : {}), // A11
    })
  }
  return _hostPipeline
}

// ---------------------------------------------------------------------------
// Rendering helpers (provenance + timestamps, weighted renderMode)
// ---------------------------------------------------------------------------

const iso = (ts) => new Date(ts).toISOString()
const refOf = (r) => `${r.sessionId}#${r.seq}`
const lastTs = (a) => (a.evidence.length > 0 ? Math.max(...a.evidence.map((e) => e.ts ?? 0)) : a.updatedAt)

function renderDetail(a, i) {
  const refs = a.evidence.map((e) => refOf(e.ref)).join(', ') || 'n/a'
  const links = [
    a.contradicts.length > 0 ? `contradicts=[${a.contradicts.join(',')}]` : '',
    a.supersedes.length > 0 ? `supersedes=[${a.supersedes.join(',')}]` : '',
  ]
    .filter(Boolean)
    .join(' ')
  return [
    `${i + 1}. [${a.status}] score=${a.score.toFixed(2)} id=${a.id}`,
    `   core=(${a.core.s} | ${a.core.p} | ${a.core.o}) last-evidence=${iso(lastTs(a))} evidence=${a.evidence.length} [${refs}]${links ? ' ' + links : ''}`,
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Content-based revocation (v0.3): query -> matched assertions -> provenance
// expansion -> (dryRun) plan | (confirmed) revoke + tombstone.
//
// Users revoke by content ("forget the 8081 thing"), never by session id —
// this tool chains the source lookup they cannot do themselves. Matching
// reuses the lite search path's legs (no model): per-content-word trigram FTS
// over assertion TEXT (the store's own index, the same per-word probing
// rerankRecall level-2 uses), substring over the un-indexed core fields, and
// a fuzzy trigram-Jaccard leg for rephrasings sharing no long token.
// Superseded assertions participate (their evidence is revocable and their
// status may flip); revoked/decayed do not (no evidence left to remove).
// ---------------------------------------------------------------------------

const REVOKE_CONTENT = { jaccardMin: 0.25, maxListed: 20, maxTombstonePreview: 12, minKeySignificant: 3 }

// Value anchoring, v0.4 literal-normalized (exp-40 D2 fix 2c). v0.3.1's
// contentWords-based value tokens split "5/10" into digit chars {5, 10} that
// matched "mem0"/"5090" substrings and auto-revoked 284 assertions. Now a
// value token is a WHOLE literal:
//   - maximal alphanumeric runs with internal separators kept intact
//     ("5/10", "8081", "v2.6", "8–32", "qwen3-14b-q4") — a digit-bearing run
//     with a separator inside, or a pure digit run; at least 2 chars (a bare
//     "1" is noise, and a single digit is never a value),
//   - id-like tokens (the tombstone matcher's rule: len>=6 with a digit or
//     -_=/ separator, e.g. "session-query", "legacy-auth-v1"),
//   - quoted phrases, anchoring as whole strings.
// A match "carries" an anchor only if the literal appears as a WHOLE token of
// the assertion (run equality over text/s/p/o — never a character subset);
// quoted phrases anchor by containment of the exact phrase. Bare letter words
// ending in digits without separators ("mem0", "q4") are id-WORDS, not value
// literals — they name the subject, not the value, and never anchor.
const RUN_RE = /[a-z0-9]+(?:[._/\-–:=,][a-z0-9]+)*/g
function literalRuns(s) {
  return String(s).toLowerCase().match(RUN_RE) ?? []
}
function isValueLiteral(tok) {
  return (
    /\d/.test(tok) &&
    Array.from(tok).length >= 2 &&
    (/^\d+$/.test(tok) || /[a-z0-9][._/\-–:=,][a-z0-9]/.test(tok))
  )
}
function anchorTokens(query) {
  const q = String(query)
  const literals = new Set()
  for (const tok of literalRuns(q)) if (isValueLiteral(tok)) literals.add(tok)
  for (const t of lib.idLikeTokens(q)) literals.add(t.toLowerCase())
  const phrases = []
  for (const m of q.matchAll(/["'“]([^"'”]{1,80})["'”]/g)) {
    const lit = m[1].trim().toLowerCase()
    if (lit.length > 0) phrases.push(lit)
  }
  return { literals: [...literals], phrases }
}
function anchorsPresent(anchors) {
  return anchors.literals.length > 0 || anchors.phrases.length > 0
}
function carriesAnchor(a, anchors) {
  if (anchors.phrases.length > 0) {
    const hay = `${a.text} ${a.core.s} ${a.core.p} ${a.core.o}`.toLowerCase()
    if (anchors.phrases.some((p) => hay.includes(p))) return true
  }
  if (anchors.literals.length === 0) return false
  const runs = new Set([
    ...literalRuns(a.text),
    ...literalRuns(a.core.s),
    ...literalRuns(a.core.p),
    ...literalRuns(a.core.o),
  ])
  return anchors.literals.some((l) => runs.has(l))
}

// Read-only phrase probe against the FTS index (same expression store.search
// builds per word). Read-only matters: dryRun must not mutate, and
// store.search refreshes cached scores as a side effect.
function ftsIdsForWord(word) {
  try {
    return store.db
      .prepare('SELECT assertion_id FROM assertions_fts WHERE assertions_fts MATCH ?')
      .all(`"${word.replaceAll('"', '""')}"`)
      .map((r) => r.assertion_id)
  } catch {
    return [] // trigram tokenizer needs >= 3 codepoints; short words go substring
  }
}

function matchAssertionsByContent(query) {
  const q = query.trim()
  const words = lib.contentWords(q)
  const longWords = new Set(words.filter((w) => Array.from(w).length >= 3))
  const ftsByWord = new Map()
  for (const w of longWords) ftsByWord.set(w, new Set(ftsIdsForWord(w)))
  const matches = []
  for (const a of store.list()) {
    if (a.status !== 'active' && a.status !== 'superseded') continue
    if (a.evidence.length === 0) continue
    const textLC = a.text.toLowerCase()
    const coreLC = `${a.core.s} ${a.core.p} ${a.core.o}`.toLowerCase()
    const hitWords = words.filter((w) =>
      longWords.has(w) ? ftsByWord.get(w)?.has(a.id) === true || coreLC.includes(w) : textLC.includes(w) || coreLC.includes(w),
    )
    const jaccard = Math.max(lib.trigramJaccard(q, a.text), lib.trigramJaccard(q, `${a.core.s} ${a.core.p} ${a.core.o}`))
    if (hitWords.length === 0 && jaccard < REVOKE_CONTENT.jaccardMin) continue
    matches.push({
      a,
      hitWords,
      coverage: words.length > 0 ? hitWords.length / words.length : 0,
      jaccard,
      digitWords: hitWords.filter((w) => /\d/.test(w)).length,
    })
  }
  // Digit-bearing word hits (ports, versions, ids) are the strongest "this is
  // the thing" signal a lexical matcher has — rank them first.
  matches.sort(
    (x, y) =>
      y.digitWords - x.digitWords ||
      y.coverage - x.coverage ||
      y.jaccard - x.jaccard ||
      y.a.score - x.a.score ||
      (x.a.id < y.a.id ? -1 : 1),
  )
  return { words, matches }
}

// Effect prediction for ASSERTION-SCOPED removal (v0.4, exp-40 D2 fix 2d),
// zero mutation: each matched assertion loses exactly its own evidence
// entries (-> revoked when emptied); co-located turn-mates lose NOTHING (the
// v0.3 whole-turn expansion is gone — that was the median-~360 blast radius).
// Restore pass mirrors store.revoke: superseded losers whose suppressors ALL
// die revive (a matched loser itself becomes revoked, not restored).
function predictAssertionScoped(revokeMatches) {
  const all = store.list()
  const byId = new Map(all.map((a) => [a.id, a]))
  const post = new Map()
  const affected = []
  for (const m of revokeMatches) {
    if (m.a.evidence.length === 0) continue // matcher requires evidence; guard anyway
    post.set(m.a.id, 'revoked')
    affected.push({
      id: m.a.id,
      before: m.a.status,
      after: 'revoked',
      lost: m.a.evidence.length,
      kept: 0,
      scoreBefore: m.a.score,
      restored: false,
    })
  }
  const statusOf = (id) => post.get(id) ?? byId.get(id)?.status
  for (const a of all) {
    if (a.status !== 'superseded' || post.has(a.id)) continue
    const winners = all.filter((w) => w.supersedes.includes(a.id))
    if (winners.length > 0 && winners.every((w) => statusOf(w.id) === 'revoked')) {
      post.set(a.id, 'active')
      affected.push({ id: a.id, before: 'superseded', after: 'active', lost: 0, kept: a.evidence.length, scoreBefore: a.score, restored: true })
    }
  }
  return { affected }
}

// Informational: (session, turn) sources of the matched assertions' evidence
// — the entries the mask will remove. Displayed for transparency only; the
// TURN itself is not revoked (turn-mates keep their own entries).
function matchedSourceTargets(matches) {
  const wholeSessions = new Set()
  const bySession = new Map()
  for (const m of matches) {
    for (const e of m.a.evidence) {
      const sid = e.ref?.sessionId
      if (typeof sid !== 'string' || sid.length === 0) continue
      if (Number.isInteger(e.ref?.seq) && e.ref.seq >= 0) {
        if (!bySession.has(sid)) bySession.set(sid, new Set())
        bySession.get(sid).add(e.ref.seq)
      } else {
        wholeSessions.add(sid)
      }
    }
  }
  const targets = []
  for (const sid of wholeSessions) targets.push({ sessionId: sid })
  for (const [sid, seqs] of bySession) {
    if (wholeSessions.has(sid)) continue
    for (const seq of [...seqs].sort((x, y) => x - y)) targets.push({ sessionId: sid, seq })
  }
  return targets
}

function seqRanges(seqs) {
  const out = []
  for (const s of seqs) {
    const last = out[out.length - 1]
    if (last && s === last.end + 1) last.end = s
    else out.push({ start: s, end: s })
  }
  return out
}

function describeTargets(targets) {
  const bySession = new Map()
  for (const t of targets) {
    if (!bySession.has(t.sessionId)) bySession.set(t.sessionId, [])
    if (t.seq !== undefined) bySession.get(t.sessionId).push(t.seq)
  }
  const lines = []
  for (const [sid, seqs] of bySession) {
    if (seqs.length === 0) {
      lines.push(`  ${sid}: whole session (turn-less evidence)`)
      continue
    }
    const spans = seqRanges(seqs.sort((a, b) => a - b)).map((r) => (r.start === r.end ? `${r.start}` : `${r.start}-${r.end}`))
    lines.push(`  ${sid}: turn ${spans.join(', ')}`)
  }
  return lines
}

function buildRevokeContentPlan(query, includeRelated = false, allowOverMax = false) {
  const { words, matches } = matchAssertionsByContent(query)
  // Partition (v0.4):
  //   1. value anchoring (fix 2c): with anchors present, matches CARRYING one
  //      (whole literal / quoted phrase) are the auto-revoke set — an anchor
  //      carrier is the exact thing the user named, so it is EXEMPT from the
  //      relevance floor ("forget the 8081 thing" has coverage 1/3 but names
  //      the value outright); everything else -> related-anchor;
  //   2. relevance floor (exp-40 D2 fix 2b): non-carrying matches below BOTH
  //      min coverage and min jaccard are lexical noise -> related-floor,
  //      never revoked (not even by includeRelated — that flag is for
  //      content, not noise);
  //   3. value-ambiguous (no anchor at all): NOTHING is auto-revoked by
  //      default (exp-40 E7 revoked the only-correct value this way) — every
  //      above-floor match -> related-ambiguous.
  // includeRelated=true pulls related-anchor and related-ambiguous in
  // explicitly; floor-related are never pulled.
  const anchors = anchorTokens(query)
  const anchored = anchorsPresent(anchors)
  const floorRelated = []
  const related = []
  const revokeMatches = []
  for (const m of matches) {
    if (anchored && carriesAnchor(m.a, anchors)) {
      revokeMatches.push(m)
      continue
    }
    if (m.coverage < REVOKE_FLOOR.minCoverage && m.jaccard < REVOKE_FLOOR.minJaccard) {
      m.relatedReason = 'below relevance floor (coverage<' + REVOKE_FLOOR.minCoverage + ' and jaccard<' + REVOKE_FLOOR.minJaccard + ') — lexical noise, never revoked'
      floorRelated.push(m)
      continue
    }
    m.relatedReason = anchored
      ? 'matched on subject words only — carries no query value; likely a different (current) value'
      : 'value-ambiguous query: no value-like literal to anchor on'
    related.push(m)
  }
  let pulled = 0
  if (includeRelated && related.length > 0) {
    pulled = related.length
    revokeMatches.push(...related)
    related.length = 0
  }

  // maxMatches abort (exp-40 D2 fix 2a): a plan whose auto-revoke set exceeds
  // the cap is pathological (E1: 284) — abort with narrowing guidance instead
  // of listing a wall; explicit allowOverMax=true overrides.
  if (revokeMatches.length > REVOKE_MAX_MATCHES && !allowOverMax) {
    const lines = [
      `revoke_content plan for "${query}" — PLAN ABORTED, nothing changed`,
      `matcher: content words [${words.join(', ') || '-'}] -> ${matches.length} assertion(s) matched; ` +
        `${revokeMatches.length} would be auto-revoked > maxMatches=${REVOKE_MAX_MATCHES}`,
      'This looks like an over-broad query (exp-40: "mem0 5/10" matched 332). Narrow it:',
      '  - include the exact value from the stale claim ("forget the claim that mem0 scored 5/10", a quoted phrase,',
      '    or the distinctive literal itself), or',
      `  - pass allowOverMax=true ONLY if the user really means all ${revokeMatches.length} matched assertions.`,
      `related kept regardless: ${floorRelated.length + related.length} (below floor: ${floorRelated.length}).`,
    ]
    return { aborted: true, matches: revokeMatches, related: related.length + floorRelated.length, text: lines.join('\n') }
  }

  const { affected } = predictAssertionScoped(revokeMatches)
  const suppressed = affected.filter((f) => f.after === 'revoked')
  const restored = affected.filter((f) => f.restored)
  const targets = matchedSourceTargets(revokeMatches)
  const sessions = new Set(targets.map((t) => t.sessionId))

  // Tombstone keys + hygiene (exp-40 D2 fix 2e): drop over-generic keys whose
  // normalized payload carries fewer than 3 significant characters (lit:10 /
  // tok:5 style keys over-block innocent future content), cap the PREVIEW at
  // 12 with the total count (E1 rendered 490).
  const allKeys = new Set(lib.literalTombstoneKeys(query))
  for (const m of revokeMatches) for (const k of lib.matchedAssertionTombstoneKeys(m.a.core)) allKeys.add(k)
  const significant = (k) => k.slice(k.indexOf(':') + 1).replaceAll(/[^a-z0-9]/g, '').length
  const droppedKeys = [...allKeys].filter((k) => significant(k) < REVOKE_CONTENT.minKeySignificant)
  for (const k of droppedKeys) allKeys.delete(k)
  const tKeys = [...allKeys].sort()
  const tPreview = tKeys.slice(0, REVOKE_CONTENT.maxTombstonePreview)

  const lines = [
    `revoke_content plan for "${query}" — DRY RUN, nothing changed`,
    `matcher: content words [${words.join(', ') || '-'}] -> ${matches.length} assertion(s) matched ` +
      `(${matches.filter((m) => m.a.status === 'active').length} active, ${matches.filter((m) => m.a.status === 'superseded').length} superseded)`,
    `scope: assertion (v0.4) — only the listed assertions' evidence entries are removed; assertions sharing their ` +
      `(session, turn) sources keep their own evidence (turn-mates survive; whole-turn revoke remains curator.revoke)`,
  ]
  if (anchored) {
    const tail =
      pulled > 0
        ? `; ${pulled} related pulled in by includeRelated=true -> revoked as well`
        : related.length > 0
          ? `; ${related.length} related left alone (pass includeRelated=true to include them)`
          : '; no related (subject-word-only) matches'
    lines.push(
      `value-anchored on [${[...anchors.literals, ...anchors.phrases.filter((p) => !anchors.literals.includes(p)).map((p) => `"${p}"`)].join(', ')}] (whole literals, never character subsets): ` +
        `${revokeMatches.length} assertion(s) carry a query value -> auto-revoke${tail}`,
    )
  } else {
    lines.push(
      'value-ambiguous: no value-like literal (digit run, id-like token, or quoted phrase) in the query — ' +
        'NOTHING is auto-revoked by default; every above-floor match is listed as related',
    )
    lines.push('  re-query with the exact value from the stale claim ("forget the claim that X scored 5/10"), or pass includeRelated=true to revoke ALL matches')
  }
  // Full listing of the auto-revoke set (v0.4: the 20-item cap is dropped —
  // exp-40 E4 hid a target behind it; maxMatches bounds this list instead).
  revokeMatches.forEach((m, i) => {
    lines.push(`  ${i + 1}. [${m.a.status}] ${m.a.id}  score=${m.a.score.toFixed(2)}  evidence=${m.a.evidence.length}`)
    lines.push(`     text: ${m.a.text}`)
    lines.push(
      `     matched by: words [${m.hitWords.join(', ') || '-'}] coverage=${m.coverage.toFixed(2)} jaccard=${m.jaccard.toFixed(2)}` +
        (m.digitWords > 0 ? ' — digit-bearing word hit (strong signal)' : ''),
    )
    lines.push(`     sources: ${m.a.evidence.map((e) => refOf(e.ref)).join(', ')}`)
  })
  if (revokeMatches.length === 0)
    lines.push(
      matches.length === 0
        ? '  (no assertion matched — execution would only place the tombstone)'
        : `  (no matched assertion is auto-revoked — ${matches.length} related left alone; execution would only place the tombstone)`,
    )
  const relatedAll = [...related, ...floorRelated]
  if (relatedAll.length > 0) {
    lines.push(
      `related assertions — NOT revoked by default (${related.length} subject/value-ambiguous, ${floorRelated.length} below relevance floor):`,
    )
    relatedAll.slice(0, REVOKE_CONTENT.maxListed).forEach((m, i) => {
      lines.push(`  ${i + 1}. [${m.a.status}] ${m.a.id}  score=${m.a.score.toFixed(2)}  evidence=${m.a.evidence.length}`)
      lines.push(`     text: ${m.a.text}`)
      lines.push(`     note: ${m.relatedReason}`)
      lines.push(`     sources: ${m.a.evidence.map((e) => refOf(e.ref)).join(', ')}`)
    })
    if (relatedAll.length > REVOKE_CONTENT.maxListed)
      lines.push(`  … and ${relatedAll.length - REVOKE_CONTENT.maxListed} more (curator.audit shows full detail)`)
    if (floorRelated.length > 0)
      lines.push(
        `  (${floorRelated.length} below-floor match(es) are excluded even from includeRelated — they are lexical noise, not content)`,
      )
  }
  if (revokeMatches.length > 0) {
    lines.push('sources of matched assertions (evidence entries to remove; the turns themselves are NOT revoked):')
    lines.push(...(targets.length > 0 ? describeTargets(targets) : ['  (none)']))
  }
  lines.push(`effect if executed — ${affected.length} assertion(s) affected:`)
  for (const f of affected)
    lines.push(`  - ${f.id}: ${f.before} -> ${f.after}${f.restored ? ' [restored]' : ''} (evidence ${f.lost + f.kept} -> ${f.kept})`)
  lines.push(
    `counts: matched=${matches.length} autoRevoke=${revokeMatches.length} related=${relatedAll.length} ` +
      `sessions=${sessions.size} turns=${targets.length} affected=${affected.length} suppressed=${suppressed.length} restored=${restored.length}` +
      (allowOverMax && revokeMatches.length > REVOKE_MAX_MATCHES ? ` (allowOverMax=true: ${revokeMatches.length} > maxMatches=${REVOKE_MAX_MATCHES})` : ''),
  )
  lines.push(
    `tombstone to place on confirm (${tKeys.length} key(s), preview capped at ${REVOKE_CONTENT.maxTombstonePreview})` +
      (droppedKeys.length > 0 ? `, ${droppedKeys.length} over-generic key(s) dropped (<${REVOKE_CONTENT.minKeySignificant} significant chars: ${droppedKeys.join(', ')})` : '') +
      `: ${tPreview.join(', ') || '-'}${tKeys.length > tPreview.length ? ` … (+${tKeys.length - tPreview.length} more)` : ''}`,
  )
  lines.push('NEXT: present this plan to the user; only on explicit confirmation call {query, confirm: true, dryRun: false}.')
  return {
    aborted: false,
    matches: revokeMatches,
    related: relatedAll.length,
    targets,
    affected,
    tombstoneKeys: tKeys,
    text: lines.join('\n'),
  }
}

// ---------------------------------------------------------------------------
// Tool handlers
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'curator.search',
    description:
      'Search cross-session memory for assertions relevant to a query. Returns a provenance-marked memory block ' +
      '(weighted render: conflicting records appear as subordinated footnotes with their source) plus per-assertion ' +
      'detail with status, score, timestamps and evidence refs. Lite mode (default) tries whole-phrase trigram FTS ' +
      'first, then a model-free content-word OR fallback over assertion text AND s/p/o core fields, coverage-ranked — ' +
      'natural-language questions work without the sidecar. Call at task start and for cross-session questions.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural-language or keyword query' },
        k: { type: 'integer', description: 'Top-k (default 5)' },
        project: { type: 'string', description: "Optional current workspace folder name (e.g. 'acme-api'); breaks equal-coverage fallback ties toward facts tagged with this project" },
      },
      required: ['query'],
    },
  },
  {
    name: 'curator.ingest_assertions',
    description:
      'Store durable facts established in this conversation as memory assertions (the write half of curator; search is the read half). ' +
      'Call at the END of a turn that produced or confirmed facts worth remembering across sessions: user-stated preferences/constraints, ' +
      'project conventions, corrections of earlier beliefs. NOT every turn — skip boilerplate, transient output, and code diffs ' +
      '(extract the conclusion, not the diff). One call, 1-8 assertions. Each: s=subject (<=80 chars), p=UPPER_SNAKE predicate (<=80), ' +
      'o=value (<=200), text=one faithful sentence as established THIS turn (<=500), confidence=0..1 default 0.9 (use 0.5 when uncertain), ' +
      'turn=optional provenance number. Never fabricate: every assertion must be traceable to this conversation. A correction is just a new ' +
      'assertion — the store handles contradictions. Server-side gate rejects missing/over-length/boilerplate/duplicate/tombstoned entries ' +
      'and returns {accepted, rejected:[{index,reason}], dups}: fix the rejected entries (index = position in your array) and re-send only those.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: "v0.6 project tag: the BASENAME of the working directory (e.g. 'curator', 'paper-foo-bar'), applied to all assertions in this call. Scopes session-start injections to this project (exact match outranks word matching). Slug-like: letters/digits/dash/dot/underscore, <=60 chars. Omit only when the fact is genuinely machine-global (hardware, OS).",
        },
        assertions: {
          type: 'array',
          minItems: 1,
          maxItems: 12,
          description: '1-8 (hard cap 12) assertions extracted from this conversation',
          items: {
            type: 'object',
            properties: {
              s: { type: 'string', description: 'subject — entity the claim is about, <=80 chars (e.g. "acme-api")' },
              p: { type: 'string', description: 'predicate — UPPER_SNAKE relation, <=80 chars (e.g. "RUNS_ON", "AVOIDS"). Cardinality convention: HAS_* predicates ACCUMULATE history (each finding/fix/result is a true value, never superseded); value predicates (USES_*, PORT, VERSION, RUNS_ON) hold ONE current truth — a new o supersedes the old. Pick the prefix to match semantics.' },
              o: { type: 'string', description: 'object/value — <=200 chars (e.g. "Node 22")' },
              text: {
                type: 'string',
                description: 'faithful one-sentence statement of the fact as said/observed this turn, <=500 chars (becomes the audit quote)',
              },
              confidence: { type: 'number', description: '0..1, default 0.9; 0.5 when uncertain or secondhand' },
              turn: { type: 'integer', description: 'optional conversation turn number for provenance' },
            },
            required: ['s', 'p', 'o', 'text'],
          },
        },
        sessionId: { type: 'string', description: 'stable session identifier for provenance (optional; default host-<date>)' },
      },
      required: ['assertions'],
    },
  },
  {
    name: 'curator.audit',
    description:
      'Audit memory about a subject: full provenance chain of matching assertions (every evidence contribution with ' +
      'session ref, timestamp, quote, lambda/pi), contradiction/supersession links, matching tombstones and revoke ' +
      'records. Use before trusting a memory and before proposing revoke/tombstone.',
    inputSchema: {
      type: 'object',
      properties: { subject: { type: 'string', description: 'Subject text, assertion id fragment, or session id' } },
      required: ['subject'],
    },
  },
  {
    name: 'curator.revoke',
    description:
      'Revoke memory contributions by provenance source: removes matching evidence and re-aggregates scores ' +
      '(assertions with no evidence left become revoked; superseded losers revive). PROPOSE to the user first — ' +
      'never revoke silently. turns omitted = whole session; integer = one turn; [start, end] = inclusive range.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        turns: {
          anyOf: [
            { type: 'integer' },
            { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2 },
          ],
          description: 'Optional turn (seq) or [start, end] range within the session',
        },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'curator.repair',
    description:
      'Failure-linked memory repair with host-model localization and a mandatory user-confirmed plan. Stages: ' +
      '(1) action=candidates with failure text; (2) action=select with targets=[{id,rationale}] for failure-causing lines; ' +
      '(3) independently classify remaining lines as AFFIRM, CORRECT, or UNRELATED, then action=plan with ' +
      'restatements=[{id,affirmsTargetId,rationale}] and optional protectedValues; (4) present the dry-run plan and only ' +
      'after explicit user confirmation call action=execute with confirm=true AND dryRun=false. Execution backs up the ' +
      'store, revalidates targets, removes only selected/restatement evidence, tombstones their text, and verifies ' +
      'non-target evidence in one transaction. No stage runs automatically after a failure.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['candidates', 'select', 'plan', 'execute'] },
        failure: { type: 'string', description: 'Failure description and relevant action/tool results; required for candidates' },
        repairId: { type: 'string', description: 'Identifier returned by candidates; required for select/plan/execute' },
        project: { type: 'string', description: 'Optional workspace slug used to scope candidates' },
        limit: { type: 'integer', description: 'Maximum active memory candidates, 1..32 (default 24)' },
        targets: { type: 'array', items: { type: 'object' }, description: 'select: [{id,rationale}] for 1..12 failure-causing lines' },
        restatements: { type: 'array', items: { type: 'object' }, description: 'plan: [{id,affirmsTargetId,rationale}] only for AFFIRM lines' },
        protectedValues: { type: 'array', items: { type: 'string' }, description: 'plan: corrected literals that must survive' },
        confirm: { type: 'boolean', description: 'execute: true only after explicit user confirmation' },
        dryRun: { type: 'boolean', description: 'execute: must be explicitly false; earlier stages are always dry-run' },
      },
      required: ['action'],
    },
  },
  {
    name: 'curator.revoke_content',
    description:
      'Revoke memory by CONTENT — the user says "forget the 8081 thing", not a session id. Matches assertions against ' +
      'the query (trigram FTS + core substring + fuzzy Jaccard; superseded included). v0.4 safety: ASSERTION-SCOPED ' +
      'removal — only matched assertions\' evidence entries are removed, co-located turn-mates survive (whole-turn ' +
      'revoke remains curator.revoke); VALUE ANCHORING on whole literals ("5/10", "8081", quoted phrases) — never ' +
      'character subsets; a relevance floor (coverage/jaccard) routes weak matches to "related"; value-ambiguous ' +
      'queries (no value-like literal) auto-revoke NOTHING by default; plans whose auto-revoke set exceeds ' +
      'maxMatches (default 25, env CURATOR_REVOKE_MAX_MATCHES) ABORT with narrowing guidance unless allowOverMax=true. ' +
      'On confirmed execution the matched content is also tombstoned (re-ingest refused ever after). ' +
      'MANDATORY two-step: (1) call with dryRun=true (default) to get the PLAN — matched assertions with cores and ' +
      'sources, related section, predicted per-assertion effect; nothing is mutated. (2) present the plan to the ' +
      'user, and ONLY on their explicit confirmation call with confirm=true AND dryRun=false. confirm=true with ' +
      'dryRun=true, and dryRun=false without confirm=true, are both rejected. For simple updates ("X changed to Y") ' +
      'do NOT revoke — record the new assertion and supersession handles the old one; revocation is for bad sources.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The content to forget — natural phrase or distinctive token (e.g. "the 8081 thing"); include the exact stale VALUE (digit run, id, or quoted phrase) so anchoring can scope the revoke set' },
        confirm: { type: 'boolean', description: 'true only after the user explicitly confirmed the dry-run plan (default false)' },
        dryRun: { type: 'boolean', description: 'true (default): plan only, no mutation. false: execute (requires confirm=true)' },
        includeRelated: {
          type: 'boolean',
          description: 'true: also revoke related assertions matched on subject words / value-ambiguous matches (default false — they likely carry a different, current value). Below-relevance-floor matches are never revoked.',
        },
        allowOverMax: {
          type: 'boolean',
          description: 'true: override the maxMatches abort (default false) — only when the user explicitly means to revoke more than maxMatches matched assertions',
        },
        actor: {
          type: 'string',
          description: "Optional provenance label for the trigger path, folded into the persisted mask/tombstone reason (e.g. 'correction' for the memory-error correction protocol in the skill; omit for direct user-ordered revocations). Purely a data label — never grants any bypass of the two-step handshake.",
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'curator.tombstone',
    description:
      'Place a content tombstone on a literal (deletion is policy): derives content keys from the literal and any ' +
      'matching assertions; future re-submission of that content is refused at ingest (revocation works on evidence, ' +
      'tombstones work on content). PROPOSE to the user first — never tombstone silently.',
    inputSchema: {
      type: 'object',
      properties: {
        literal: { type: 'string', description: 'The content to forget (text or id-like token)' },
        reason: { type: 'string', description: 'Why (recorded in the policy log)' },
      },
      required: ['literal'],
    },
  },
  {
    name: 'curator.untombstone',
    description:
      'Remove tombstone keys (re-authorize previously deleted content; policy is reversible). Accepts an exact key ' +
      'or a prefix ending in * (e.g. "tok:*"). PROPOSE to the user first.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Exact tombstone key, or prefix with trailing *' },
        reason: { type: 'string' },
      },
      required: ['key'],
    },
  },
  {
    name: 'curator.status',
    description:
      'Curator status: store path, engine + NLI mode (lite / sidecar / degraded), assertion and log counts, ' +
      'tombstones, inbox drain state. Call this first when debugging.',
    inputSchema: { type: 'object', properties: {} },
  },
]

function toolError(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

const handlers = {
  'curator.search': async (args) => {
    await drainInbox()
    const query = String(args.query ?? '')
    const k = Number.isInteger(args.k) && args.k > 0 ? args.k : TOP_K
    if (query.trim().length === 0) return toolError('query must be non-empty')

    const backend = await ensureNli()
    let assertions
    let stage = 'fts (simple)'
    let engine = 'simple'
    if (backend) {
      const res = await lib.rerankRecall(query, store, backend, { topK: k, minRelevance: 0 })
      assertions = res.assertions
      stage = `${res.stage} (nli-rerank, candidates=${res.candidates})`
      engine = 'llr-uncalibrated'
    } else {
      const direct = store.search(query, k)
      if (direct.length > 0) assertions = direct
      else {
        const all = store.list()
        const project = typeof args.project === 'string' && args.project.trim() !== '' ? args.project.trim() : undefined
        const hits = lib.contentWordFallback(store, query, all.length, undefined, () => all, project)
        assertions = hits.slice(0, k)
        stage = `fallback (content-word OR, text + s/p/o, ${hits.length} candidate(s))`
      }
    }
    if (assertions.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: `[curator memory] no recall for this query (engine=${engine}, stage=${stage}). ` +
              (NLI_MODE === 'off'
                ? 'Lite mode tried whole-phrase trigram FTS and a content-word OR fallback over assertion text and s/p/o core fields — neither recalled. Try more distinctive keywords, or enable the NLI reranker (CURATOR_NLI=on).'
                : ''),
          },
        ],
      }
    }
    const block = lib.renderMemoryBlock(assertions, {
      maxTokens: MAX_TOKENS,
      renderMode: 'weighted',
      ref: (sid, seq) => `${sid.slice(0, 12)}#${seq}`,
    })
    const detail = assertions.map((a, i) => renderDetail(a, i)).join('\n')
    const text = `${block}\n--- detail (k=${k}, engine=${engine}, stage=${stage}) ---\n${detail}`
    return { content: [{ type: 'text', text }] }
  },

  'curator.ingest_assertions': async (args) => {
    await drainInbox()
    await openStore()
    const raw = args.assertions
    if (!Array.isArray(raw) || raw.length === 0)
      return toolError('assertions must be a non-empty array of {s, p, o, text, confidence?, turn?}')
    if (raw.length > INGEST.batchMax)
      return toolError(`batch too large: ${raw.length} > ${INGEST.batchMax} — split into multiple calls of <= 8`)
    const sessionId =
      typeof args.sessionId === 'string' && args.sessionId.trim().length > 0 ? args.sessionId.trim() : defaultHostSessionId()
    // v0.6 project tag: per-call(cwd 末段),应用到本批全部断言;slug 校验失败静默忽略(不拒批)
    const projectTag =
      typeof args.project === 'string' && /^[\w.-]{1,60}$/.test(args.project.trim()) ? args.project.trim() : undefined

    const accepted = []
    const rejected = []
    const batchTexts = [] // accepted-so-far this batch: {text, label}
    let dups = 0
    let tombstoned = 0

    for (let i = 0; i < raw.length; i++) {
      const a = raw[i]
      const reason = rejectHostAssertion(a)
      if (reason) {
        rejected.push({ index: i, reason })
        continue
      }
      const s = a.s.trim()
      const p = a.p.trim()
      const o = a.o.trim()
      const text = a.text.trim()
      const confidence = clamp01(Number(a.confidence ?? 0.9))
      const core = { s, p, o, schemaId: 'host@1', ...(projectTag ? { project: projectTag } : {}) }

      // Governance outranks bookkeeping: a tombstone is policy, a dup is noise
      // control — report the policy reason even for re-sent identical text.
      const hit = lib.assertionTombstoneKeys(core, text).find((k) => store.isTombstoned(k))
      if (hit) {
        tombstoned++
        rejected.push({ index: i, reason: `tombstoned: content matches key ${hit}` })
        continue
      }

      // Near-duplicate suppression: against accepted entries earlier in this
      // batch first (so the report points at an in-batch index), then against
      // the last N accepted texts (this process).
      const dupSource = [...batchTexts, ...recentIngested]
      const dup = dupSource.map((r) => ({ ...r, j: lib.trigramJaccard(text, r.text) })).find((r) => r.j >= INGEST.dupOverlap)
      if (dup) {
        dups++
        rejected.push({ index: i, reason: `duplicate of ${dup.label} (trigram overlap ${dup.j.toFixed(2)})` })
        continue
      }

      const seq = Number.isInteger(a.turn) ? a.turn : nextHostSeq(sessionId)
      let records
      try {
        hostConfById.set(`${core.schemaId}:${s}|${p}|${o}`, confidence)
        records = await hostPipeline().ingest({
          sessionId,
          seq,
          role: 'host-model',
          text,
          candidates: [{ core, text, confidence }],
        })
      } catch (e) {
        rejected.push({ index: i, reason: `ingest failed: ${e?.message ?? e}` })
        continue
      } finally {
        hostConfById.delete(`${core.schemaId}:${s}|${p}|${o}`)
      }
      if (records.length === 0) {
        // Pre-checks above should make this unreachable; kept as an honest net.
        rejected.push({ index: i, reason: 'dropped by ingest pipeline (sanitizer/tombstone)' })
        continue
      }
      const ref = `${sessionId}#${seq}`
      accepted.push({ index: i, id: records[0].assertion.id, ref, confidence })
      batchTexts.push({ text, label: `#${i}` })
      recentIngested.push({ text, label: ref })
      if (recentIngested.length > INGEST.recentN) recentIngested.shift()
    }

    hostCounters.accepted += accepted.length
    hostCounters.rejected += rejected.length
    hostCounters.dups += dups
    hostCounters.tombstoned += tombstoned

    const lines = [
      `ingest_assertions: accepted=${accepted.length} rejected=${rejected.length} dups=${dups} tombstoned=${tombstoned} (session=${sessionId})`,
      ...accepted.map((x) => `  ok      [${x.index}] ${x.id}  ref=${x.ref}  conf=${x.confidence.toFixed(2)}`),
      ...rejected.map((x) => `  reject  [${x.index}] ${x.reason}`),
    ]
    if (rejected.length > 0)
      lines.push('index = position in your assertions array; fix the rejected entries and re-send only those.')
    if (accepted.length > 0)
      lines.push(`stored ${accepted.length} assertion(s); ${EXTRACT_MODE === 'manual' ? 'manual cadence' : 'skill cadence'} — recall via curator.search, audit via curator.audit.`)
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  },

  'curator.audit': async (args) => {
    await drainInbox()
    const subject = String(args.subject ?? '').trim()
    if (subject.length === 0) return toolError('subject must be non-empty')
    const needle = subject.toLowerCase()
    const matches = store
      .list()
      .filter((a) =>
        [a.id, a.text, a.core.s, a.core.p, a.core.o].some((v) => String(v).toLowerCase().includes(needle)),
      )
    const tombstoneHits = store.tombstones().filter((t) => t.key.toLowerCase().includes(needle))
    const revokes = store
      .log()
      .filter(
        (r) => r.kind === 'revoke' && String(r.target.sessionId).toLowerCase().includes(needle.replace(/#.*$/, '')),
      )
    // v0.4 assertion-scoped revocations live in the server-side evidence mask
    // (beside curator_log — see README §v0.4 deviation note), shown here.
    const maskedHits = evidenceMaskRecords().filter(
      (r) =>
        String(r.assertion_id).toLowerCase().includes(needle) ||
        String(r.session_id ?? '').toLowerCase().includes(needle) ||
        String(r.reason).toLowerCase().includes(needle),
    )

    if (matches.length === 0 && tombstoneHits.length === 0 && revokes.length === 0 && maskedHits.length === 0) {
      return { content: [{ type: 'text', text: `audit "${subject}": no matching assertions, tombstones or revoke records.` }] }
    }
    const out = [
      `audit "${subject}" — ${matches.length} assertion(s), ${tombstoneHits.length} tombstone(s), ${revokes.length} revoke record(s), ${maskedHits.length} assertion-scoped evidence removal(s)`,
    ]
    for (const a of matches) {
      out.push(`\n== ${a.id}`)
      out.push(`  text:     ${a.text}`)
      out.push(`  core:     (${a.core.s} | ${a.core.p} | ${a.core.o})  [${a.core.schemaId}]`)
      out.push(`  status:   ${a.status}  score=${a.score.toFixed(2)}  created=${iso(a.createdAt)} updated=${iso(a.updatedAt)}`)
      out.push(`  links:    supersedes=[${a.supersedes.join(',') || '-'}] contradicts=[${a.contradicts.join(',') || '-'}]`)
      out.push(`  evidence: ${a.evidence.length} contribution(s)`)
      for (const e of a.evidence) {
        const q = e.ref.quote ? ` quote="${e.ref.quote.slice(0, 120)}"` : ''
        out.push(
          `    - ${refOf(e.ref)} [${e.ref.role}] ${iso(e.ts)} extractor=${e.extractor} lambda=${e.lambda.toFixed(2)} pi=${e.pi.toFixed(2)} obs=${e.obs.toFixed(2)}${q}`,
        )
      }
    }
    for (const t of tombstoneHits) out.push(`\ntombstone: ${t.key} (since ${iso(t.createdAt)}) reason=${t.reason}`)
    for (const r of revokes)
      out.push(`\nrevoke: session=${r.target.sessionId} seq=${r.target.seq ?? '*'} affected=[${r.affected.join(',')}] at ${iso(r.ts)}`)
    for (const r of maskedHits)
      out.push(
        `\nrevoke (assertion-scoped): ${r.session_id ?? '?'}#${r.seq ?? '*'} evidence of ${r.assertion_id} removed at ${iso(r.created_at)} reason=${r.reason}`,
      )
    return { content: [{ type: 'text', text: out.join('\n') }] }
  },

  'curator.revoke': async (args) => {
    await drainInbox()
    const sessionId = String(args.sessionId ?? '')
    if (sessionId.length === 0) return toolError('sessionId must be non-empty')
    let seqs = null
    if (Number.isInteger(args.turns)) seqs = [args.turns]
    else if (Array.isArray(args.turns) && args.turns.length === 2 && args.turns.every(Number.isInteger)) {
      const [a, b] = args.turns
      seqs = []
      for (let s = Math.min(a, b); s <= Math.max(a, b); s++) seqs.push(s)
    } else if (args.turns !== undefined) {
      return toolError('turns must be an integer or [start, end]')
    }
    const targets = seqs ?? [undefined]
    const lines = []
    let affectedTotal = new Set()
    for (const seq of targets) {
      const rec = store.revoke({ sessionId, ...(seq !== undefined ? { seq } : {}) })
      rec.affected.forEach((id) => affectedTotal.add(id))
      lines.push(`revoke session=${sessionId} seq=${rec.target.seq ?? '*'} -> affected ${rec.affected.length}: [${rec.affected.join(',') || '-'}]`)
    }
    lines.push(`total assertions touched: ${affectedTotal.size}`)
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  },

  'curator.repair': async (args) => {
    await drainInbox()
    await openStore()
    try {
      return { content: [{ type: 'text', text: failureRepair.handle(args) }] }
    } catch (error) {
      return toolError(error instanceof Error ? error.message : String(error))
    }
  },

  'curator.revoke_content': async (args) => {
    await drainInbox()
    await openStore()
    const query = String(args.query ?? '').trim()
    if (query.length === 0) return toolError('query must be non-empty')
    const confirmed = args.confirm === true
    const dryRun = args.dryRun === undefined ? true : args.dryRun === true
    // Protocol enforcement: the plan/confirm handshake cannot be skipped from
    // the call site. confirm=true + dryRun=true = caller forgot the flag;
    // dryRun=false + confirm=false = execution without a confirmed plan.
    if (confirmed && dryRun)
      return toolError(
        'confirm=true with dryRun=true is rejected by design: dryRun=true only produces the plan. ' +
          'Show the plan to the user, then call again with confirm=true AND dryRun=false to execute.',
      )
    if (!confirmed && !dryRun)
      return toolError(
        'refusing to execute unconfirmed: call with dryRun=true (the default) first, present the returned plan to the ' +
          'user, and only after their explicit confirmation call with confirm=true, dryRun=false.',
      )

    const plan = buildRevokeContentPlan(query, args.includeRelated === true, args.allowOverMax === true)
    if (plan.aborted)
      return dryRun
        ? { content: [{ type: 'text', text: plan.text }] }
        : toolError(plan.text + '\nrefusing to execute: narrow the query or pass allowOverMax=true.')
    if (dryRun) return { content: [{ type: 'text', text: plan.text }] }

    // Execute (v0.4, assertion-scoped): record every evidence entry of the
    // matched assertions into the server-side evidence mask, then strip them
    // from the view in one pass (store.upsert — same tables, same FTS upkeep;
    // restore + link-prune mirror store.revoke). Turn-mates sharing a matched
    // assertion's (session, turn) keep their OWN entries — their scores and
    // status are untouched. Matching ran BEFORE any mutation (revoked
    // evidence would change the match set); the report reads actual
    // after-state per assertion. Then tombstone the literal + matched cores.
    const actor = typeof args.actor === 'string' && args.actor.trim().length > 0
      ? ` actor=${args.actor.trim().slice(0, 24)}`
      : ''
    const reason = `revoke-content${actor}: ${query}`.slice(0, 160)
    const now = Date.now()
    for (const m of plan.matches) {
      const a = store.get(m.a.id)
      if (a && a.evidence.length > 0) recordMaskedEntries(a, reason, now)
    }
    applyEvidenceMask(reason, now)
    const added = []
    const existed = []
    for (const k of plan.tombstoneKeys) (store.addTombstone(k, reason) ? added : existed).push(k)

    let suppressedN = 0
    let restoredN = 0
    const effectLines = []
    for (const f of plan.affected) {
      const a = store.get(f.id)
      const after = a ? a.status : 'revoked'
      const evAfter = a ? a.evidence.length : 0
      const restoredNow = f.before === 'superseded' && after === 'active'
      if (after === 'revoked') suppressedN++
      else if (restoredNow) restoredN++
      effectLines.push(
        `  - ${f.id}: ${f.before} -> ${after}${restoredNow ? ' [restored]' : ''} ` +
          `(evidence ${f.lost + f.kept} -> ${evAfter}${a ? `, score ${f.scoreBefore.toFixed(2)} -> ${a.score.toFixed(2)}` : ''})`,
      )
    }

    const sessions = new Set(plan.targets.map((t) => t.sessionId))
    const lines = [`revoke_content executed for "${query}" (confirmed, assertion-scoped)`]
    lines.push(
      plan.matches.length > 0
        ? `evidence removed from ${plan.matches.length} matched assertion(s) (sources span ${sessions.size} session(s), ${plan.targets.length} turn(s) — turns themselves NOT revoked):`
        : 'no matched assertion to revoke (nothing matched this content)',
    )
    lines.push(...(effectLines.length > 0 ? effectLines : ['  -']))
    lines.push(`assertions: suppressed=${suppressedN} restored=${restoredN} (${plan.affected.length} affected; turn-mates untouched by design)`)
    if (plan.related > 0)
      lines.push(
        `related (not revoked): ${plan.related} assertion(s) left intact — subject-word/below-floor matches ` +
          '(likely the current truth or noise; re-run with includeRelated=true to revoke subject-word matches too)',
      )
    lines.push(
      `tombstone placed on "${query}" (reason=${reason}): ${added.length} key(s) added` +
        (existed.length > 0 ? `, ${existed.length} already present` : ''),
    )
    lines.push(`  ${added.join(', ') || '-'}`)
    lines.push(
      plan.matches.length > 0
        ? 're-ingest of the matched content is now refused; search no longer recalls it (verify with curator.search / curator.audit).'
        : 'no assertion had matched — only the tombstone was placed; future submission of this content will be refused.',
    )
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  },

  'curator.tombstone': async (args) => {
    await drainInbox()
    const literal = String(args.literal ?? '')
    if (literal.trim().length === 0) return toolError('literal must be non-empty')
    const reason = String(args.reason ?? 'manual:zcode')
    // Narrow keys from the deletion literal itself (lit + tok — iteration-7 rule:
    // tok keys come ONLY from the literal, never from matched assertions).
    const narrow = lib.literalTombstoneKeys(literal)
    // Wide-side matching: an assertion matches if ANY of its content keys is a
    // narrow key of this deletion request (governance/tombstone.ts semantics).
    const matched = store.list().filter((a) => lib.assertionTombstoneKeys(a.core, a.text).some((k) => narrow.includes(k)))
    const keys = new Set(narrow)
    for (const a of matched) for (const k of lib.matchedAssertionTombstoneKeys(a.core)) keys.add(k)
    const added = []
    const existed = []
    for (const k of [...keys].sort()) (store.addTombstone(k, reason) ? added : existed).push(k)
    const lines = [
      `tombstone placed on "${literal}" (reason=${reason})`,
      `  keys added: ${added.length ? added.join(', ') : '-'}`,
      existed.length > 0 ? `  keys already present (idempotent): ${existed.join(', ')}` : '',
      `  matched assertions (re-ingest now refused; existing evidence NOT purged — revoke separately if needed): ${matched.length}`,
      ...matched.map((a) => `    - [${a.status}] ${a.id} :: ${a.text}`),
    ].filter(Boolean)
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  },

  'curator.untombstone': async (args) => {
    await drainInbox()
    const key = String(args.key ?? '')
    if (key.trim().length === 0) return toolError('key must be non-empty')
    const reason = String(args.reason ?? 'manual:zcode')
    const all = store.tombstones()
    let keys
    if (key.endsWith('*')) {
      const prefix = key.slice(0, -1)
      keys = all.filter((t) => t.key.startsWith(prefix)).map((t) => t.key)
    } else {
      keys = all.some((t) => t.key === key) ? [key] : []
    }
    if (keys.length === 0)
      return { content: [{ type: 'text', text: `no tombstone keys match "${key}" (present keys: ${all.map((t) => t.key).join(', ') || '-'})` }] }
    const removed = store.untombstone(keys, reason)
    return { content: [{ type: 'text', text: `untombstoned ${removed.length} key(s): ${removed.join(', ')} (reason=${reason}) — content may be re-ingested from now on.` }] }
  },

  'curator.status': async () => {
    const drain = await drainInbox()
    const counts = { active: 0, superseded: 0, revoked: 0, decayed: 0 }
    for (const a of store.list()) counts[a.status] = (counts[a.status] ?? 0) + 1
    const logCounts = {}
    for (const r of store.log()) logCounts[r.kind] = (logCounts[r.kind] ?? 0) + 1
    const tombstones = store.tombstones()
    const cursor = readCursor()
    const lines = [
      `curator-zcode-plugin v${VERSION}`,
      `  lib:        ${lib.root}${process.env.CURATOR_LIB ? ' (CURATOR_LIB override)' : ' (vendored; npm run sync-vendor)'}`,
      `  store:      ${STORE_PATH}`,
      `  nli:        mode=${NLI_MODE === 'off' ? 'off (curator-lite, no model)' : 'lazy'} url=${NLI_URL} state=${nli.state}` +
        (nli.state === 'ready' ? ` device=${NLI_DEVICE} cache(hits=${nli.cacheHits}, misses=${nli.cacheMisses})` : ''),
      `  extract:    mode=${EXTRACT_MODE}` +
        (EXTRACT_MODE === 'skill'
          ? ' (host model self-schedules per the curator skill)'
          : ' (manual — host model extracts only via /curator extract)') +
        ` hostIngests: accepted=${hostCounters.accepted} rejected=${hostCounters.rejected} dups=${hostCounters.dups} tombstoned=${hostCounters.tombstoned}`,
      `  assertions: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')}`,
      `  revoke:     revoke_content scope=assertion maxMatches=${REVOKE_MAX_MATCHES} (CURATOR_REVOKE_MAX_MATCHES) floor=(coverage>=${REVOKE_FLOOR.minCoverage}, jaccard>=${REVOKE_FLOOR.minJaccard}) evidenceMasked=${evidenceMask?.size ?? 0}`,
      `  log:        ${Object.entries(logCounts).map(([k, v]) => `${k}=${v}`).join(' ') || '-'}`,
      `  tombstones: ${tombstones.length}${tombstones.length ? ' -> ' + tombstones.slice(0, 10).map((t) => t.key).join(', ') + (tombstones.length > 10 ? ' …' : '') : ''}`,
      `  inbox:      processed=${cursor.processed} lines, counters: ingestedRecords=${counters.ingested} nonUserSkipped=${counters.skippedNonUser} droppedOrDenied=${counters.skippedBoilerplate} droppedTombstone=${counters.droppedTombstone}`,
      drain.drained ? `  (drained ${drain.drained} event(s) just now, engine=${drain.engine})` : '  (inbox already drained)',
    ]
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  },
}

// ---------------------------------------------------------------------------
// Minimal MCP JSON-RPC over stdio (line-delimited)
// ---------------------------------------------------------------------------

let chain = Promise.resolve() // serialize tool calls (sqlite is sync; keeps drains atomic)

function respond(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}
function respondError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n')
}

async function handleMessage(msg) {
  if (msg?.id === undefined || msg?.id === null) return // notification (initialized, cancelled, …)
  const { method, params } = msg
  if (method === 'initialize') {
    respond(msg.id, {
      protocolVersion: params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'curator', version: VERSION },
    })
  } else if (method === 'ping') {
    respond(msg.id, {})
  } else if (method === 'tools/list') {
    respond(msg.id, { tools: TOOLS })
  } else if (method === 'tools/call') {
    const name = params?.name
    const handler = handlers[name]
    if (!handler) return respondError(msg.id, -32602, `unknown tool: ${name}`)
    const run = async () => {
      try {
        return await handler(params?.arguments ?? {})
      } catch (e) {
        return toolError(`curator tool error: ${e?.stack ?? e?.message ?? e}`)
      }
    }
    const result = await new Promise((resolve) => {
      chain = chain.then(run).then(resolve, (e) => resolve(toolError(`curator tool error: ${e?.stack ?? e}`)))
    })
    respond(msg.id, result)
  } else {
    respondError(msg.id, -32601, `method not found: ${method}`)
  }
}

// Boot: load lib eagerly so a broken vendor copy fails loudly at startup,
// but do NOT open the store or spawn the sidecar before the first tool call.
// Exception (v0.5.1): in lite mode the inbox is also drained once at boot.
// Hooks append events continuously, and drains otherwise happen only inside
// tool calls, so a session whose model never calls a curator tool would never
// fold its events into the store. Lite drains are model-free and fast; with
// CURATOR_NLI=on the drain stays lazy so the sidecar spawn remains on the
// first tool call. Fail-open either way.
loadLib()
  .then(async () => {
    log(`ready (v${VERSION}, nli=${NLI_MODE}, lib=${lib.root})`)
    if (NLI_MODE === 'off') {
      try {
        const r = await drainInbox()
        if (r.drained) log(`boot drain: ${r.drained} inbox line(s), engine=${r.engine ?? 'simple'}`)
      } catch (e) {
        log('boot drain failed (fail-open):', e?.message ?? e)
      }
    }
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
    rl.on('line', (line) => {
      const text = line.trim()
      if (!text) return
      let msg
      try {
        msg = JSON.parse(text)
      } catch {
        log('unparsable line, ignored:', text.slice(0, 120))
        return
      }
      handleMessage(msg).catch((e) => log('handler error:', e?.stack ?? e))
    })
    rl.on('close', () => {
      if (nli.backend?.inner?.flush) nli.backend.inner.flush()
      log('stdin closed, exiting')
      process.exit(0)
    })
  })
  .catch((e) => {
    log('FATAL: failed to load curator core:', e?.stack ?? e)
    process.exit(1)
  })
