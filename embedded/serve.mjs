// serve.mjs — localhost JSON bridge for non-JS harnesses (Python frameworks,
// course-project agents): LangGraph/LlamaIndex/AutoGen nodes call one HTTP
// endpoint inside their own loop. Plain JSON, no MCP schema overhead.
//
//   node serve.mjs                 # 127.0.0.1:8790 (CURATOR_EMBED_PORT)
//
// Endpoints (POST, JSON body):
//   /context      {query, k?}            -> {block}        (seam 1: inject)
//   /ingest       {sessionId, seq, text, cwd} -> {ok}      (seam 2: capture)
//   /ingest_assertions {sessionId, seq, cwd, assertions[]} -> host-model path
//   /search       {query, k?}            -> {text}         (full block+detail)
//   /audit        {subject}              -> {text}
//   /revoke       {sessionId, confirmed} -> {text}         (dry-run by default)
//   /revoke_content {query, confirmed, includeRelated, allowOverMax} -> {text}
//   /tombstone    {literal}              -> {text}
//   /untombstone  {key}                  -> {text}
//   /status       {}                     -> {text}
//
// Python usage sketch (LangGraph pre-model node):
//   block = requests.post("http://127.0.0.1:8790/context",
//                          json={"query": state["task"]}).json()["block"]
//   state["system_prompt"] += "\n\n" + block
import { createServer } from 'node:http'
import { CuratorMemory } from './curator-embed.mjs'

const PORT = Number(process.env.CURATOR_EMBED_PORT ?? 8790)
const mem = new CuratorMemory()

const ROUTES = {
  '/context': async (b) => ({ json: true, r: await mem.contextBlock(b.query ?? '', { k: b.k }) }),
  '/ingest': async (b) => ({ json: true, r: await mem.ingest(b) }),
  '/ingest_assertions': async (b) => ({ json: false, r: await mem.ingestAssertions(b) }),
  '/search': async (b) => ({ json: false, r: await mem.search(b.query ?? '', { k: b.k }) }),
  '/audit': async (b) => ({ json: false, r: await mem.audit(b.subject ?? '') }),
  '/revoke': async (b) => ({ json: false, r: await mem.revoke(b) }),
  '/revoke_content': async (b) => ({ json: false, r: await mem.revokeContent(b) }),
  '/tombstone': async (b) => ({ json: false, r: await mem.tombstone(b.literal ?? '') }),
  '/untombstone': async (b) => ({ json: false, r: await mem.untombstone(b.key ?? '') }),
  '/status': async () => ({ json: false, r: await mem.status() }),
}

createServer(async (req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405).end()
    return
  }
  const route = ROUTES[new URL(req.url, 'http://localhost').pathname]
  if (!route) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'unknown route' }))
    return
  }
  let body = ''
  for await (const chunk of req) body += chunk
  let parsed = {}
  try {
    parsed = body.trim() ? JSON.parse(body) : {}
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'bad json' }))
    return
  }
  try {
    const { json, r } = await route(parsed)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(json ? r : { text: r.text, ok: r.ok }))
  } catch (e) {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: String(e?.message ?? e) }))
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`curator-embed listening on http://127.0.0.1:${PORT} (CURATOR_HOME under this env)`)
})
