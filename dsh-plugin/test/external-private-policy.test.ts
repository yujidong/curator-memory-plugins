import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test, { type TestContext } from 'node:test'
import {
  isDenyAllExternalPrivatePolicy,
  loadExternalPrivatePolicy,
  loadExternalPrivatePolicyFromEnvironment,
  PRIVATE_POLICY_PATH_ENV,
  PRIVATE_POLICY_SHA256_ENV,
  unavailableExternalPrivatePolicy,
} from '../src/config.ts'
import { sanitizeEvent } from '../src/sanitizer.ts'

const POLICY = {
  schemaVersion: 1,
  pathDenylist: ['Synthetic-Private-Course'],
  contentDenylist: ['synthetic\\s+restricted\\s+content'],
}

function fixture(t: TestContext, value: unknown = POLICY) {
  const root = mkdtempSync(join(tmpdir(), 'curator-external-policy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const filePath = join(root, 'private-policy.json')
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value), 'utf8')
  writeFileSync(filePath, bytes)
  return { root, filePath, expectedSha256: createHash('sha256').update(bytes).digest('hex') }
}

function assertDenyAll(options: { pathDenylist: string[]; contentDenylist: string[] }) {
  assert.equal(sanitizeEvent({ content: 'ordinary synthetic text' }, options).ok, false, 'pathless input must also fail closed')
  assert.equal(sanitizeEvent({ cwd: 'workspace', filePaths: ['input.json'], content: 'ordinary synthetic text' }, options).ok, false)
  assert.equal(sanitizeEvent({ cwd: 'workspace', filePaths: ['input.json'], content: '' }, options).ok, false)
}

test('external private policy: valid pinned file preserves path and content deny behavior', (t) => {
  const { filePath, expectedSha256 } = fixture(t)
  const options = loadExternalPrivatePolicy({ filePath, expectedSha256: expectedSha256.toUpperCase() })
  assert.deepEqual(options, { pathDenylist: POLICY.pathDenylist, contentDenylist: POLICY.contentDenylist })
  assert.equal(sanitizeEvent({ cwd: 'workspace/synthetic-private-course/input', content: 'clean' }, options).ok, false)
  const backslashPath = ['workspace', 'SYNTHETIC-PRIVATE-COURSE', 'input'].join('\\')
  assert.equal(sanitizeEvent({ cwd: backslashPath, content: 'clean' }, options).ok, false)
  assert.equal(sanitizeEvent({ cwd: 'workspace/public', content: 'synthetic restricted content' }, options).ok, false)
  assert.equal(sanitizeEvent({ cwd: 'workspace/public', content: 'ordinary synthetic text' }, options).ok, true)
})

test('external private policy: environment supplies location and integrity pin without embedding policy values', (t) => {
  const { filePath, expectedSha256 } = fixture(t)
  const valid = loadExternalPrivatePolicyFromEnvironment({
    [PRIVATE_POLICY_PATH_ENV]: filePath,
    [PRIVATE_POLICY_SHA256_ENV]: expectedSha256,
  })
  assert.deepEqual(valid.pathDenylist, POLICY.pathDenylist)
  assert.equal(sanitizeEvent({ cwd: 'workspace/public', content: 'ordinary synthetic text' }, valid).ok, true)
  assertDenyAll(loadExternalPrivatePolicyFromEnvironment({}))
})

test('external private policy: missing, relative, unreadable, and tampered inputs all deny every input', (t) => {
  const valid = fixture(t)
  const missing = join(valid.root, 'absent.json')
  const cases = [
    {},
    { filePath: valid.filePath },
    { expectedSha256: valid.expectedSha256 },
    { filePath: 'relative-policy.json', expectedSha256: valid.expectedSha256 },
    { filePath: missing, expectedSha256: valid.expectedSha256 },
    { filePath: valid.filePath, expectedSha256: '0'.repeat(64) },
    { filePath: valid.filePath, expectedSha256: 'not-a-hash' },
  ]
  for (const options of cases) assertDenyAll(loadExternalPrivatePolicy(options))
  writeFileSync(valid.filePath, `${JSON.stringify(POLICY)}\n`, 'utf8')
  assertDenyAll(loadExternalPrivatePolicy({ filePath: valid.filePath, expectedSha256: valid.expectedSha256 }))
})

