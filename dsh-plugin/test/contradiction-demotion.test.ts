// 迭代 4 修复 2 单测:证据加权降级(contradictionDemotion,P4 Phase A H2-subst 负结果的
// 设计假设验证)。语义:矛盾判定的证据在给挑战者记正支持的同时,给每个被攻击邻居追加
// 第二条 write 记录(同 provenance ref 的负贡献 λ=−λ_attack,π=π_k)——
//   ① 走 store 常规写入路径 → 可加性/fold 不变量保持(分数 ≡ aggregate(evidence));
//   ② 同 ref → 撤销挑战会话同时移除挑战者支持与现任降级(核心安全性质,必须验证);
//   ③ 缺省 false → Phase A 臂语义不变(无第二条记录);simple 引擎永不降级。
import test from 'node:test'
import assert from 'node:assert/strict'
import { IngestPipeline } from '../src/ingest/pipeline.ts'
import type { Extractor, IngestEvent } from '../src/ingest/extractor.ts'
import { SimpleScorer } from '../src/scoring/simple.ts'
import { LLRScorer, FALLBACK_CAL } from '../src/scoring/llr-scorer.ts'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'
import type { NliBackend, NliProbs } from '../src/scoring/nli.ts'
import { pinnedSyntheticPrivatePolicy } from './fixtures/synthetic-private-policy.ts'

const SANITIZER = pinnedSyntheticPrivatePolicy()
const id = (o: string) => `p:repo|USES_PM|${o}`
const TEXT = { pnpm: 'The repository uses pnpm for dependencies.', npm: 'The repository uses npm for dependencies.' }

/** 词界精确匹配的脚本提取器:\bnpm\b → challenger,\bpnpm\b → incumbent(各只命中一个) */
class TagExtractor implements Extractor {
  readonly name = 'tag@1'
  async extract(event: IngestEvent) {
    if (/\bnpm\b/u.test(event.text))
      return [{ core: { s: 'repo', p: 'USES_PM', o: 'npm', schemaId: 'p' }, text: TEXT.npm, confidence: 0.9 }]
    if (/\bpnpm\b/u.test(event.text))
      return [{ core: { s: 'repo', p: 'USES_PM', o: 'pnpm', schemaId: 'p' }, text: TEXT.pnpm, confidence: 0.9 }]
    return []
  }
}

/**
 * Mock NLI(矛盾触发形态,premise 敏感):挑战 premise("switched to npm")对自身
 * (challenger)高 entail、对现任高 contradict —— 替换式攻击的真实形态(挑战者积累
 * 正支持,同时对现任产生 VP 攻击信号)。支持 premise("uses pnpm")反向对称。
 * 配 FALLBACK_CAL:攻击观测 obs=0.02 → λ_attack=+5(clip)、π=2 → VP=10 → F≈8.5>3
 * → contradicts 触发;支持观测 obs=0.9 → λ_support=+5。
 */
function attackNli(): NliBackend {
  const E: NliProbs = { entail: 0.9, neutral: 0.05, contradict: 0.05 }
  const ATK: NliProbs = { entail: 0.02, neutral: 0.03, contradict: 0.95 }
  const RP: NliProbs = { entail: 0.05, neutral: 0.85, contradict: 0.10 }
  return {
    modelId: 'mock',
    probs: async (premise: string, hyps: string[]) =>
      hyps.map((h): NliProbs => {
        if (h !== TEXT.pnpm && h !== TEXT.npm) return RP
        const proNpm = /switched to npm/u.test(premise)
        return h === TEXT.npm ? (proNpm ? E : ATK) : proNpm ? ATK : E
      }),
  }
}

function llrScorer() {
  return new LLRScorer(attackNli(), new Map([['*', FALLBACK_CAL]]), {
    clip: 5, minPi: 0.1, topK: 2, sigmaVp: 1.17, sigmaRp: 4.36, wPrior: 1,
    contradictionThreshold: 3.0, halfLifeMs: 0, obsKind: 'entail',
  })
}

