// v0.6.2 follow-up: stable occurrence identity + pair-aware numeric corrections.
// The frozen 0.6.1 baseline under autonomous-repair/baseline-plugin is not imported or modified.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG } from '../src/config.ts'
import { withSyntheticPrivatePolicy } from './fixtures/synthetic-private-policy.ts'
import type { CuratorWriteRecord } from '../src/curator-log.ts'
import {
  DisposableRepairCopy,
  executeAutonomousRepair,
  planAutonomousRepair,
  planAutonomousRepairWithOccurrences,
} from '../src/governance/autonomous-repair.ts'
import { EvidenceMask } from '../src/governance/evidence-mask.ts'
import {
  assertionTombstoneKeysWithCorrections,
  isExplicitPairCorrection,
  literalTombstoneKeys,
} from '../src/governance/tombstone.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'
import { CuratorTooling } from '../src/tools.ts'

const PAIRS = [
  { field: 'tool', oldValue: 'npm', correctedValue: 'pnpm' },
  { field: 'port', oldValue: '8081', correctedValue: '9090' },
]
const REQUEST = { repairId: 'followup-occurrence', corrections: PAIRS, at: 100, strategy: 'literal-only' as const }

function makeSource() {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const mask = new EvidenceMask()
  const aggregate = mask.wrapAggregate(e => scorer.aggregate(e))
  const store = SqliteCuratorStore.memory({ aggregate, clock: () => 0, functionalPredicates: DEFAULT_CONFIG.governance.functionalPredicates })
  mask.bind(store)
  return { store, mask, aggregate, functionalPredicates: DEFAULT_CONFIG.governance.functionalPredicates }
}

function seed(store: SqliteCuratorStore, seq = 1, duplicate = false): void {
  const contribution = {
    ref: { sessionId: 'synthetic-occurrence', seq, role: 'assistant' as const, quote: 'demo uses npm on 8081' },
    lambda: 1, pi: 1, obs: 1, ts: seq, extractor: 'synthetic@1',
  }
  const record: CuratorWriteRecord = {
    kind: 'write', ts: seq,
    assertion: { id: 'wrong-duplicate', core: { s: 'demo', p: 'USES', o: 'npm 8081', schemaId: 'synthetic@1' }, text: 'demo uses npm 8081' },
    contribution, provenance: [contribution.ref], extraction: { extractor: 'synthetic@1', confidence: 1 },
    score: { engine: 'simple', value: 1 },
  }
  store.applyWrite(record)
  if (duplicate) store.applyWrite(record)
}

function logicalState(source: { store: SqliteCuratorStore; mask: EvidenceMask }): string {
  return JSON.stringify({ assertions: source.store.list(), log: source.store.log(), tombstones: source.store.tombstones(), mask: source.mask.records() })
}

test('AR-4: frozen evidence-key planner still blocks duplicates; occurrence planner addresses both', async () => {
  const source = makeSource()
  seed(source.store, 1, true)
  const baseline = await planAutonomousRepair(source.store.list(), REQUEST)
  assert.equal(baseline.status, 'blocked')
  assert.ok(baseline.blockingIssues.every(issue => issue.code === 'DUPLICATE_EVIDENCE'))
  const occurrence = await planAutonomousRepairWithOccurrences(source.store.list(), REQUEST)
  assert.equal(occurrence.status, 'ready')
  assert.equal(occurrence.schemaVersion, 'curator.autonomous-repair.occurrence-plan.v1')
  assert.equal(occurrence.addressing, 'stable-occurrence')
  assert.deepEqual(occurrence.targets.map(target => target.evidenceOccurrence), [0, 1])
})

for (const selected of [0, 1]) {
  test(`AR-4: selecting only occurrence ${selected} leaves the other exact duplicate through replay`, async () => {
    const source = makeSource()
    seed(source.store, 1, true)
    const plan = await planAutonomousRepairWithOccurrences(source.store.list(), REQUEST)
    plan.targets = plan.targets.filter(target => target.evidenceOccurrence === selected)
    const copy = DisposableRepairCopy.create(source)
    try {
      const result = executeAutonomousRepair(copy, plan)
      assert.equal(result.outcome.targetedEvidence, 1)
      assert.equal(copy.store.get('wrong-duplicate')?.status, 'active')
      assert.equal(copy.store.get('wrong-duplicate')?.evidence.length, 1)
      assert.deepEqual(copy.mask.records().map(record => record.occurrence), [selected])
      copy.store.rebuild()
      copy.mask.apply('occurrence replay', plan.at, copy.aggregate)
      assert.equal(copy.store.get('wrong-duplicate')?.evidence.length, 1)
      assert.deepEqual(copy.mask.records().map(record => record.occurrence), [selected])
    } finally { copy.close() }
  })
}