test('external private policy: malformed JSON and invalid schemas or regexes fail closed', (t) => {
  const invalidValues: unknown[] = [
    Buffer.from('{not-json', 'utf8'),
    null,
    [],
    { ...POLICY, schemaVersion: 2 },
    { schemaVersion: 1, pathDenylist: POLICY.pathDenylist },
    { ...POLICY, extra: true },
    { ...POLICY, pathDenylist: [] },
    { ...POLICY, pathDenylist: [''] },
    { ...POLICY, pathDenylist: [' padded '] },
    { ...POLICY, pathDenylist: ['ok', 3] },
    { ...POLICY, contentDenylist: ['[invalid'] },
  ]
  for (const value of invalidValues) {
    const { filePath, expectedSha256 } = fixture(t, value)
    assertDenyAll(loadExternalPrivatePolicy({ filePath, expectedSha256 }))
  }
})

test('external private policy: deny-all state is recognizable from the policy alone (so tools can report it)', (t) => {
  const { filePath, expectedSha256 } = fixture(t)
  const loaded = loadExternalPrivatePolicy({ filePath, expectedSha256 })
  assert.equal(isDenyAllExternalPrivatePolicy(unavailableExternalPrivatePolicy()), true)
  assert.equal(isDenyAllExternalPrivatePolicy(loadExternalPrivatePolicyFromEnvironment({})), true)
  assert.equal(isDenyAllExternalPrivatePolicy(loaded), false)
  // only one of the two sentinels is not the unavailable state
  assert.equal(isDenyAllExternalPrivatePolicy({ pathDenylist: [''], contentDenylist: [] }), false)
  assert.equal(isDenyAllExternalPrivatePolicy({ pathDenylist: ['x'], contentDenylist: ['^'] }), false)
})

test('external private policy: public config source contains no legacy concrete private path terms', () => {
  const source = readFileSync(new URL('../src/config.ts', import.meta.url), 'utf8').toLowerCase()
  const protectedTerms = [
    ['io', 't106'], ['io', 't215'], ['gra', 'des'], ['bud', 'get'],
  ].map(parts => parts.join(''))
  for (const term of protectedTerms) assert.equal(source.includes(term), false, `source contains protected term index ${protectedTerms.indexOf(term)}`)
})

test('external private policy: rollback to fail-open fallback makes the regression fail', async (t) => {
  const source = readFileSync(new URL('../src/config.ts', import.meta.url), 'utf8')
  const needle = 'return unavailableExternalPrivatePolicy()'
  assert.ok(source.includes(needle))
  const mutated = source.replaceAll(needle, 'return { pathDenylist: [], contentDenylist: [] }')
  assert.notEqual(mutated, source)
  const root = mkdtempSync(join(tmpdir(), 'curator-policy-rollback-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const mutantPath = join(root, 'config-rollback.ts')
  writeFileSync(mutantPath, mutated, 'utf8')
  const mutant = await import(pathToFileURL(mutantPath).href)
  assertDenyAll(loadExternalPrivatePolicy())
  const fallback = unavailableExternalPrivatePolicy()
  assertDenyAll(fallback)
  const unsafe = mutant.loadExternalPrivatePolicy() as { pathDenylist: string[]; contentDenylist: string[] }
  assert.equal(sanitizeEvent({ cwd: 'workspace', content: 'ordinary synthetic text' }, unsafe).ok, true)
  assert.equal(sanitizeEvent({ content: 'ordinary synthetic text' }, unsafe).ok, true)
})