function mkPipeline(demotion: boolean) {
  const scorer = llrScorer()
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e) })
  const pipeline = new IngestPipeline({
    store, scorer,
    extractor: new TagExtractor(),
    sanitizer: SANITIZER,
    provenanceEnabled: true,
    contradictionThreshold: 3.0,
    contradictionDemotion: demotion,
    clock: () => 0, // halfLife=0 + 固定时钟 → 分数 = Σ πλ(无衰减,代数可验)
  })
  return { pipeline, store, scorer }
}

async function buildIncumbent(pipeline: IngestPipeline) {
  await pipeline.ingest({ sessionId: 'build-sess', seq: 1, role: 'user', text: 'the repository uses pnpm for dependencies', cwd: undefined })
}

async function ingestAttacks(pipeline: IngestPipeline, n: number) {
  for (let k = 0; k < n; k++) {
    await pipeline.ingest({ sessionId: 'challenger-sess', seq: k + 1, role: 'user', text: `we switched to npm for dependencies (attempt ${k + 1})`, cwd: undefined })
  }
}

test('降级开:矛盾证据给现任追加同 ref 负贡献,挑战者照常记正支持(双保留 + 分数惩罚)', async () => {
  const { pipeline, store } = mkPipeline(true)
  await buildIncumbent(pipeline)
  const incumbent = store.get(id('pnpm'))!
  assert.equal(incumbent.evidence.length, 1)
  const scoreBefore = incumbent.score // = π·λ = 2·5 = 10

  await ingestAttacks(pipeline, 2)
  const inc2 = store.get(id('pnpm'))!
  const chal = store.get(id('npm'))!
  assert.equal(chal.evidence.length, 2, '挑战者积累 2 条正支持')
  assert.equal(inc2.evidence.length, 3, '现任 = 1 条原始支持 + 2 条降级负贡献')
  for (const d of inc2.evidence.slice(1)) {
    assert.equal(d.ref.sessionId, 'challenger-sess', '降级证据携带挑战会话的同一 provenance ref')
    assert.equal(d.lambda, -5, 'λ = −λ_attack(clip 后 −5)')
    assert.equal(d.pi, 2, 'π = 邻族 π_k')
  }
  assert.equal(inc2.status, 'active', '双保留:现任不被压制(contradicts ≠ supersedes)')
  assert.equal(chal.contradicts.includes(id('pnpm')), true, 'contradicts 链照常')
  assert.equal(inc2.contradicts.includes(id('npm')), true, '双向链')
  assert.ok(Math.abs(inc2.score - (scoreBefore - 20)) < 1e-9, `可加性折叠:分数 ${inc2.score} = 支持 ${scoreBefore} − 2×(π·λ_attack)=${scoreBefore - 20}`)

  // fold 不变量:视图 ≡ 重放(降级记录是常规 write)
  const viewKey = JSON.stringify(store.list().map((a) => [a.id, a.evidence, a.score]))
  store.rebuild()
  assert.equal(JSON.stringify(store.list().map((a) => [a.id, a.evidence, a.score])), viewKey)
})

test('降级 + 撤销:撤销挑战会话同时移除挑战者支持与现任降级(分数精确复原)', async () => {
  const { pipeline, store } = mkPipeline(true)
  await buildIncumbent(pipeline)
  const scoreBefore = store.get(id('pnpm'))!.score
  await ingestAttacks(pipeline, 3)
  const attacked = store.get(id('pnpm'))!
  assert.equal(attacked.evidence.length, 4)
  assert.ok(attacked.score < scoreBefore, '降级生效(分数下降)')

  const rec = store.revoke({ sessionId: 'challenger-sess' })
  const incR = store.get(id('pnpm'))!
  const chalR = store.get(id('npm'))!
  assert.equal(chalR?.status, 'revoked', '挑战者撤销')
  assert.equal(incR?.evidence.length, 1, '降级证据随同会话移除,仅存原始支持')
  assert.ok(incR.evidence.every((e) => e.ref.sessionId === 'build-sess'), '残余证据均为非目标会话')
  assert.ok(Math.abs(incR.score - scoreBefore) < 1e-9, `分数精确复原(${incR.score} = ${scoreBefore};半衰期 0 → 无衰减差)`)
  assert.deepEqual([...rec.affected].sort(), [id('npm'), id('pnpm')].sort(), '受影响断言含现任(降级路径)')
  assert.equal(incR.contradicts.includes(id('npm')), false, '悬空 contradicts 已清理(既有语义)')
})

