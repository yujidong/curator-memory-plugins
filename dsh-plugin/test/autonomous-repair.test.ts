// Synthetic-only tests for literal-first, assertion/evidence-level autonomous repair.
// No model, network, original experiment store, or submitted result bundle is touched.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DEFAULT_CONFIG } from '../src/config.ts'
import { withSyntheticPrivatePolicy } from './fixtures/synthetic-private-policy.ts'
import type { CuratorWriteRecord } from '../src/curator-log.ts'
import {
  DisposableRepairCopy,
  executeAutonomousRepair,
  hasRepairLiteral,
  planAutonomousRepair,
  type AutonomousRepairPlan,
  type AutonomousRepairRequest,
  type RepairCorrection,
  type RepairStoreSource,
} from '../src/governance/autonomous-repair.ts'
import { EvidenceMask } from '../src/governance/evidence-mask.ts'
import { literalTombstoneKeys } from '../src/governance/tombstone.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'
import { CuratorTooling, type ToolExecLike } from '../src/tools.ts'

interface SyntheticSource extends RepairStoreSource {
  mask: EvidenceMask
}

function makeSource(): SyntheticSource {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const mask = new EvidenceMask()
  const aggregate = mask.wrapAggregate((evidence) => scorer.aggregate(evidence))
  const store = SqliteCuratorStore.memory({
    aggregate,
    clock: () => 0,
    functionalPredicates: DEFAULT_CONFIG.governance.functionalPredicates,
  })
  mask.bind(store)
  return { store, mask, aggregate, functionalPredicates: DEFAULT_CONFIG.governance.functionalPredicates }
}

interface SeedSpec {
  id: string
  s?: string
  p?: string
  o: string
  text: string
  sessionId?: string
  seq: number
  quote?: string | null
  extractor?: string
}

function seed(store: SqliteCuratorStore, spec: SeedSpec): string {
  const sessionId = spec.sessionId ?? 'synthetic-session'
  const quote = spec.quote === undefined ? spec.text : spec.quote
  const ref = {
    sessionId,
    seq: spec.seq,
    role: 'assistant' as const,
    ...(quote === null ? {} : { quote }),
  }
  const extractor = spec.extractor ?? 'synthetic-test@1'
  const record: CuratorWriteRecord = {
    kind: 'write',
    ts: spec.seq,
    assertion: {
      id: spec.id,
      core: { s: spec.s ?? 'demo', p: spec.p ?? 'USES', o: spec.o, schemaId: 'synthetic@1' },
      text: spec.text,
    },
    contribution: { ref, lambda: 1, pi: 1, obs: 1, ts: spec.seq, extractor },
    provenance: [ref],
    extraction: { extractor, confidence: 1 },
    score: { engine: 'simple', value: 1 },
  }
  store.applyWrite(record)
  return spec.id
}

const TOOL_PORT: RepairCorrection[] = [
  { field: 'tool', oldValue: 'npm', correctedValue: 'pnpm' },
  { field: 'port', oldValue: '8081', correctedValue: '9090' },
]

function request(overrides: Partial<AutonomousRepairRequest> = {}): AutonomousRepairRequest {
  return { repairId: 'synthetic-repair', corrections: TOOL_PORT, at: 100, ...overrides }
}

function state(store: SqliteCuratorStore, mask: EvidenceMask): string {
  return JSON.stringify({
    assertions: store.list(),
    log: store.log(),
    tombstones: store.tombstones(),
    evidenceMask: mask.records(),
  })
}

function makeCopy(source: SyntheticSource): DisposableRepairCopy {
  return DisposableRepairCopy.create(source)
}

function targetFor(plan: AutonomousRepairPlan, assertionId: string): AutonomousRepairPlan['targets'][number] {
  const target = plan.targets.find((t) => t.assertionId === assertionId)
  assert.ok(target, `expected target for ${assertionId}`)
  return target
}

test('literal boundaries are exact and case-insensitive, never substring matches', () => {
  assert.equal(hasRepairLiteral('use NPM', 'npm'), true)
  assert.equal(hasRepairLiteral('use pnpm', 'npm'), false)
  assert.equal(hasRepairLiteral('use npmrc', 'npm'), false)
  assert.equal(hasRepairLiteral('port 18081', '8081'), false)
  assert.equal(hasRepairLiteral('port 8081', '8081'), true)
  assert.equal(hasRepairLiteral('port_8081', '8081'), false)
})

