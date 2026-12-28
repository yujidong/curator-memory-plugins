// Reliability regressions for 41-R bare-word re-entry and corrected-value collateral.
// All deletion operations go through CuratorTooling; revoke_content keeps the mandatory
// dry-run -> explicit confirmation protocol. Tests also cover ambiguous multi-value
// phrases, generic-key refusal, and transactional rollback under injected SQLite failure.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG } from '../src/config.ts'
import { withSyntheticPrivatePolicy } from './fixtures/synthetic-private-policy.ts'
import type { CuratorWriteRecord } from '../src/curator-log.ts'
import { EvidenceMask } from '../src/governance/evidence-mask.ts'
import {
  assertionTombstoneKeys,
  literalTombstoneKeys,
} from '../src/governance/tombstone.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'
import { CuratorTooling, type CuratorToolDeps, type ToolExecLike } from '../src/tools.ts'

function makeTooling(): { tooling: CuratorTooling; store: SqliteCuratorStore; mask: EvidenceMask } {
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
    config: withSyntheticPrivatePolicy(DEFAULT_CONFIG),
  }
  return { tooling: new CuratorTooling(deps), store, mask }
}

const EXEC: ToolExecLike = {
  agent: {
    id: 'reliability-session',
    session: { events: [{ type: 'user/message', seq: 7 }], header: { cwd: 'workspace/work/curator' } },
  },
}

function entry(s: string, p: string, o: string, text: string) {
  return { s, p, o, text, confidence: 0.9 }
}

function seed(store: SqliteCuratorStore, s: string, p: string, o: string, text: string, seq = 1): string {
  const id = `host@1:${s}|${p}|${o}`
  const record: CuratorWriteRecord = {
    kind: 'write',
    ts: seq,
    assertion: { id, core: { s, p, o, schemaId: 'host@1' }, text },
    contribution: {
      ref: { sessionId: 'seed-session', seq, role: 'user' },
      lambda: 1,
      pi: 1,
      obs: 1,
      ts: seq,
      extractor: 'reliability-test@1',
    },
    provenance: [{ sessionId: 'seed-session', seq, role: 'user' }],
    extraction: { extractor: 'reliability-test@1', confidence: 1 },
    score: { engine: 'simple', value: 1 },
  }
  store.applyWrite(record)
  return id
}

test('bare-word tombstone blocks the exact wrong object without a text-wide alphabetic ban', async () => {
  const { tooling, store } = makeTooling()
  const placed = tooling.tombstone('npm', 'outdated package manager')
  assert.match(placed, /tok:npm/)

  const wrong = await tooling.ingest({ assertions: [entry('taskflow', 'USES', 'npm', 'taskflow uses npm')] }, EXEC)
  assert.match(wrong, /accepted=0 rejected=1/)
  assert.match(wrong, /tombstoned: content matches key tok:npm/)

  const corrected = await tooling.ingest(
    { assertions: [entry('taskflow', 'USES', 'pnpm', 'taskflow migrated from npm to pnpm')] },
    EXEC,
  )
  assert.match(corrected, /accepted=1 rejected=0/, 'a correction may mention npm in text while its object is pnpm')

  const longerValue = await tooling.ingest(
    { assertions: [entry('migration notes', 'DESCRIBES', 'npm migration history', 'npm migration history is documented')] },
    EXEC,
  )
  assert.match(longerValue, /accepted=1 rejected=0/, 'npm is not banned as a substring of every object')
  assert.equal(store.list().length, 2)
})

test('bare-word key derivation is exact and normalized; one-value phrases retain numeric coverage', () => {
  for (const word of ['npm', 'pip', 'yarn']) {
    assert.ok(literalTombstoneKeys(word).includes(`tok:${word}`))
    assert.ok(assertionTombstoneKeys({ s: 'svc', p: 'USES', o: word.toUpperCase(), schemaId: 'host@1' }, `svc uses ${word}`).includes(`tok:${word}`))
  }
  assert.ok(!assertionTombstoneKeys({ s: 'svc', p: 'USES', o: 'pnpm', schemaId: 'host@1' }, 'svc migrated from npm to pnpm').includes('tok:npm'))
  assert.ok(!literalTombstoneKeys('npm migration history').includes('tok:npm'))
  assert.ok(literalTombstoneKeys('outdated README port 5000').includes('tok:5000'))
  assert.ok(!literalTombstoneKeys('port changed from 5000 to 5100').some((k) => k.startsWith('tok:')), 'two values make token-level intent ambiguous')
})

