// A6 注入密度:单条事实截断(可选,缺省不截断保持实验臂行为)。
import test from 'node:test'
import assert from 'node:assert/strict'
import { renderMemoryBlock, estimateTokens } from '../src/retrieval/render.ts'
import type { KGAssertion } from '../src/model.ts'

const longFact = '研究日志型长事实'.repeat(30) // ~150 CJK token
const mk = (id: string, text: string, score = 3): KGAssertion => ({
  id,
  core: { s: 'proj', p: 'HAS_CONVENTION', o: id, schemaId: 'pc@1' },
  text,
  status: 'active',
  supersedes: [],
  contradicts: [],
  evidence: [{ ref: { sessionId: 's1', seq: 1, role: 'user' }, lambda: 1, pi: 1, obs: 1, ts: 1, extractor: 'host-model@1' }],
  score,
  createdAt: 1,
  updatedAt: 1,
})

test('A6:maxFactTokens 截断单条事实,块密度回升;缺省不截断', () => {
  const facts = [mk('a', longFact), mk('b', longFact), mk('c', longFact)]
  const clipped = renderMemoryBlock(facts, { maxTokens: 400, maxFactTokens: 80 })
  const lines = clipped.split('\n').filter((l) => l.startsWith('- ['))
  assert.ok(lines.length >= 3, `截断后应装下 3 条,实际 ${lines.length}`)
  assert.ok(lines.every((l) => l.includes('…')), '每条被截断且带省略号')
  assert.ok(estimateTokens(clipped) <= 400, '块预算受控')

  const raw = renderMemoryBlock([mk('a', longFact)], { maxTokens: 400 })
  assert.ok(raw.includes(longFact), '缺省(不传 maxFactTokens)不截断——实验臂行为不变')
})