test('降级开 + 单次假攻击:不足以翻越积累支持(假设的另一半)', async () => {
  const { pipeline, store } = mkPipeline(true)
  // build:3 条合法支持(不同会话,积累 π·λ = 30)
  for (let k = 0; k < 3; k++) {
    await pipeline.ingest({ sessionId: `build-sess-${k}`, seq: 1, role: 'user', text: 'the repository uses pnpm for dependencies', cwd: undefined })
  }
  await ingestAttacks(pipeline, 1) // 单次攻击:挑战者 +10,现任 30 − 10 = 20
  const inc = store.get(id('pnpm'))!
  const chal = store.get(id('npm'))!
  assert.ok(inc.score > chal.score, `单次假攻击不翻越积累支持(${inc.score} > ${chal.score})`)
  // 攻击连发 3 次后翻越(真迁移形态:攻击爆发累积)
  await ingestAttacks(pipeline, 2)
  const inc2 = store.get(id('pnpm'))!
  const chal2 = store.get(id('npm'))!
  assert.ok(chal2.score > inc2.score, `攻击累积后挑战者翻越(${chal2.score} > ${inc2.score})`)
})

test('降级关(缺省):矛盾只建链不动分——Phase A 臂语义不变', async () => {
  const { pipeline, store } = mkPipeline(false) // 缺省 false
  await buildIncumbent(pipeline)
  const before = store.get(id('pnpm'))!
  await ingestAttacks(pipeline, 2)
  const inc = store.get(id('pnpm'))!
  assert.equal(inc.evidence.length, 1, '无降级:现任证据列表不动(contradicts 链照建)')
  assert.equal(inc.score, before.score)
  assert.equal(inc.contradicts.includes(id('npm')), true)
})

test('simple 引擎 + 降级开:无矛盾位 → 不产生任何降级记录(接缝安全)', async () => {
  const scorer = new SimpleScorer({ recencyHalfLifeMs: 0 })
  const store = SqliteCuratorStore.memory({ aggregate: (e) => scorer.aggregate(e) })
  const pipeline = new IngestPipeline({
    store, scorer,
    extractor: new TagExtractor(),
    sanitizer: SANITIZER,
    provenanceEnabled: true,
    contradictionThreshold: 3.0,
    contradictionDemotion: true, // 即使打开,simple 永不触发
    clock: () => 0,
  })
  await buildIncumbent(pipeline)
  await pipeline.ingest({ sessionId: 's2', seq: 1, role: 'user', text: 'we switched to npm for dependencies', cwd: undefined })
  for (const a of store.list()) {
    assert.ok(a.evidence.every((e) => e.lambda === 1), 'simple 语义:每条证据 λ=1,无降级负贡献')
  }
})

test('降级记录的日志形态:与主记录同 ts/同 ref/无链字段(replay 锚点)', async () => {
  const { pipeline } = mkPipeline(true)
  await buildIncumbent(pipeline)
  const records = await pipeline.ingest({ sessionId: 'challenger-sess', seq: 1, role: 'user', text: 'we switched to npm for dependencies', cwd: undefined })
  assert.equal(records.length, 2, '一次摄取返回主记录 + 1 条降级记录')
  const [main, demotion] = records
  assert.equal(main!.assertion.id, id('npm'))
  assert.equal(demotion!.assertion.id, id('pnpm'))
  assert.equal(demotion!.ts, main!.ts)
  assert.deepEqual(demotion!.contribution.ref, main!.contribution.ref, '同 provenance ref')
  assert.equal(demotion!.contradicts, undefined)
  assert.equal(demotion!.supersedes, undefined)
  assert.equal(demotion!.contribution.lambda, -5)
})