test('manual tombstone does not amplify a mixed correction into corrected-value keys', async () => {
  const { tooling, store } = makeTooling()
  const correctedId = seed(store, 'retina', 'SERVICE_PORT', '5100', 'service port changed from 5000 to 5100')
  tooling.tombstone('5000', 'outdated README port')

  const keys = store.tombstones().map((t) => t.key)
  assert.deepEqual(keys, ['lit:5000', 'tok:5000'], 'only the explicit wrong literal contributes policy keys')
  assert.ok(!keys.some((k) => k.startsWith('tri:') && k.endsWith('|5100')), 'matched assertions must not donate their triples')

  const out = await tooling.ingest(
    { assertions: [entry('retina', 'SERVICE_PORT', '5100', 'retina service port is 5100')] },
    EXEC,
  )
  assert.match(out, /accepted=1 rejected=0/)
  assert.equal(store.get(correctedId)?.status, 'active')
  assert.equal(store.get(correctedId)?.evidence.length, 2)

  const before = JSON.stringify({ assertions: store.list(), tombstones: store.tombstones() })
  store.rebuild()
  assert.equal(JSON.stringify({ assertions: store.list(), tombstones: store.tombstones() }), before)
})

test('revoke_content dry-run and execution never place tombstones derived from a matched corrected value', async () => {
  const { tooling, store } = makeTooling()
  const wrongId = seed(store, 'retina', 'SERVICE_PORT', '5000', 'retina service port is 5000', 1)
  const mixedId = seed(store, 'retina', 'SERVICE_PORT', '5100', 'service port changed from 5000 to 5100', 2)
  const independentId = seed(store, 'other service', 'SERVICE_PORT', '5100', 'other service port is 5100', 3)

  const plan = await tooling.revokeContent({ query: '5000' })
  const preview = plan.split('\n').find((line) => line.startsWith('tombstone to place on confirm')) ?? ''
  assert.ok(!preview.includes('lit:5100'))
  assert.ok(!preview.includes('|5100'))
  assert.equal(store.get(wrongId)?.status, 'active')
  assert.equal(store.get(independentId)?.status, 'active')
  assert.equal(store.tombstones().length, 0)

  await tooling.revokeContent({ query: '5000', confirm: true, dryRun: false })
  assert.equal(store.get(wrongId)?.status, 'revoked')
  assert.equal(store.get(independentId)?.status, 'active')
  assert.equal(store.get(independentId)?.evidence.length, 1)
  const keys = store.tombstones().map((t) => t.key)
  assert.deepEqual(keys, ['lit:5000', 'tok:5000'], 'execution writes exactly the two previewed literal keys')
  assert.ok(!keys.some((k) => k.startsWith('tri:') && k.endsWith('|5100')))

  const out = await tooling.ingest(
    { assertions: [entry('retina', 'SERVICE_PORT', '5100', 'retina service port is 5100')] },
    EXEC,
  )
  assert.match(out, /accepted=1 rejected=0/)
  assert.equal(store.get(mixedId)?.status, 'active', 'fresh corrected evidence can reactivate the matched assertion')
})

test('over-generic manual tombstones are refused instead of banning every future occurrence of a short value', async () => {
  const { tooling, store } = makeTooling()
  assert.throws(() => tooling.tombstone('10', 'ambiguous tiny value'), /too generic|over-generic/)
  assert.equal(store.tombstones().length, 0)
  const out = await tooling.ingest({ assertions: [entry('batch', 'HAS_SIZE', '10', 'batch size is 10')] }, EXEC)
  assert.match(out, /accepted=1 rejected=0/)
})

test('tombstone failure injection rolls back both the policy view and append-only log', () => {
  const { store } = makeTooling()
  store.db.exec(`CREATE TRIGGER fail_tombstone BEFORE INSERT ON tombstones BEGIN SELECT RAISE(ABORT, 'injected tombstone failure'); END`)
  assert.throws(() => store.addTombstone('tok:npm', 'failure injection'), /injected tombstone failure/)
  assert.equal(store.isTombstoned('tok:npm'), false)
  assert.equal(store.log().filter((r) => r.kind === 'tombstone').length, 0)
  store.db.exec('DROP TRIGGER fail_tombstone')
  assert.equal(store.addTombstone('tok:npm', 'retry after failure'), true)
  assert.equal(store.log().filter((r) => r.kind === 'tombstone').length, 1)
})
