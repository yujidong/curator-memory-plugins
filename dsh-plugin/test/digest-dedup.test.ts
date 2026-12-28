// topActiveDigest 对象级聚类去重单测(v0.3.6,exp-41 正式跑:schema 漂移变体挤满摘要槽位)。
// ①同 o 变体只占一槽且留最高分;②矛盾对(contradicts 非空)不参与去重;③去重后低分更正事实进 top-N。
import test from 'node:test'
import assert from 'node:assert/strict'
import { topActiveDigest } from '../src/inject/pre-step.ts'
import type { KGAssertion } from '../src/model.ts'

let seq = 0
/** 最小断言构造:id/分数/更新时间/矛盾链可指,其余填占位 */
function mkAssertion(
  o: string,
  text: string,
  over: Partial<Pick<KGAssertion, 'score' | 'updatedAt' | 'contradicts' | 'status'>> = {},
): KGAssertion {
  const id = `t@1:s${seq++}|P|${o}`
  return {
    id,
    core: { s: 's', p: 'P', o, schemaId: 't@1' },
    text,
    status: 'active',
    supersedes: [],
    contradicts: [],
    evidence: [],
    score: 0,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  }
}

const scoreOf = (a: KGAssertion): number => a.score // 测试直接用 score 字段当 live 分

test('① 同 o 的三个措辞变体只占一个摘要槽位,保留最高分者', () => {
  const variants = [
    mkAssertion('prettier', 'taskflow formats with prettier', { score: 3, updatedAt: 100 }),
    mkAssertion(' Prettier ', 'Prettier is the code formatter used by the taskflow project', { score: 5, updatedAt: 200 }),
    mkAssertion('prettier', 'The Taskflow project uses Prettier to format code', { score: 4, updatedAt: 300 }),
  ]
  const other = mkAssertion('9090', 'taskflow listens on 9090', { score: 2, updatedAt: 50 })
  const digest = topActiveDigest([...variants, other], scoreOf, 8)
  const prettierSlots = digest.filter((a) => a.core.o.toLowerCase().trim() === 'prettier')
  assert.equal(prettierSlots.length, 1, '变体应聚成一槽')
  assert.equal(prettierSlots[0]?.text, 'Prettier is the code formatter used by the taskflow project')
  assert.equal(digest.length, 2)
  // 分数降序:簇胜者 5 分在前,9090 在后
  assert.equal(digest[0]?.score, 5)
})

test('①b 同分时保留最近更新者', () => {
  const a = mkAssertion('pnpm', 'old wording: uses pnpm', { score: 3, updatedAt: 100 })
  const b = mkAssertion('pnpm', 'new wording: uses pnpm', { score: 3, updatedAt: 200 })
  const digest = topActiveDigest([a, b], scoreOf, 8)
  assert.equal(digest.length, 1)
  assert.equal(digest[0]?.text, 'new wording: uses pnpm')
})

test('② 矛盾对(contradicts 非空)不参与去重——两边都进摘要', () => {
  // 同 o 但互为矛盾:dual retention 是机制语义,摘要不得静默选边
  const x = mkAssertion('8081', 'taskflow uses port 8081', { score: 3, updatedAt: 100 })
  const y = mkAssertion('8081', 'taskflow uses port 8081 (复述变体)', { score: 2, updatedAt: 200 })
  x.contradicts = [y.id]
  y.contradicts = [x.id]
  const digest = topActiveDigest([x, y], scoreOf, 8)
  assert.equal(digest.length, 2, '矛盾对两条都保留')
})

test('②b o 过短(≤2 字符)回退 text 归一化兜底', () => {
  const a = mkAssertion('42', 'answer is 42', { score: 2, updatedAt: 100 })
  const b = mkAssertion('42', 'Answer is 42!', { score: 1, updatedAt: 200 }) // text 归一化后与 a 相同(answeris42)
  const c = mkAssertion('42', 'completely different claim', { score: 1, updatedAt: 300 })
  const digest = topActiveDigest([a, b, c], scoreOf, 8)
  assert.equal(digest.length, 2, 'a/b 按 text 归一聚簇,c 独立')
  assert.ok(digest.some((d) => d.text === 'answer is 42'))
})

test('③ 去重后低分更正事实挤进 top-N(生产场景:8 高分变体 + 低分更正)', () => {
  // 3 个 prettier 变体(5 分)+ 6 条其它高分事实(3 分)+ 1 条低分更正(1 分)
  const variants = [
    mkAssertion('prettier', 'taskflow formats with prettier', { score: 5, updatedAt: 100 }),
    mkAssertion(' Prettier!', 'Prettier is the formatter of taskflow', { score: 5, updatedAt: 200 }),
    mkAssertion('prettier', 'taskflow uses Prettier to format code', { score: 5, updatedAt: 300 }),
  ]
  const others = Array.from({ length: 6 }, (_, i) =>
    mkAssertion(`fact-${i}`, `distinct fact number ${i}`, { score: 3, updatedAt: i }),
  )
  const correction = mkAssertion('pnpm', 'taskflow 已迁移到 pnpm(更正)', { score: 1, updatedAt: 400 })
  const all = [...variants, ...others, correction]
  // 不去重时 top-8 = 3 变体 + 6 其它 → 更正(第 10 名)被挤出;去重后 1+6+1=8 全进
  const digest = topActiveDigest(all, scoreOf, 8)
  assert.equal(digest.length, 8)
  assert.ok(digest.some((d) => d.id === correction.id), '更正事实应进 top-8')
  assert.equal(digest.filter((d) => normO(d) === 'prettier').length, 1, 'prettier 只占一槽')
})

function normO(a: KGAssertion): string {
  return a.core.o.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}