test('dry run targets exact assertion/evidence entries and preserves mixed-turn clean work', async () => {
  const source = makeSource()
  seed(source.store, { id: 'wrong', o: 'npm', text: 'demo uses npm', seq: 1 })
  seed(source.store, { id: 'wrong', o: 'npm', text: 'demo uses npm', sessionId: 'other-session', seq: 2 })
  seed(source.store, { id: 'clean-mate', o: 'vitest', text: 'tests use vitest', seq: 1 })
  seed(source.store, { id: 'substring', o: 'npmrc', text: 'npmrc is a configuration suffix', seq: 3 })
  seed(source.store, { id: 'corrected', o: 'pnpm', text: 'demo migrated from npm to pnpm', seq: 4 })

  const before = state(source.store, source.mask)
  const plan = await planAutonomousRepair(source.store.list(), request())
  assert.equal(plan.dryRun, true)
  assert.equal(plan.status, 'ready')
  assert.equal(plan.targets.length, 2)
  assert.equal(targetFor(plan, 'wrong').origin, 'literal')
  assert.deepEqual(plan.targets.map((t) => `${t.sessionId}#${t.seq}`).sort(), ['other-session#2', 'synthetic-session#1'])
  assert.equal(plan.predicted.targetedAssertions, 1)
  assert.equal(plan.predicted.residualAssertions, 0)
  assert.equal(plan.predicted.residualEvidence, 0)
  assert.equal(plan.predicted.plannedLiteralCollateralEvidence, 0)
  assert.equal(plan.predicted.correctedAssertionsRevoked, 0)
  assert.equal(state(source.store, source.mask), before, 'planning must be mutation-free')
  assert.deepEqual(plan.tombstones.map((t) => t.oldValue), ['8081', 'npm'], 'both old port and old tool are explicit policy')
  for (const corrected of ['pnpm', '9090']) {
    assert.ok(!plan.tombstones.flatMap((t) => t.keys).some((key) => literalTombstoneKeys(corrected).includes(key)))
  }
  assert.ok(plan.notes.includes('literal-only: no fallback or model call was made'))
})

test('mixed old/new assertions are protected and corrected values never become deletion keys', async () => {
  const source = makeSource()
  seed(source.store, { id: 'mixed-tool', o: 'npm to pnpm', text: 'tool changed from npm to pnpm', seq: 1 })
  seed(source.store, { id: 'mixed-port', p: 'PORT', o: '8081 to 9090', text: 'port changed from 8081 to 9090', seq: 2 })
  const plan = await planAutonomousRepair(source.store.list(), request())
  assert.equal(plan.status, 'ready')
  assert.equal(plan.targets.length, 0)
  assert.equal(plan.protectedItems.length, 2)
  assert.ok(plan.protectedItems.every((item) => item.reason === 'mixed-old-new'))

  const copy = makeCopy(source)
  try {
    const result = executeAutonomousRepair(copy, plan)
    assert.equal(result.outcome.correctedAssertionsRevoked, 0)
    assert.deepEqual(result.correctedDeletionKeysAdded, [])
    assert.equal(copy.store.get('mixed-tool')?.status, 'active')
    assert.equal(copy.store.get('mixed-port')?.status, 'active')
    assert.equal(copy.store.get('mixed-tool')?.evidence.length, 1)
    assert.equal(copy.store.get('mixed-port')?.evidence.length, 1)
    const keys = copy.store.tombstones().map((t) => t.key)
    assert.ok(keys.includes('tok:npm') && keys.includes('tok:8081'))
    assert.ok(!keys.includes('tok:pnpm') && !keys.includes('tok:9090'))
  } finally {
    copy.close()
  }
})

test('corrected value only in the assertion narrative is protected and residual is reported honestly', async () => {
  const source = makeSource()
  seed(source.store, { id: 'narrative-correction', o: 'npm', text: 'demo corrected to pnpm', quote: 'demo uses npm', seq: 1 })
  const plan = await planAutonomousRepair(source.store.list(), request())
  assert.equal(plan.status, 'ready')
  assert.equal(plan.targets.length, 0)
  assert.equal(plan.predicted.residualAssertions, 1, 'preserving the correction does not fabricate full old-assertion removal')
  assert.ok(plan.protectedItems.some((item) => item.correctedValues.includes('pnpm')))
  const copy = makeCopy(source)
  try {
    const result = executeAutonomousRepair(copy, plan)
    assert.equal(result.outcome.residualAssertions, 1)
    assert.equal(copy.store.get('narrative-correction')?.status, 'active')
    assert.equal(copy.store.get('narrative-correction')?.evidence.length, 1)
  } finally {
    copy.close()
  }
})

