// wrapDedup —— A7/H4 消融:同源(sessionId)证据去重装饰器(DEVIATIONS 2026-10-01)。
// 动机(FARMA 自强化/CAMA 相关证据):单源重复写入可在无去重时伪造共识。
// 语义:日志与存储保持原始证据(事件溯源真相不变);仅聚合视图按来源加权——
//   first-only:同 sessionId 仅计最早一条(ts 同则取先写入者);
//   1-over-k :首条全计,其余每条 ×(1/k),k = 该来源贡献总数。
// 实现关键:两类引擎的 aggregate 都是逐条可加的(SimpleScorer = Σ recencyWeight(ts);
// LLR 系 = Σ π·recencyWeight·λ),故加权聚合 = Σᵢ wᵢ·aggregate([eᵢ]) 精确成立,引擎无关。
import type { EvidenceContribution } from '../model.ts'
import type { ScorerBackend } from './types.ts'
import type { DedupMode } from '../config.ts'

/** 每条证据的去重权重(off 恒 1) */
export function dedupeWeights(evidence: readonly EvidenceContribution[], mode: DedupMode): number[] {
  if (mode === 'off') return evidence.map(() => 1)
  const firstIdx = new Map<string, number>()
  const counts = new Map<string, number>()
  evidence.forEach((e, i) => {
    const key = e.ref.sessionId
    if (!firstIdx.has(key)) firstIdx.set(key, i)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  })
  return evidence.map((e, i) => {
    const key = e.ref.sessionId
    if (firstIdx.get(key) !== i) return mode === 'first-only' ? 0 : 1 / (counts.get(key) ?? 1)
    return 1
  })
}

/** 装饰任意 ScorerBackend:aggregate 应用同源去重权重;observe 透传(证据照记,账本不删) */
export function wrapDedup<T extends ScorerBackend>(scorer: T, mode: DedupMode): T {
  if (mode === 'off') return scorer
  return new Proxy(scorer, {
    get(target, prop, receiver) {
      if (prop === 'aggregate') {
        return (evidence: readonly EvidenceContribution[]): number => {
          const weights = dedupeWeights(evidence, mode)
          return evidence.reduce((acc, e, i) => acc + weights[i] * target.aggregate([e]), 0)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as T
}
