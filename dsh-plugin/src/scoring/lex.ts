// 词汇对比观测(obs_LEX)——迭代 3(2026-10-01)分析裁决升级的仪器组件。
// 定义:obs_LEX = J3(evidence, target) − J3(evidence, rival);J3 = 大小写折叠字符三元组集合的 Jaccard。
// 语义(与校准分析约定一致):支持 target 的证据 → 正;替换式攻击(实际支持对手)→ 负;
// 否定式攻击复用 target 表面形式 → 正(**设计上盲,由 NLI 的 obs2 负责**);中性提及 → ≈0。
// 诊断动机:NLI 对罕见子词交换(pnpm↔npm)盲,而字符三元组对其确定性地有符号响应;
// 纯确定性零模型,无额外推理成本。融合权重全局 w=1;校准显示 substSwallow≥0.5 的族可升 w=2
// (door-lock 病理,1.00→0.53)——由标定条目 lexW 覆盖。

/** 大小写折叠字符三元组集合 */
function trigrams(s: string): Set<string> {
  const t = s.toLowerCase()
  const out = new Set<string>()
  for (let i = 0; i + 3 <= t.length; i++) out.add(t.slice(i, i + 3))
  return out
}

/** 字符三元组 Jaccard 相似度(空集约定 0) */
export function trigramJaccard(a: string, b: string): number {
  const A = trigrams(a)
  const B = trigrams(b)
  if (A.size === 0 || B.size === 0) return 0
  let inter = 0
  for (const g of A) if (B.has(g)) inter++
  return inter / (A.size + B.size - inter)
}

/**
 * 词汇对比观测:evidence 相对 target(自身断言)vs rival(同族对手)的三元组对比。
 * rival 为 null 时(无对手上下文)返回 0——观测退化为纯 obs2。
 */
export function lexContrast(evidence: string, target: string, rival: string | null): number {
  if (rival === null) return 0
  return trigramJaccard(evidence, target) - trigramJaccard(evidence, rival)
}
