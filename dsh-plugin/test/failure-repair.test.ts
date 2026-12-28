import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG } from '../src/config.ts'
import type { CuratorWriteRecord } from '../src/curator-log.ts'
import { EvidenceMask } from '../src/governance/evidence-mask.ts'
import { FailureRepairService } from '../src/governance/failure-repair.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'

interface Fixture {
  store: SqliteCuratorStore
  mask: EvidenceMask
  service: FailureRepairService
  directory: string
  close(): void
}

function fixture(): Fixture {
  const directory = mkdtempSync(join(tmpdir(), 'curator-failure-repair-test-'))
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 1000, now: () => 0 })
  const mask = new EvidenceMask()
  const aggregate = mask.wrapAggregate((evidence) => scorer.aggregate(evidence))
  const store = SqliteCuratorStore.open(join(directory, 'store.sqlite'), {
    aggregate,
    clock: () => 100,
    functionalPredicates: DEFAULT_CONFIG.governance.functionalPredicates,
  })
  mask.bind(store)
  const service = new FailureRepairService({
    store,
    mask,
    aggregate: (evidence) => scorer.aggregate(evidence),
    backupDirectory: join(directory, 'backups'),
    now: () => 100,
  })
  return {
    store,
    mask,
    service,
    directory,
    close() {
      store.close()
      rmSync(directory, { recursive: true, force: true })
    },
  }
}

function seed(store: SqliteCuratorStore, id: string, text: string, seq = 1, project?: string): void {
  const ref = { sessionId: 'synthetic-session', seq, role: 'assistant' as const, quote: text }
  const record: CuratorWriteRecord = {
    kind: 'write',
    ts: seq,
    assertion: {
      id,
      core: { s: 'demo', p: 'USES', o: id, schemaId: 'synthetic@1', ...(project ? { project } : {}) },
      text,
    },
    contribution: { ref, lambda: 1, pi: 1, obs: 1, ts: seq, extractor: 'synthetic-test@1' },
    provenance: [ref],
    extraction: { extractor: 'synthetic-test@1', confidence: 1 },
    score: { engine: 'simple', value: 1 },
  }
  store.applyWrite(record)
}

function state(store: SqliteCuratorStore, mask: EvidenceMask): string {
  return JSON.stringify({ assertions: store.list(), log: store.log(), tombstones: store.tombstones(), mask: mask.records() })
}

test('four-stage protocol plans without mutation, then revokes only selected lines after confirmation', () => {
  const f = fixture()
  try {
    seed(f.store, 'wrong', 'demo uses npm', 1, 'demo')
    seed(f.store, 'restatement', 'the package manager is npm', 2, 'demo')
    seed(f.store, 'corrected', 'demo migrated from npm to pnpm', 3, 'demo')
    seed(f.store, 'clean', 'tests use node --test', 4, 'demo')
    const before = state(f.store, f.mask)

    const candidates = f.service.candidates({ failure: 'npm test failed', project: 'demo' })
    assert.equal(candidates.status, 'candidates')
    assert.equal(candidates.candidates.length, 4)
    const repairId = candidates.repairId
    const selected = f.service.select({
      repairId,
      targets: [{ id: 'wrong', rationale: 'this line instructed the failing command' }],
    })
    assert.equal(selected.status, 'selected')
    assert.match(selected.text, /affirm|correct|unrelated/i)
    const plan = f.service.plan({
      repairId,
      restatements: [{ id: 'restatement', affirmsTargetId: 'wrong', rationale: 'it affirms npm as correct' }],
      protectedValues: ['pnpm'],
    })
    assert.equal(plan.status, 'ready')
    assert.equal(plan.dryRun, true)
    assert.deepEqual(plan.targets.map((target) => target.id).sort(), ['restatement', 'wrong'])
    assert.equal(state(f.store, f.mask), before, 'all planning stages are mutation-free')
    assert.throws(() => f.service.execute({ repairId, confirm: false, dryRun: false }), /explicit confirmation/i)

    const result = f.service.execute({ repairId, confirm: true, dryRun: false })
    assert.equal(result.status, 'executed')
    assert.ok(result.backupPath && existsSync(result.backupPath))
    assert.equal(f.store.get('wrong')?.status, 'revoked')
    assert.equal(f.store.get('restatement')?.status, 'revoked')
    assert.equal(f.store.get('corrected')?.status, 'active')
    assert.equal(f.store.get('corrected')?.evidence.length, 1)
    assert.equal(f.store.get('clean')?.status, 'active')
    assert.equal(f.store.get('clean')?.evidence.length, 1)
    assert.ok(f.store.tombstones().some((entry) => entry.key === 'lit:demo uses npm'))
    assert.ok(!f.store.tombstones().some((entry) => entry.key === 'tok:pnpm'))
  } finally {
    f.close()
  }
})