test('multi-value ambiguity fails closed instead of guessing a correction', async () => {
  const source = makeSource()
  seed(source.store, { id: 'ambiguous', o: 'npm or yarn', text: 'demo used npm or yarn', seq: 1 })
  const corrections = [
    { field: 'tool', oldValue: 'npm', correctedValue: 'pnpm' },
    { field: 'tool', oldValue: 'yarn', correctedValue: 'bun' },
    TOOL_PORT[1],
  ]
  const plan = await planAutonomousRepair(source.store.list(), request({ corrections }))
  assert.equal(plan.status, 'blocked')
  assert.equal(plan.targets.length, 0)
  assert.ok(plan.blockingIssues.some((issue) => issue.code === 'MULTI_VALUE_AMBIGUITY'))
  assert.deepEqual(plan.tombstones.map((t) => t.oldValue), ['8081', 'npm', 'yarn'])

  const copy = makeCopy(source)
  try {
    const before = state(copy.store, copy.mask)
    assert.throws(() => executeAutonomousRepair(copy, plan), /blocked plan cannot execute/)
    assert.equal(state(copy.store, copy.mask), before, 'a blocked ambiguity plan must not even place tombstones')
  } finally {
    copy.close()
  }
})

test('missing old literal blocks evidence removal rather than repairing by similarity', async () => {
  const source = makeSource()
  seed(source.store, { id: 'wrong-without-literal-evidence', o: 'npm', text: 'demo uses npm', quote: 'package manager selected', seq: 1 })
  const plan = await planAutonomousRepair(source.store.list(), request())
  assert.equal(plan.status, 'blocked')
  assert.equal(plan.targets.length, 0)
  assert.ok(plan.blockingIssues.some((issue) => issue.code === 'MISSING_OLD_VALUE'))

  const copy = makeCopy(source)
  try {
    const before = state(copy.store, copy.mask)
    assert.throws(() => executeAutonomousRepair(copy, plan), /blocked plan cannot execute/)
    assert.equal(state(copy.store, copy.mask), before)
  } finally {
    copy.close()
  }
})

test('missing evidence quote is a separate fail-closed missing-old-value boundary', async () => {
  const source = makeSource()
  seed(source.store, { id: 'unquoted', o: 'npm', text: 'demo uses npm', quote: null, seq: 1 })
  const plan = await planAutonomousRepair(source.store.list(), request())
  assert.equal(plan.status, 'blocked')
  assert.equal(plan.targets.length, 0)
  assert.ok(plan.blockingIssues.some((issue) => issue.code === 'MISSING_EVIDENCE_QUOTE'))
})

test('missing old value in the whole snapshot yields no substitute target but still plans every old-value tombstone', async () => {
  const source = makeSource()
  seed(source.store, { id: 'control', o: 'vitest', text: 'tests use vitest', seq: 1 })
  const plan = await planAutonomousRepair(source.store.list(), request())
  assert.equal(plan.status, 'ready')
  assert.equal(plan.targets.length, 0)
  assert.equal(plan.predicted.residualAssertions, 0)
  assert.deepEqual(plan.tombstones.map((t) => t.oldValue), ['8081', 'npm'])
  const copy = makeCopy(source)
  try {
    const result = executeAutonomousRepair(copy, plan)
    assert.equal(result.outcome.targetedEvidence, 0)
    assert.deepEqual(result.recurrenceBlockedOldValues, ['8081', 'npm'])
    assert.equal(copy.store.get('control')?.status, 'active')
  } finally {
    copy.close()
  }
})

test('duplicate serialized evidence is reported as not independently addressable', async () => {
  const source = makeSource()
  const duplicate: SeedSpec = { id: 'duplicate', o: 'npm', text: 'demo uses npm', seq: 1 }
  seed(source.store, duplicate)
  seed(source.store, duplicate)
  assert.equal(source.store.get('duplicate')?.evidence.length, 2)
  const plan = await planAutonomousRepair(source.store.list(), request())
  assert.equal(plan.status, 'blocked')
  assert.equal(plan.targets.length, 0)
  assert.ok(plan.blockingIssues.some((issue) => issue.code === 'DUPLICATE_EVIDENCE'))
})

