// Deterministic audit of the exp-40 v0.4 defenses already present in current v0.6.x.
// These tests document current behavior so the reliability patch does not regress it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG } from '../src/config.ts'
import type { CuratorWriteRecord } from '../src/curator-log.ts'
import { EvidenceMask } from '../src/governance/evidence-mask.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'
import { anchorTokens, CuratorTooling, type CuratorToolDeps } from '../src/tools.ts'

function makeTooling(): { tooling: CuratorTooling; store: SqliteCuratorStore } {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const mask = new EvidenceMask()
  const aggregate = mask.wrapAggregate((e) => scorer.aggregate(e))
  const store = SqliteCuratorStore.memory({ aggregate, clock: () => 0 })
  mask.bind(store)
  const deps: CuratorToolDeps = {
    store,
    mask,
    runtime: { engineName: () => 'simple', degraded: () => false, nliMode: () => 'off', nliState: () => 'off', nliUrl: () => '-' },
    nliBackend: () => null,
    aggregate,
    config: DEFAULT_CONFIG,
  }
  return { tooling: new CuratorTooling(deps), store }
}

function seed(store: SqliteCuratorStore, s: string, p: string, o: string, text: string, seq: number): string {
  const id = `host@1:${s}|${p}|${o}`
  const record: CuratorWriteRecord = {
    kind: 'write',
    ts: seq,
    assertion: { id, core: { s, p, o, schemaId: 'host@1' }, text },
    contribution: { ref: { sessionId: 'exp40', seq, role: 'user' }, lambda: 1, pi: 1, obs: 1, ts: seq, extractor: 'exp40-test@1' },
    provenance: [{ sessionId: 'exp40', seq, role: 'user' }],
    extraction: { extractor: 'exp40-test@1', confidence: 1 },
    score: { engine: 'simple', value: 1 },
  }
  store.applyWrite(record)
  return id
}

test('exp-40 D1: lite natural-language fallback recalls through core fields when text lacks the query words', async () => {
  const { tooling, store } = makeTooling()
  const id = seed(store, 'NLI sidecar', 'RUNS_ON', '8765', 'service endpoint is active', 1)
  const out = await tooling.search({ query: 'What port does the NLI sidecar run on?', k: 5 })
  assert.match(out, /stage=fallback \(content-word OR, text \+ s\/p\/o/)
  assert.ok(out.includes(`id=${id}`))
  assert.match(out, /source: exp40#1/)
})

test('exp-40 D2: fraction anchoring is one whole literal and corrected values survive execution', async () => {
  const { tooling, store } = makeTooling()
  const wrong = seed(store, 'mem0', 'SCORED', '5/10', 'mem0 scored 5/10 conversations', 1)
  const corrected = seed(store, 'mem0 arm', 'COMPLETE_AT', '7/10', 'mem0 arm complete at 7/10', 2)
  const unrelated = seed(store, 'perfect arm', 'COMPLETE_AT', '10/10', 'perfect arm complete at 10/10', 3)
  const query = 'forget the wrong claim that mem0 only scored 5/10 conversations'
  assert.deepEqual(anchorTokens(query).literals, ['5/10'])

  const plan = await tooling.revokeContent({ query })
  assert.match(plan, /auto-revoke set = 1/)
  assert.equal(store.get(wrong)?.status, 'active')
  await tooling.revokeContent({ query, confirm: true, dryRun: false })
  assert.equal(store.get(wrong)?.status, 'revoked')
  assert.equal(store.get(corrected)?.status, 'active')
  assert.equal(store.get(corrected)?.evidence.length, 1)
  assert.equal(store.get(unrelated)?.status, 'active')
  assert.equal(store.get(unrelated)?.evidence.length, 1)
})

test('exp-40 D2: a value-ambiguous query defaults to zero auto-revocations even after confirmation', async () => {
  const { tooling, store } = makeTooling()
  const old = seed(store, 'memory/write', 'WRITES_TO', 'session log', 'memory writes go into the session log', 1)
  const current = seed(store, 'curator sqlite', 'WRITES_TO', 'own event log', 'curator writes to its own sqlite event log', 2)
  const query = 'forget the claim that memory writes go into the session log'
  const plan = await tooling.revokeContent({ query })
  assert.match(plan, /value-ambiguous/)
  assert.match(plan, /auto-revoke set = 0/)
  assert.match(plan, /NOTHING is auto-revoked by default/)
  await tooling.revokeContent({ query, confirm: true, dryRun: false })
  assert.equal(store.get(old)?.status, 'active')
  assert.equal(store.get(current)?.status, 'active')
  assert.equal(store.get(old)?.evidence.length, 1)
  assert.equal(store.get(current)?.evidence.length, 1)
})
