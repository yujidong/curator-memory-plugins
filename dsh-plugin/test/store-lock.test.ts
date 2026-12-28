// Cross-process SQLite lock regression for 41-R F6 / Erratum 3.
// A child process holds a shared read transaction while this process writes through
// SqliteCuratorStore. The failure-injection arm restores the old busy_timeout=0
// behavior and verifies atomic rollback plus recovery after the reader leaves.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import type { CuratorWriteRecord } from '../src/curator-log.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'

const HOLDER = fileURLToPath(new URL('./fixtures/sqlite-read-lock-holder.mjs', import.meta.url))
const aggregate = (evidence: readonly { lambda: number; pi: number }[]): number =>
  evidence.reduce((sum, e) => sum + e.lambda * e.pi, 0)

function record(id = 'lock-write'): CuratorWriteRecord {
  return {
    kind: 'write',
    ts: 1,
    assertion: {
      id,
      core: { s: 'lock-probe', p: 'HAS_VALUE', o: id, schemaId: 'test@1' },
      text: `cross-process write ${id}`,
    },
    contribution: {
      ref: { sessionId: 'lock-session', seq: 1, role: 'user' },
      lambda: 1,
      pi: 1,
      obs: 1,
      ts: 1,
      extractor: 'lock-test@1',
    },
    provenance: [{ sessionId: 'lock-session', seq: 1, role: 'user' }],
    extraction: { extractor: 'lock-test@1', confidence: 1 },
    score: { engine: 'simple', value: 1 },
  }
}

async function waitForReady(child: ChildProcess, readyPath: string): Promise<void> {
  const deadline = Date.now() + 4_000
  while (!existsSync(readyPath)) {
    if (child.exitCode !== null) throw new Error(`lock holder exited early with code ${child.exitCode}`)
    if (Date.now() >= deadline) {
      child.kill()
      throw new Error('timed out waiting for the child read transaction')
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function withExternalReadLock(dbPath: string, holdMs: number, fn: () => void): Promise<void> {
  const readyPath = join(dirname(dbPath), `${randomUUID()}.ready`)
  const child = spawn(process.execPath, ['--experimental-sqlite', HOLDER, dbPath, readyPath, String(holdMs)], {
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  try {
    await waitForReady(child, readyPath)
    fn()
  } finally {
    let code = child.exitCode
    if (code === null) [code] = (await once(child, 'exit')) as [number | null]
    assert.equal(code, 0, 'lock holder must release its transaction cleanly')
  }
}

test('store: a cross-process reader cannot make a committed write fail immediately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'curator-lock-success-'))
  const dbPath = join(dir, 'curator.sqlite')
  const store = SqliteCuratorStore.open(dbPath, { aggregate, clock: () => 0 })
  try {
    await withExternalReadLock(dbPath, 150, () => store.applyWrite(record()))
    const timeout = store.db.prepare('PRAGMA busy_timeout').get() as { timeout: number }
    assert.ok(timeout.timeout > 0, 'the connection must wait for transient cross-process locks')
    assert.equal(store.log().length, 1)
    assert.equal(store.get('lock-write')?.status, 'active')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('store failure injection: busy_timeout=0 restores the old lock error and write rolls back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'curator-lock-rollback-'))
  const dbPath = join(dir, 'curator.sqlite')
  const store = SqliteCuratorStore.open(dbPath, { aggregate, clock: () => 0 })
  try {
    store.db.exec('PRAGMA busy_timeout = 0')
    await withExternalReadLock(dbPath, 100, () => {
      assert.throws(() => store.applyWrite(record()), /database is locked/)
    })
    assert.equal(store.log().length, 0, 'the append-only log must not retain a partial write')
    assert.equal(store.get('lock-write'), null, 'the materialized view must not retain a partial write')

    store.applyWrite(record())
    assert.equal(store.log().length, 1, 'the same write succeeds after the external reader leaves')
    const before = JSON.stringify(store.list())
    store.rebuild()
    assert.equal(JSON.stringify(store.list()), before, 'recovery preserves view = fold(log)')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