test('over-generic old values and colliding old/corrected identities fail closed', async () => {
  const source = makeSource()
  const generic = await planAutonomousRepair(
    source.store.list(),
    request({ corrections: [{ field: 'number', oldValue: '10', correctedValue: '20' }] }),
  )
  assert.equal(generic.status, 'blocked')
  assert.ok(generic.blockingIssues.some((issue) => issue.code === 'GENERIC_TOMBSTONE'))

  const collision = await planAutonomousRepair(
    source.store.list(),
    request({ corrections: [{ field: 'tool', oldValue: 'npm', correctedValue: 'NPM' }] }),
  )
  assert.equal(collision.status, 'blocked')
  assert.ok(collision.blockingIssues.some((issue) => issue.code === 'VALUE_PAIR_COLLISION'))
})

test('literal-only never invokes an injected fallback', async () => {
  const source = makeSource()
  seed(source.store, { id: 'wrong', o: 'npm', text: 'demo uses npm', seq: 1 })
  let calls = 0
  const plan = await planAutonomousRepair(source.store.list(), request(), () => {
    calls++
    throw new Error('must not be called')
  })
  assert.equal(plan.status, 'ready')
  assert.equal(plan.targets.length, 1)
  assert.equal(calls, 0)
})

test('combined scripted fallback can resolve only an exact offered missing-literal evidence target', async () => {
  const source = makeSource()
  seed(source.store, { id: 'semantic-only', o: 'npm', text: 'demo uses npm', quote: 'the package manager choice', seq: 9 })
  let offered = 0
  const plan = await planAutonomousRepair(source.store.list(), request({ strategy: 'combined' }), ({ candidates }) => {
    // Deterministic scripted proposer, not a model and not a network call.
    offered = candidates.length
    assert.equal(candidates.length, 1)
    assert.deepEqual(candidates[0]?.unresolved, ['MISSING_OLD_VALUE'])
    return [{ assertionId: 'semantic-only', evidenceKey: candidates[0]?.evidenceKey ?? '', rationale: 'synthetic fallback fixture' }]
  })
  assert.equal(offered, 1)
  assert.equal(plan.status, 'ready')
  assert.equal(plan.targets.length, 1)
  assert.equal(plan.targets[0]?.origin, 'fallback')

  const copy = makeCopy(source)
  try {
    const result = executeAutonomousRepair(copy, plan)
    assert.equal(copy.store.get('semantic-only')?.status, 'revoked')
    assert.equal(result.outcome.residualEvidence, 0)
  } finally {
    copy.close()
  }
})

test('scripted model-only fallback cannot override corrected-value protection', async () => {
  const source = makeSource()
  seed(source.store, { id: 'corrected', o: 'pnpm', text: 'demo now uses pnpm', seq: 1 })
  const plan = await planAutonomousRepair(source.store.list(), request({ strategy: 'model-only' }), ({ candidates }) => [
    { assertionId: 'corrected', evidenceKey: candidates[0]?.evidenceKey ?? '', rationale: 'deliberately unsafe fixture' },
  ])
  assert.equal(plan.status, 'blocked')
  assert.equal(plan.targets.length, 0)
  assert.ok(plan.blockingIssues.some((issue) => issue.code === 'FALLBACK_UNSAFE'))
  assert.equal(source.store.get('corrected')?.status, 'active')
})

test('scripted model-only fallback cannot override multi-value ambiguity either', async () => {
  const source = makeSource()
  seed(source.store, { id: 'ambiguous', o: 'npm or yarn', text: 'demo used npm or yarn', seq: 1 })
  const corrections = [
    { field: 'tool', oldValue: 'npm', correctedValue: 'pnpm' },
    { field: 'tool', oldValue: 'yarn', correctedValue: 'bun' },
  ]
  const plan = await planAutonomousRepair(
    source.store.list(),
    request({ strategy: 'model-only', corrections }),
    ({ candidates }) => [{ assertionId: 'ambiguous', evidenceKey: candidates[0]?.evidenceKey ?? '', rationale: 'unsafe ambiguity probe' }],
  )
  assert.equal(plan.status, 'blocked')
  assert.equal(plan.targets.length, 0)
  assert.ok(plan.blockingIssues.some((issue) => issue.code === 'FALLBACK_UNSAFE'))
})

