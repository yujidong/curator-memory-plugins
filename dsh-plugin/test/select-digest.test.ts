// A9 专项:selectDigest 单一事实源——fill 收窄(F12)、project 分层、同 subject 上限、按日轮转确定性。
import test from 'node:test'
import assert from 'node:assert/strict'
import { selectDigest } from '../src/inject/pre-step.ts'
import type { KGAssertion } from '../src/model.ts'

let n = 0
function mk(partial: { s: string; o: string; text?: string; project?: string; age?: number }): KGAssertion {
  const ts = Date.now() - (partial.age ?? 0)
  return {
    id: `t${n++}`,
    core: { s: partial.s, p: 'HAS_FACT', o: partial.o, schemaId: 't@1', ...(partial.project ? { project: partial.project } : {}) },
    text: partial.text ?? `${partial.s} 的 ${partial.o}`,
    status: 'active',
    supersedes: [],
    contradicts: [],
    evidence: [{ ref: { sessionId: 's1', seq: 1, role: 'user' }, lambda: 1, pi: 1, obs: 1, ts, extractor: 'host-model@1' }],
    score: 1,
    createdAt: ts,
    updatedAt: ts,
  }
}
const score = () => 1

test('A9/F12:全局补位收窄为 maxFill(≤4)而非广播 10 条(fillScope=global 或项目未知)', () => {
  const facts = Array.from({ length: 20 }, (_, i) => mk({ s: `subj-${i}`, o: `fact-${i}` }))
  const legacy = selectDigest(facts, score, { cwd: 'workspace/other-proj', topN: 10, rotate: false, fillScope: 'global' })
  assert.equal(legacy.length, 4, 'global:无相关事实 → 只补 4 条(块变短,不再广播)')
  const unknown = selectDigest(facts, score, { topN: 10, rotate: false })
  assert.equal(unknown.length, 4, '项目未知无法限定 → 同样只补 4 条')
})

test('read-replay:项目已知时不拿别的项目/无标注的事实补位——没有本项目事实就是空摘要', () => {
  const foreign = Array.from({ length: 20 }, (_, i) => mk({ s: `subj-${i}`, o: `fact-${i}`, project: 'other-project' }))
  assert.equal(selectDigest(foreign, score, { cwd: 'workspace/projects/mine', topN: 10, rotate: false }).length, 0, '别的项目的事实不广播进来')
  const untagged = Array.from({ length: 20 }, (_, i) => mk({ s: `subj-${i}`, o: `fact-${i}` }))
  assert.equal(selectDigest(untagged, score, { cwd: 'workspace/projects/mine', topN: 10, rotate: false }).length, 0, '无标注事实不广播进来')
  // 本项目事实走相关性分层(+8),不受补位范围影响;标注大小写不敏感
  const mine = Array.from({ length: 3 }, (_, i) => mk({ s: `mine-${i}`, o: `local-${i}`, project: 'Mine' }))
  const out = selectDigest([...foreign, ...mine], score, { cwd: 'workspace/projects/mine', topN: 10, rotate: false })
  assert.deepEqual(out.map((a) => a.core.o), ['local-0', 'local-1', 'local-2'], '本项目 3 条进摘要,别的不补位')
  const global = selectDigest([...foreign, ...mine], score, { cwd: 'workspace/projects/mine', topN: 10, rotate: false, fillScope: 'global' })
  assert.equal(global.length, 7, "global:相关 3 + 补位补齐 min(maxFill=4, topN-3)")
})

test('A9:project 精确分层置顶 + 相关事实可占满 topN', () => {
  const facts = [
    mk({ s: 'proj', o: 'tagged-1', project: 'curator' }),
    mk({ s: 'proj', o: 'tagged-2', project: 'curator' }),
    mk({ s: 'proj', o: 'tagged-3', project: 'curator' }),
    mk({ s: 'curator 观测', o: 'token-1' }),          // subject 词面命中
    ...Array.from({ length: 10 }, (_, i) => mk({ s: `other-${i}`, o: `noise-${i}` })),
  ]
  const out = selectDigest(facts, score, { cwd: 'workspace/projects/curator', topN: 10, rotate: false })
  assert.equal(out[0]?.core.project, 'curator', 'project 标注精确匹配置顶')
  assert.equal(out[3]?.core.o, 'token-1', '词面相关次之')
  assert.equal(out.length, 4, '3 tagged + 1 词面相关;无标注的 noise 不是本项目事实,不补位(旧行为会补到 8)')
})

test('A9:同 subject ≤3(多样性)', () => {
  const facts = Array.from({ length: 8 }, (_, i) => mk({ s: 'same-subject', o: `v${i}`, project: 'curator' }))
  const out = selectDigest(facts, score, { cwd: 'workspace/curator', topN: 10, rotate: false })
  const fromSame = out.filter((a) => a.core.s === 'same-subject').length
  assert.equal(fromSame, 3, '同 subject 最多 3 条')
})

test('A9/P5:fill 按日轮转——同日确定,不同日错开(长尾 surfaced)', () => {
  // 补位机制(轮转/年龄门槛)只在 global 补位池上存在:项目已知时缺省不再跨项目补位
  const facts = Array.from({ length: 20 }, (_, i) => mk({ s: `subj-${i}`, o: `fact-${i}` }))
  const day1 = 1_700_000_000_000
  const day2 = day1 + 86_400_000
  const a = selectDigest(facts, score, { cwd: 'workspace/other', topN: 10, rotate: true, now: day1, fillScope: 'global' }).map((x) => x.id)
  const a2 = selectDigest(facts, score, { cwd: 'workspace/other', topN: 10, rotate: true, now: day1, fillScope: 'global' }).map((x) => x.id)
  const b = selectDigest(facts, score, { cwd: 'workspace/other', topN: 10, rotate: true, now: day2, fillScope: 'global' }).map((x) => x.id)
  assert.deepEqual(a, a2, '同日确定性')
  assert.notDeepEqual(a, b, '不同日 fill 窗口错开')
  const union = new Set([...a, ...b])
  assert.ok(union.size > 4, '两日合计 surfaced 超过单日(长尾可见)')
})

test('A10:fill 年龄门槛——超 28 天未复证的事实不进全局补位', () => {
  const now = Date.now()
  const facts = [
    mk({ s: 'fresh-1', o: 'new', age: 1 * 24 * 3600 * 1000 }),
    mk({ s: 'fresh-2', o: 'new', age: 2 * 24 * 3600 * 1000 }),
    mk({ s: 'old-1', o: 'ancient', age: 40 * 24 * 3600 * 1000 }),
    mk({ s: 'old-2', o: 'ancient', age: 50 * 24 * 3600 * 1000 }),
  ]
  const out = selectDigest(facts, score, { cwd: 'workspace/other', topN: 10, rotate: false, now, maxFillAgeMs: 28 * 24 * 3600 * 1000, fillScope: 'global' })
  assert.equal(out.length, 2, '只补 fresh 两条,超龄不进 fill')
  assert.ok(out.every((a) => !a.id.includes('old')), '陈旧事实被 fill 排除')
})