test('protected values and invalid second-stage links block planning without mutation', () => {
  const f = fixture()
  try {
    seed(f.store, 'mixed', 'demo migrated from npm to pnpm')
    seed(f.store, 'other', 'tests use node --test', 2)
    const { repairId } = f.service.candidates({ failure: 'npm failed' })
    f.service.select({ repairId, targets: [{ id: 'mixed', rationale: 'selected by the host' }] })
    assert.throws(
      () => f.service.plan({ repairId, restatements: [{ id: 'other', affirmsTargetId: 'missing', rationale: 'bad link' }] }),
      /unknown selected target/i,
    )
    const before = state(f.store, f.mask)
    assert.throws(() => f.service.plan({ repairId, restatements: [], protectedValues: ['pnpm'] }), /protected value/i)
    assert.equal(state(f.store, f.mask), before)
    assert.throws(() => f.service.execute({ repairId, confirm: true, dryRun: false }), /ready|plan/i)
  } finally {
    f.close()
  }
})

test('unrelated writes are allowed after planning but target drift is refused', () => {
  const f = fixture()
  try {
    seed(f.store, 'wrong', 'demo uses npm')
    const { repairId } = f.service.candidates({ failure: 'npm failed' })
    f.service.select({ repairId, targets: [{ id: 'wrong', rationale: 'caused the failure' }] })
    f.service.plan({ repairId, restatements: [] })
    seed(f.store, 'unrelated', 'a new durable convention arrived', 2)
    assert.equal(f.service.execute({ repairId, confirm: true, dryRun: false }).status, 'executed')
    assert.equal(f.store.get('unrelated')?.status, 'active')

    seed(f.store, 'drift', 'yarn is recommended', 3)
    const second = f.service.candidates({ failure: 'yarn failed' })
    f.service.select({ repairId: second.repairId, targets: [{ id: 'drift', rationale: 'caused the failure' }] })
    f.service.plan({ repairId: second.repairId, restatements: [] })
    seed(f.store, 'drift', 'yarn is recommended', 4)
    const before = state(f.store, f.mask)
    assert.throws(() => f.service.execute({ repairId: second.repairId, confirm: true, dryRun: false }), /changed since the plan/i)
    assert.equal(state(f.store, f.mask), before)
  } finally {
    f.close()
  }
})

test('a late execution failure rolls back evidence, tombstones, and in-memory mask state', () => {
  const f = fixture()
  try {
    seed(f.store, 'wrong', 'demo uses npm')
    const { repairId } = f.service.candidates({ failure: 'npm failed' })
    f.service.select({ repairId, targets: [{ id: 'wrong', rationale: 'caused the failure' }] })
    f.service.plan({ repairId, restatements: [] })
    const before = state(f.store, f.mask)
    const original = f.store.addTombstoneWithinTransaction.bind(f.store)
    f.store.addTombstoneWithinTransaction = () => {
      throw new Error('injected tombstone failure')
    }
    assert.throws(() => f.service.execute({ repairId, confirm: true, dryRun: false }), /injected tombstone failure/)
    f.store.addTombstoneWithinTransaction = original
    assert.equal(state(f.store, f.mask), before)
  } finally {
    f.close()
  }
})