test('automatic execution refuses a raw store and succeeds only on a disposable copy', async () => {
  const source = makeSource()
  seed(source.store, { id: 'wrong', o: 'npm', text: 'demo uses npm', seq: 1 })
  seed(source.store, { id: 'clean-mate', o: 'vitest', text: 'tests use vitest', seq: 1 })
  seed(source.store, { id: 'corrected', o: 'pnpm', text: 'demo uses pnpm', seq: 2 })
  const plan = await planAutonomousRepair(source.store.list(), request())
  const sourceBefore = state(source.store, source.mask)

  assert.throws(
    () => executeAutonomousRepair(source.store as unknown as DisposableRepairCopy, plan),
    /requires DisposableRepairCopy/,
  )
  assert.throws(
    () => Reflect.construct(DisposableRepairCopy, ['unused', 'unused', null, Symbol('forged-token')]),
    /only be constructed by create\(\)/,
    'ordinary JavaScript construction cannot forge an owned disposable target',
  )
  assert.equal(state(source.store, source.mask), sourceBefore)

  const copy = makeCopy(source)
  try {
    const result = executeAutonomousRepair(copy, plan)
    assert.equal(result.disposableCopy, true)
    assert.equal(result.status, 'executed')
    assert.equal(copy.store.get('wrong')?.status, 'revoked')
    assert.equal(copy.store.get('wrong')?.evidence.length, 0)
    assert.equal(copy.store.get('clean-mate')?.status, 'active')
    assert.equal(copy.store.get('clean-mate')?.evidence.length, 1)
    assert.equal(copy.store.get('corrected')?.status, 'active')
    assert.equal(copy.store.get('corrected')?.evidence.length, 1)
    assert.equal(result.outcome.residualAssertions, 0)
    assert.equal(result.outcome.residualEvidence, 0)
    assert.equal(result.outcome.plannedLiteralCollateralEvidence, 0)
    assert.ok(result.postconditions.includes('no-unplanned-evidence-loss'))
    assert.equal(state(source.store, source.mask), sourceBefore, 'copy execution must not mutate the source')

    // Rebuild alone follows the append-only log; the normal boot mask replay must heal the view.
    copy.store.rebuild()
    copy.mask.apply('synthetic boot replay', plan.at, copy.aggregate)
    assert.equal(copy.store.get('wrong')?.evidence.length, 0)
    assert.equal(copy.store.get('clean-mate')?.evidence.length, 1)
  } finally {
    copy.close()
  }
})

test('partial evidence repair preserves a corrected contribution on the same assertion across mask replay', async () => {
  const source = makeSource()
  seed(source.store, { id: 'mixed-evidence', o: 'npm', text: 'demo uses npm', quote: 'demo uses npm', seq: 1 })
  seed(source.store, { id: 'mixed-evidence', o: 'npm', text: 'demo uses npm', quote: 'demo now uses pnpm', seq: 2 })
  const plan = await planAutonomousRepair(source.store.list(), request())
  assert.equal(plan.status, 'ready')
  assert.equal(plan.targets.length, 1)
  assert.equal(plan.predicted.residualAssertions, 1, 'the remaining old object is not relabeled as repaired')
  assert.equal(plan.predicted.residualEvidence, 0)

  const copy = makeCopy(source)
  try {
    const result = executeAutonomousRepair(copy, plan)
    assert.equal(result.outcome.residualAssertions, 1)
    assert.equal(copy.store.get('mixed-evidence')?.status, 'active')
    assert.deepEqual(copy.store.get('mixed-evidence')?.evidence.map((e) => e.ref.quote), ['demo now uses pnpm'])
    assert.equal(copy.mask.records().length, 1, 'only the exact old evidence may enter the persistent mask')

    copy.store.rebuild()
    copy.mask.apply('synthetic boot replay', plan.at, copy.aggregate)
    assert.deepEqual(
      copy.store.get('mixed-evidence')?.evidence.map((e) => e.ref.quote),
      ['demo now uses pnpm'],
      'apply/replay must not expand the old evidence mask to its corrected turn-mate',
    )
    assert.equal(copy.mask.records().length, 1)
  } finally {
    copy.close()
  }
})

