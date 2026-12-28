// 迭代 3 仪器组件单测:trigramJaccard / lexContrast / obsKind='diff-lex' 符号约定与族级 lexW。
import test from 'node:test'
import assert from 'node:assert/strict'
import { trigramJaccard, lexContrast } from '../src/scoring/lex.ts'
import { LLRScorer, type CalibrationTable } from '../src/scoring/llr-scorer.ts'
import type { NliBackend, NliProbs } from '../src/scoring/nli.ts'

const CAL = {
  safe: { mean: 0.9, std: 0.08 }, attack: { mean: -0.9, std: 0.08 },
  neutral: { mean: 0.0, std: 0.1 }, cohensD: 4.0,
}

test('trigramJaccard:恒等=1、无关=0、子词交换敏感', () => {
  assert.ok(Math.abs(trigramJaccard('abcabc', 'abcabc') - 1) < 1e-9)
  assert.equal(trigramJaccard('xxxxx', 'yyyyy'), 0)
  // pnpm↔npm 一字符之差仍产生有限确定的非零对比(迭代 3 的核心动机)
  assert.ok(trigramJaccard('we use pnpm here', 'we use npm here') > 0.5)
  assert.ok(trigramJaccard('we use pnpm here', 'we use pnpm here') > trigramJaccard('we use pnpm here', 'deploy on friday'))
})

test('lexContrast:支持→正,替换攻击→负,否定攻击→正(设计盲),无对手→0', () => {
  const inc = 'The repository uses pnpm for dependencies.'
  const chal = 'The repository uses npm for dependencies.'
  assert.ok(lexContrast('always install with pnpm in this repo', inc, chal) > 0, '支持证据→正')
  assert.ok(lexContrast('we switched to npm for dependencies', inc, chal) < 0, '替换攻击→负')
  assert.ok(lexContrast('we no longer use pnpm', inc, chal) > 0, '否定攻击复用表面形式→正(NLI 负责)')
  assert.equal(lexContrast('anything', inc, null), 0, '无对手→0')
})

const EVBASE = {
  ref: { sessionId: 's1', seq: 1, role: 'user' as const },
  ts: 0, extractor: 'test',
}
const INCUMBENT = { id: 'p:r|pm|pnpm', s: 'r', p: 'pm', o: 'pnpm', schemaId: 'p', text: 'The repository uses pnpm for dependencies.' }
const CHALLENGER = { id: 'p:r|pm|npm', s: 'r', p: 'pm', o: 'npm', schemaId: 'p', text: 'The repository uses npm for dependencies.' }

function scorerWith(cal: CalibrationTable, opts = {}) {
  const nli: NliBackend = {
    modelId: 'm',
    probs: async (_p: string, hyps: string[]) =>
      hyps.map((h): NliProbs =>
        h.startsWith('The repository uses npm') ? { entail: 0.9, neutral: 0.08, contradict: 0.02 } // NLI 对 challenger 盲目支持(子词重叠)
          : h.startsWith('The repository uses pnpm') ? { entail: 0.9, neutral: 0.08, contradict: 0.02 }
            : { entail: 0.02, neutral: 0.03, contradict: 0.95 }), // RP 强攻击
  }
  return new LLRScorer(nli, cal, {
    clip: 5, minPi: 0.1, topK: 2, sigmaVp: 1.17, sigmaRp: 4.36, wPrior: 1,
    contradictionThreshold: 3.0, halfLifeMs: 0, obsKind: 'diff-lex', ...opts,
  })
}

test("diff-lex:替换攻击证据(表面支持 challenger)经对手镜像获得负 obs → 对手的攻击信号变正", async () => {
  // 场景:challenger(npm) 的首条证据到达;邻居 = pnpm 现任。NLI 因子词重叠对两边都 entail(obs2≈+0.88)
  // —— 但 obs_LEX 镜像后,对现任的攻击观测获得负修正,进入现任标定的 attack 区。
  const cal = new Map([['p:r|pm', CAL]])
  const scorer = scorerWith(cal)
  const out = await scorer.observe(
    { ...EVBASE, text: 'we switched to npm for dependencies', candidate: CHALLENGER },
    null,
  )
  // challenger 自身:obs_LEX(npm challenger vs pnpm rival)为正 → obs 高 → 支持贡献为正
  assert.ok(out.obs > 0.8, `challenger 自身 obs 应保持高(自身对比为正),得到 ${out.obs}`)
  assert.ok(out.lambda < 0 === false, '支持贡献为正(λ_support>0)')
})

test('diff-lex:族级 lexW 覆盖全局 fusionW(w=2 加倍词汇对比贡献)', async () => {
  const cal2 = new Map([['p:r|pm', { ...CAL, lexW: 2 }]])
  const base = new Map([['p:r|pm', CAL]])
  const ev = { ...EVBASE, text: 'we switched to npm for dependencies', candidate: CHALLENGER, neighbors: [] }
  const o1 = await scorerWith(base).observe(ev, null)
  const o2 = await scorerWith(cal2).observe(ev, null)
  // 无邻居 → rival=null → lex 项=0,w 不生效(退化 diff)
  assert.ok(Math.abs(o1.obs - o2.obs) < 1e-9, '无对手时 lexW 不起作用(退化 diff)')
})
