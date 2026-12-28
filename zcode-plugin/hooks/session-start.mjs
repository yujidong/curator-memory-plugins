// session-start.mjs — SessionStart hook, v0.5 MEMORY INJECTION (fail-open).
//
// Verified semantics (zcode-guide/diagnosing-hooks): hook stdout parsed as
// STRICT JSON; `additionalContext` is injected into the conversation. On any
// error we print nothing and exit 0 — a memory must never block a session.
//
// v0.5 renders the top-N most-established active assertions (by live simple
// score, query-free — "what is firmly on record here") plus a one-line usage
// hint, capped to ~300 tokens. Known nuance: reads the store directly, so
// evidence-masked entries (post revoke_content) still count toward scores
// until the MCP server rewrites the view; harmless for a session-start
// digest. Per-project (cwd-filtered) blocks are the v0.6 plan.
//
// stdin : SessionStart payload JSON ({source, cwd?, ...} — drained, cwd unused in v0.5)
// stdout: {"additionalContext": "<memory block>"} or nothing. exit 0 always.
import { appendFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = process.env.CURATOR_HOME ?? join(homedir(), '.curator')
const STORE_PATH = process.env.CURATOR_STORE ?? join(HOME, 'store.db')

const watchdog = setTimeout(() => process.exit(0), 8000)
try {
  let raw = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) raw += chunk // drain

  if (!existsSync(STORE_PATH)) process.exit(0) // fresh install: nothing to say

  const libDir = join(HERE, '..', 'vendor', 'curator-lib')
  const mod = (p) => import(pathToFileURL(join(libDir, p)).href)
  const { SqliteCuratorStore } = await mod('store/sqlite-store.js')
  const { SimpleScorer } = await mod('scoring/simple.js')
  const { renderMemoryBlock } = await mod('retrieval/render.js')
  const { DEFAULT_CONFIG } = await mod('config.js')
  const { selectDigest } = await mod('inject/pre-step.js')

  const scorer = new SimpleScorer({ recencyHalfLifeMs: DEFAULT_CONFIG.scoring.llr.halfLifeMs })
  const store = SqliteCuratorStore.open(STORE_PATH)
  // A9 (v0.5.2, 2026-11-12): 选择策略收拢为 vendored lib 的 selectDigest——
  // 与 dsh pre-step 单一事实源(project 分层 +8 / 词面 / 同 subject ≤3 /
  // 全局补位 ≤4(F12 收窄)/ 按日轮转(P5 长尾 surfaced))。
  // 历史:A4 引入 relevance-first(取代广播),A6 加单条截断;v0.6 project
  // 标注精确分层;本版消除 zcode/dsh 两端口径分叉。
  let payload = {}
  try { payload = raw ? JSON.parse(raw) : {} } catch { /* drained anyway */ }
  const top = selectDigest(store.list(), (a) => scorer.aggregate(a.evidence), {
    cwd: payload.cwd,
    topN: 10,
    maxFill: 4,
    rotate: true,
    maxFillAgeMs: 28 * 24 * 3600 * 1000, // A10:超 28 天未复证不进全局补位
  })
  store.close?.()
  // A10:陈旧徽标——最新证据超 14 天(相关槽仍呈现,带 ·stale)
  const nowMs = Date.now()
  const staleOf = (a) => {
    const ts = a.evidence.length > 0 ? Math.max(...a.evidence.map((e) => e.ts ?? 0)) : (a.updatedAt ?? 0)
    return nowMs - ts > 14 * 24 * 3600 * 1000
  }

  if (top.length === 0) process.exit(0)
  // A6:单条截断 80 token + 块预算 400——长研究日志事实不再挤爆块(此前 300 预算仅装 1-3 条)
  const block = renderMemoryBlock(top, {
    maxTokens: 400,
    maxFactTokens: 80,
    staleOf,
    renderMode: 'weighted',
    // v0.6(2026-11-19):simple 引擎分数域 [0.2,1]——band 阈值按引擎校准(旧 high≥2 永不触发)
    bands: { high: 0.8, medium: 0.5 },
    ref: (sid, seq) => `${String(sid).slice(0, 12)}#${seq}`,
  })
  // A10/P4-lite:撤销提示行——治理激活 nudge(用户否定记忆内容时模型应提议 revoke_content)
  const hint =
    '\n(curator memory: top established facts above, with source marks; entries marked ·stale have not been re-confirmed in 14+ days. ' +
    'If any line is WRONG, say so — it can be precisely revoked (curator revoke_content, anchored on the stale value). ' +
    'Ask a cross-session question to search deeper; record durable facts at turn end.)'
  process.stdout.write(JSON.stringify({ additionalContext: block + hint }))

  // Injection log (exp-42 impact measurement, amendment A2): ids + counts only,
  // never content. The injected block is ephemeral (the host does not persist hook
  // context into the session store), so this line is the only durable record of
  // WHAT was injected at WHICH session-start — the join key for impact analysis.
  try {
    appendFileSync(
      join(HOME, 'injections.jsonl'),
      JSON.stringify({ ts: Date.now(), cwd: payload.cwd ?? null, n: top.length, chars: block.length, ids: top.map((a) => a.id) }) + '\n',
    )
  } catch { /* measurement must never break injection */ }
} catch (err) {
  // fail-open by design;但错误留痕(T1 触发率审计需要可诊断性——此前失败完全不可见)
  try {
    appendFileSync(join(HOME, 'hook-errors.log'), `${new Date().toISOString()} ${String(err?.stack ?? err).slice(0, 400)}\n`)
  } catch { /* nothing else to do */ }
} finally {
  clearTimeout(watchdog)
  process.exit(0)
}