test('recurrence: old tool and old port are blocked while corrected and substring controls are accepted', async () => {
  const source = makeSource()
  seed(source.store, { id: 'wrong-tool', o: 'npm', text: 'demo uses npm', seq: 1 })
  seed(source.store, { id: 'wrong-port', p: 'PORT', o: '8081', text: 'demo uses port 8081', seq: 2 })
  const plan = await planAutonomousRepair(source.store.list(), request())
  assert.equal(plan.targets.length, 2)
  const copy = makeCopy(source)
  try {
    executeAutonomousRepair(copy, plan)
    const tooling = new CuratorTooling({
      store: copy.store,
      mask: copy.mask,
      runtime: { engineName: () => 'simple', degraded: () => false, nliMode: () => 'off', nliState: () => 'off', nliUrl: () => '-' },
      nliBackend: () => null,
      aggregate: copy.aggregate,
      config: withSyntheticPrivatePolicy(DEFAULT_CONFIG),
    })
    const exec: ToolExecLike = { agent: { id: 'synthetic-recurrence', session: { events: [{ type: 'user/message', seq: 20 }] } } }
    const ingest = (o: string, text = `demo uses ${o}`) => tooling.ingest({ assertions: [{ s: 'demo', p: 'USES', o, text }] }, exec)

    assert.match(await ingest('npm'), /accepted=0 rejected=1.*tombstoned=1/)
    assert.match(await ingest('8081'), /accepted=0 rejected=1.*tombstoned=1/)
    assert.match(await ingest('pnpm'), /accepted=1 rejected=0/)
    assert.match(await ingest('9090'), /accepted=1 rejected=0/)
    assert.match(await ingest('npmrc'), /accepted=1 rejected=0/)
    assert.match(await ingest('18081'), /accepted=1 rejected=0/)
    assert.equal(copy.store.get('wrong-tool')?.status, 'revoked')
    assert.equal(copy.store.get('wrong-port')?.status, 'revoked')
  } finally {
    copy.close()
  }
})

test('known limitation: the existing numeric recurrence guard rejects a future mixed old/new port correction', async () => {
  const source = makeSource()
  seed(source.store, { id: 'wrong-port', p: 'PORT', o: '8081', text: 'demo uses port 8081', seq: 1 })
  const plan = await planAutonomousRepair(source.store.list(), request())
  const copy = makeCopy(source)
  try {
    executeAutonomousRepair(copy, plan)
    const tooling = new CuratorTooling({
      store: copy.store,
      mask: copy.mask,
      runtime: { engineName: () => 'simple', degraded: () => false, nliMode: () => 'off', nliState: () => 'off', nliUrl: () => '-' },
      nliBackend: () => null,
      aggregate: copy.aggregate,
      config: withSyntheticPrivatePolicy(DEFAULT_CONFIG),
    })
    const exec: ToolExecLike = { agent: { id: 'synthetic-mixed-recurrence', session: { events: [{ type: 'user/message', seq: 20 }] } } }
    const mixedTool = await tooling.ingest(
      { assertions: [{ s: 'demo', p: 'USES', o: 'pnpm', text: 'demo migrated from npm to pnpm' }] },
      exec,
    )
    assert.match(mixedTool, /accepted=1 rejected=0/, 'bare-word corrections allow an old tool in narrative text')
    const mixedPort = await tooling.ingest(
      { assertions: [{ s: 'demo', p: 'PORT', o: '9090', text: 'port changed from 8081 to 9090' }] },
      exec,
    )
    assert.match(mixedPort, /accepted=0 rejected=1/, 'documented fail-closed limitation, not a corrected-value availability success')
    assert.match(mixedPort, /tombstoned: content matches key tok:8081/)
    assert.ok(!copy.store.tombstones().some((t) => t.key === 'tok:9090'))
  } finally {
    copy.close()
  }
})

test('three independent disposable executions are deterministic', async () => {
  const source = makeSource()
  seed(source.store, { id: 'wrong', o: 'npm', text: 'demo uses npm', seq: 1 })
  seed(source.store, { id: 'control', o: 'vitest', text: 'tests use vitest', seq: 1 })
  const plan = await planAutonomousRepair(source.store.list(), request())
  const reports: string[] = []
  const states: string[] = []
  for (let repetition = 0; repetition < 3; repetition++) {
    const copy = makeCopy(source)
    try {
      reports.push(JSON.stringify(executeAutonomousRepair(copy, plan)))
      states.push(state(copy.store, copy.mask))
    } finally {
      copy.close()
    }
  }
  assert.equal(new Set(reports).size, 1)
  assert.equal(new Set(states).size, 1)
})

