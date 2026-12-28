// curator-embed.mjs — embed curator into any JS/TS agent or harness (v0.5).
//
// Design: ONE implementation, many transports. The v0.4 stdio server
// (../zcode-plugin/mcp/curator-server.mjs) holds every governance semantic
// (value-anchored revoke_content, evidence mask, content-word search
// fallback, tombstones). This module embeds it as a persistent child process
// speaking plain JSON-RPC (initialize + tools/call) — no MCP client library,
// no per-call handshake, no context-window cost until YOU decide to inject.
//
// The three seams of an embedded memory (wire these into the harness loop):
//   1. context assembly  → await mem.contextBlock(query)   // inject the
//      rendered block into the system prompt / messages; recall is then
//      deterministic, not model-voluntary.
//   2. turn capture      → await mem.ingest({sessionId, seq, text, cwd})
//      (appends the inbox contract line; the child drains it on next call).
//      Durable-fact extraction stays with the host model per the skill
//      protocol (curator.ingest_assertions), or seed-gated in lite mode.
//   3. governance        → await mem.revokeContent(...) / tombstone(...) /
//      revoke(...) / audit(...) — same v0.4 semantics as the ZCode plugin.
//
// Env: CURATOR_HOME (default ~/.curator), CURATOR_NLI (off default),
//      CURATOR_SERVER (path override for the server entry).
// Fail-open: every method degrades to a no-op/empty result if the child
// dies; the child is restarted lazily on next call.

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = process.env.CURATOR_HOME ?? join(homedir(), '.curator')
const SERVER =
  process.env.CURATOR_SERVER ??
  join(HERE, '..', 'zcode-plugin', 'mcp', 'curator-server.mjs')

export class CuratorMemory {
  constructor(opts = {}) {
    this.home = opts.home ?? HOME
    this.serverPath = opts.serverPath ?? SERVER
    this.env = { ...process.env, CURATOR_HOME: this.home, ...(opts.env ?? {}) }
    if (opts.nli) this.env.CURATOR_NLI = opts.nli
    this._child = null
    this._id = 0
    this._pending = new Map() // id -> {resolve, reject}
    this._buffer = ''
  }

  // ---------------------------------------------------------------- child
  _start() {
    if (this._child && !this._child.killed) return this._ready
    this._child = spawn(process.execPath, [this.serverPath], {
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this._child.stdout.setEncoding('utf8')
    this._child.stdout.on('data', (d) => this._onStdout(d))
    this._child.stderr.on('data', () => {}) // server logs are non-fatal
    const child = this._child
    child.on('exit', () => {
      for (const { reject } of this._pending.values())
        reject(new Error('curator child exited'))
      this._pending.clear()
      this._child = null
      this._ready = null
    })
    this._ready = this._rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'curator-embed', version: '0.5.0' },
    })
      .then(() => this._notify('notifications/initialized'))
      .catch(() => {})
    return this._ready
  }

  _onStdout(d) {
    this._buffer += d
    let nl
    while ((nl = this._buffer.indexOf('\n')) >= 0) {
      const line = this._buffer.slice(0, nl)
      this._buffer = this._buffer.slice(nl + 1)
      if (!line.trim()) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      if (msg.id && this._pending.has(msg.id)) {
        const { resolve, reject } = this._pending.get(msg.id)
        this._pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message ?? 'rpc error'))
        else resolve(msg.result)
      }
    }
  }

  _rpc(method, params) {
    return new Promise((resolve, reject) => {
      if (!this._child) return reject(new Error('child not running'))
      const id = ++this._id
      this._pending.set(id, { resolve, reject })
      this._child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      setTimeout(() => {
        if (this._pending.has(id)) {
          this._pending.delete(id)
          reject(new Error(`rpc timeout: ${method}`))
        }
      }, 60_000).unref()
    })
  }

  _notify(method) {
    this._child?.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n')
  }

  async _call(tool, args = {}) {
    try {
      await this._start()
      const res = await this._rpc('tools/call', { name: tool, arguments: args })
      const text = (res?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
      return { ok: !res?.isError, text }
    } catch (e) {
      if (process.env.CURATOR_EMBED_DEBUG) console.error('[curator-embed]', tool, String(e?.message ?? e))
      return { ok: false, text: '' } // fail-open: memory must never break the host
    }
  }

  // ---------------------------------------------------------------- seams
  /** Seam 1 — recall. Returns the rendered memory block (string, possibly
   *  empty) for injection into the context. `query` is a short, content-
   *  bearing phrase (task subject / project / question). */
  async contextBlock(query, opts = {}) {
    const r = await this._call('curator.search', { query, k: opts.k ?? 5 })
    // The server returns block + '--- detail' section; injection wants the block.
    const cut = r.text.indexOf('\n--- detail')
    return { ok: r.ok, block: (cut > 0 ? r.text.slice(0, cut) : r.text).trim() }
  }

  /** Seam 2 — capture. Appends the inbox contract line; the child drains it
   *  on the next RPC (status/search/...). Fail-open by design. */
  async ingest({ sessionId, seq, text, cwd }) {
    try {
      const line =
        JSON.stringify({
          ts: Date.now(),
          hook: 'UserPromptSubmit',
          payload: { session_id: String(sessionId), prompt: String(text), cwd },
        }) + '\n'
      mkdirSync(join(this.home, 'inbox'), { recursive: true })
      appendFileSync(join(this.home, 'inbox', 'events.jsonl'), line)
      await this._call('curator.status', {}) // drain
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }

  /** Host-model durable-fact recording (the skill protocol's main path). */
  async ingestAssertions(payload) {
    return this._call('curator.ingest_assertions', payload)
  }

  // ----------------------------------------------------------- governance
  repair(payload) {
    return this._call('curator.repair', payload)
  }
  search(query, opts = {}) {
    return this._call('curator.search', { query, k: opts.k ?? 5 })
  }
  audit(subject) {
    return this._call('curator.audit', { subject })
  }
  /** Executes directly (the server has no dry-run for source revocation);
   *  host harnesses should show the audit trail and ask the user first. */
  revoke({ sessionId, turns }) {
    return this._call('curator.revoke', { sessionId, turns })
  }
  revokeContent({ query, confirmed = false, includeRelated = false, allowOverMax = false }) {
    return this._call('curator.revoke_content', {
      query, confirm: confirmed, dryRun: !confirmed, includeRelated, allowOverMax,
    })
  }
  tombstone(literal) {
    return this._call('curator.tombstone', { literal })
  }
  untombstone(key) {
    return this._call('curator.untombstone', { key })
  }
  status() {
    return this._call('curator.status', {})
  }

  async close() {
    if (this._child) {
      this._child.stdin.end()
      this._child.kill()
      this._child = null
    }
  }
}