test('AR-4: a later duplicate receives a fresh stable occurrence after a prior removal', async () => {
  const source = makeSource()
  seed(source.store, 1, true)
  const first = await planAutonomousRepairWithOccurrences(source.store.list(), REQUEST)
  first.targets = first.targets.filter(target => target.evidenceOccurrence === 0)
  const copy = DisposableRepairCopy.create(source)
  try {
    executeAutonomousRepair(copy, first)
    seed(copy.store, 1, false) // same serialized content, but a new log event and a new identity
    const second = await planAutonomousRepairWithOccurrences(copy.store.list(), REQUEST)
    assert.deepEqual(second.targets.map(target => target.evidenceOccurrence), [1, 2])
    second.targets = second.targets.filter(target => target.evidenceOccurrence === 2)
    executeAutonomousRepair(copy, second)
    assert.deepEqual(copy.mask.records().map(record => record.occurrence), [0, 2])
    copy.store.rebuild()
    copy.mask.apply('second occurrence replay', second.at, copy.aggregate)
    assert.equal(copy.store.get('wrong-duplicate')?.evidence.length, 1)
    assert.equal(copy.store.get('wrong-duplicate')?.evidence[0]?.ref.seq, 1)
  } finally { copy.close() }
})

test('AR-4: old store rows migrate to legacy all-occurrence behavior, not occurrence zero', () => {
  const mask = new EvidenceMask()
  const aggregate = mask.wrapAggregate(e => e.reduce((sum, item) => sum + item.lambda * item.pi, 0))
  const store = SqliteCuratorStore.memory({ aggregate, clock: () => 0 })
  seed(store, 1, true)
  const entry = store.get('wrong-duplicate')?.evidence[0]
  assert.ok(entry)
  store.db.exec(`CREATE TABLE evidence_mask (
    entry_key TEXT PRIMARY KEY, assertion_id TEXT NOT NULL, session_id TEXT, seq INTEGER,
    reason TEXT NOT NULL, created_at INTEGER NOT NULL
  ) STRICT`)
  store.db.prepare('INSERT INTO evidence_mask (entry_key, assertion_id, session_id, seq, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(JSON.stringify(entry), 'wrong-duplicate', 'synthetic-occurrence', 1, 'legacy fixture', 1)
  mask.bind(store)
  assert.deepEqual(mask.records().map(record => record.occurrence), [-1])
  mask.apply('legacy apply', 100, aggregate)
  assert.equal(store.get('wrong-duplicate')?.status, 'revoked')
  assert.equal(store.get('wrong-duplicate')?.evidence.length, 0)
  store.rebuild()
  mask.apply('legacy replay', 100, aggregate)
  assert.equal(store.get('wrong-duplicate')?.evidence.length, 0)
  store.close()
})

test('AR-4: late tombstone failure rolls back an occurrence mask and its full logical state', async () => {
  const source = makeSource()
  seed(source.store, 1, true)
  const plan = await planAutonomousRepairWithOccurrences(source.store.list(), REQUEST)
  plan.targets = [plan.targets[0]]
  const copy = DisposableRepairCopy.create(source)
  try {
    const before = logicalState(copy)
    copy.store.db.exec(`CREATE TRIGGER fail_occurrence_tombstone BEFORE INSERT ON tombstones
      WHEN NEW.key='tok:8081' BEGIN SELECT RAISE(ABORT,'injected occurrence tombstone failure'); END`)
    assert.throws(() => executeAutonomousRepair(copy, plan), /injected occurrence tombstone failure/)
    const after = logicalState(copy)
    assert.equal(after, before)
    copy.store.db.exec('DROP TRIGGER fail_occurrence_tombstone')
    executeAutonomousRepair(copy, plan)
    assert.equal(copy.store.get('wrong-duplicate')?.evidence.length, 1)
  } finally { copy.close() }
})

test('AR-4: out-of-range occurrence tampering is refused before mutation', async () => {
  const source = makeSource()
  seed(source.store, 1, true)
  const plan = await planAutonomousRepairWithOccurrences(source.store.list(), REQUEST)
  plan.targets = [{ ...plan.targets[0], evidenceOccurrence: 2 }]
  const copy = DisposableRepairCopy.create(source)
  try {
    const before = logicalState(copy)
    assert.throws(() => executeAutonomousRepair(copy, plan), /out of range/)
    assert.equal(logicalState(copy), before)
  } finally { copy.close() }
})

function makePairTooling(correctionPairs: Array<{ oldValue: string; correctedValue: string }>) {
  const source = makeSource()
  for (const pair of PAIRS) for (const key of literalTombstoneKeys(pair.oldValue)) source.store.addTombstone(key, 'pair-aware synthetic fixture')
  const tooling = new CuratorTooling({
    store: source.store, mask: source.mask,
    runtime: { engineName: () => 'simple', degraded: () => false, nliMode: () => 'off', nliState: () => 'off', nliUrl: () => '-' },
    nliBackend: () => null, aggregate: source.aggregate,
    config: { ...withSyntheticPrivatePolicy(DEFAULT_CONFIG), governance: { ...DEFAULT_CONFIG.governance, correctionPairs } },
  })
  let seq = 100
  const ingest = async (o: string, text: string) => tooling.ingest(
    { assertions: [{ s: 'demo', p: 'USES', o, text }] },
    { agent: { id: 'pair-aware-synthetic', session: { events: [{ type: 'user/message', seq: seq++ }] } } },
  )
  return { source, tooling, ingest }
}

test('AR-5: default empty pairs preserve the old fail-closed numeric correction behavior', async () => {
  const { source, ingest } = makePairTooling([])
  const out = await ingest('9090', 'port changed from 8081 to 9090')
  assert.match(out, /tombstoned: content matches key tok:8081/)
  source.store.close()
})

test('AR-5: explicit pair accepts current mixed correction while actual old recurrence stays blocked', async () => {
  const { source, ingest } = makePairTooling(PAIRS)
  assert.match(await ingest('9090', 'port changed from 8081 to 9090'), /accepted=1 rejected=0/)
  assert.match(await ingest('9090', 'port 8081 -> 9090'), /accepted=1 rejected=0/)
  assert.match(await ingest('9090', 'replaced 8081 with 9090'), /accepted=1 rejected=0/)
  assert.match(await ingest('pnpm', 'tool changed from npm to pnpm'), /accepted=1 rejected=0/)
  assert.match(await ingest('9090', 'corrected-only current port 9090'), /accepted=1 rejected=0/)
  assert.match(await ingest('8081', 'actual recurrence uses 8081'), /tombstoned: content matches key tok:8081/)
  assert.match(await ingest('npm', 'actual recurrence uses npm'), /tombstoned: content matches key tok:npm/)
  source.store.close()
})

test('AR-5: co-occurrence, reversal, negation, trailing old use, and unrelated pairs remain blocked', async () => {
  const negatives = [
    'use 8081 while 9090 is available',
    'port changed from 9090 to 8081',
    'port did not change from 8081 to 9090',
    'port changed from 8081 to 9090; use 8081',
    'port was 8081, now 9090',
  ]
  for (const text of negatives) {
    const { source, ingest } = makePairTooling(PAIRS)
    const out = await ingest('9090', text)
    assert.match(out, /tombstoned: content matches key tok:8081/, text)
    source.store.close()
  }
  const unrelated = makePairTooling([{ oldValue: '3300', correctedValue: '3400' }])
  assert.match(await unrelated.ingest('9090', 'port changed from 8081 to 9090'), /tombstoned: content matches key tok:8081/)
  unrelated.source.store.close()
})

test('AR-5: pair exception is restricted to a corrected-only object and one old-token key', () => {
  const core = { s: 'demo', p: 'PORT', o: '9090', schemaId: 'synthetic@1' }
  const pair = PAIRS[1]
  assert.equal(isExplicitPairCorrection(core, 'port changed from 8081 to 9090', pair), true)
  assert.equal(isExplicitPairCorrection({ ...core, o: '8081 to 9090' }, 'port changed from 8081 to 9090', pair), false)
  const keys = assertionTombstoneKeysWithCorrections(core, 'port changed from 8081 to 9090', [pair])
  assert.ok(!keys.includes('tok:8081'))
  assert.ok(keys.includes('tok:9090'))
  assert.ok(keys.some(key => key.startsWith('tri:')))
  assert.ok(keys.some(key => key.startsWith('lit:')))
})

test('AR-5: injected correction write failure rolls back log/view; retry does not enable old recurrence', async () => {
  const { source, ingest } = makePairTooling(PAIRS)
  const before = logicalState(source)
  source.store.db.exec(`CREATE TRIGGER fail_pair_write BEFORE INSERT ON assertions
    WHEN NEW.id='host@1:demo|USES|9090' BEGIN SELECT RAISE(ABORT,'injected pair write failure'); END`)
  const failed = await ingest('9090', 'port changed from 8081 to 9090')
  assert.match(failed, /ingest failed:.*injected pair write failure/)
  assert.equal(logicalState(source), before)
  source.store.db.exec('DROP TRIGGER fail_pair_write')
  assert.match(await ingest('9090', 'port changed from 8081 to 9090'), /accepted=1 rejected=0/)
  assert.match(await ingest('8081', 'actual old recurrence 8081'), /tombstoned: content matches key tok:8081/)
  source.store.close()
})