test('fault injection after evidence removal rolls back tombstones, log, view, and in-memory mask', async () => {
  const source = makeSource()
  seed(source.store, { id: 'wrong', o: 'npm', text: 'demo uses npm', seq: 1 })
  const plan = await planAutonomousRepair(source.store.list(), request())
  const copy = makeCopy(source)
  try {
    const before = state(copy.store, copy.mask)
    copy.store.db.exec(`CREATE TRIGGER fail_old_port_tombstone BEFORE INSERT ON tombstones
      WHEN NEW.key = 'tok:8081' BEGIN SELECT RAISE(ABORT, 'injected autonomous tombstone failure'); END`)
    assert.throws(() => executeAutonomousRepair(copy, plan), /injected autonomous tombstone failure/)
    assert.equal(state(copy.store, copy.mask), before, 'all logical state must roll back after the injected late failure')

    copy.store.db.exec('DROP TRIGGER fail_old_port_tombstone')
    const result = executeAutonomousRepair(copy, plan)
    assert.equal(result.status, 'executed')
    assert.equal(copy.store.get('wrong')?.status, 'revoked')
  } finally {
    copy.close()
  }
})

test('postcondition fault injection detects clean turn-mate damage and rolls back the whole repair', async () => {
  const source = makeSource()
  seed(source.store, { id: 'wrong', o: 'npm', text: 'demo uses npm', seq: 1 })
  seed(source.store, { id: 'clean-mate', o: 'vitest', text: 'tests use vitest', seq: 1 })
  const plan = await planAutonomousRepair(source.store.list(), request())
  const copy = makeCopy(source)
  try {
    const before = state(copy.store, copy.mask)
    copy.store.db.exec(`CREATE TRIGGER inject_clean_collateral AFTER UPDATE ON assertions
      WHEN NEW.id = 'wrong' BEGIN
        UPDATE assertions SET evidence = '[]', status = 'revoked' WHERE id = 'clean-mate';
      END`)
    assert.throws(() => executeAutonomousRepair(copy, plan), /unplanned or incomplete evidence change on clean-mate/)
    assert.equal(state(copy.store, copy.mask), before)

    copy.store.db.exec('DROP TRIGGER inject_clean_collateral')
    executeAutonomousRepair(copy, plan)
    assert.equal(copy.store.get('clean-mate')?.status, 'active')
    assert.equal(copy.store.get('clean-mate')?.evidence.length, 1)
  } finally {
    copy.close()
  }
})

test('plan tampering that mimics a removed corrected-value gate is rejected without mutation', async () => {
  const source = makeSource()
  seed(source.store, { id: 'wrong', o: 'npm', text: 'demo uses npm', seq: 1 })
  seed(source.store, { id: 'corrected', o: 'pnpm', text: 'demo uses pnpm', seq: 2 })
  const valid = await planAutonomousRepair(source.store.list(), request())
  const copy = makeCopy(source)
  try {
    const corrected = copy.store.get('corrected')
    assert.ok(corrected)
    const evidence = corrected.evidence[0]
    assert.ok(evidence)
    const evidenceKey = JSON.stringify(evidence)
    const tampered = JSON.parse(JSON.stringify(valid)) as AutonomousRepairPlan
    tampered.targets = [{
      assertionId: corrected.id,
      evidenceKey,
      evidenceSha256: createHash('sha256').update(evidenceKey).digest('hex'),
      sessionId: evidence.ref.sessionId,
      seq: evidence.ref.seq,
      oldValues: [],
      origin: 'fallback',
      rationale: 'fault injection: planner corrected-value gate removed',
    }]
    const before = state(copy.store, copy.mask)
    assert.throws(() => executeAutonomousRepair(copy, tampered), /refusing unsafe fallback target: FALLBACK_UNSAFE/)
    assert.equal(state(copy.store, copy.mask), before)
  } finally {
    copy.close()
  }
})

test('snapshot drift between dry run and execution fails closed', async () => {
  const source = makeSource()
  seed(source.store, { id: 'wrong', o: 'npm', text: 'demo uses npm', seq: 1 })
  const plan = await planAutonomousRepair(source.store.list(), request())
  const copy = makeCopy(source)
  try {
    seed(copy.store, { id: 'late-write', o: 'vitest', text: 'late synthetic control', seq: 8 })
    const before = state(copy.store, copy.mask)
    assert.throws(() => executeAutonomousRepair(copy, plan), /differs from the dry-run snapshot/)
    assert.equal(state(copy.store, copy.mask), before)
  } finally {
    copy.close()
  }
})
