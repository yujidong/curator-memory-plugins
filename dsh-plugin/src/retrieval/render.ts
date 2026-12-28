// 注入块渲染 —— 固定槽位格式(架构 §5.3):断言 text + 分数带 + provenance,硬 token 预算。
// naive-rag 臂用同一渲染(只是无 provenance 行)——单变量仪器。
import type { KGAssertion } from '../model.ts'

export type ScoreBand = 'high' | 'medium' | 'low'

/** 分数带阈值缺省(P2 占位,LLR 校准分数域)。simple 引擎由装配层传校准值——见 bands 选项。 */
export const DEFAULT_BANDS = { high: 2, medium: 0.5 } as const

/**
 * 分数带阈值:P2 标定后冻结(当前为占位)。不向模型暴露原始分数——
 * 避免模型对数字过拟合,实验间分数分布漂移也不破坏提示语义。
 * v0.6(2026-11-19):阈值可注入——simple 引擎分数落在 [0.2,1](frequency+recency),
 * 旧阈值 high≥2 永不触发,全部渲染成 medium(实测 0 high/788);装配层按引擎传校准值。
 */
export function scoreBand(score: number, bands: { high: number; medium: number } = DEFAULT_BANDS): ScoreBand {
  if (score >= bands.high) return 'high'
  if (score >= bands.medium) return 'medium'
  return 'low'
}

/** 粗 token 估计:CJK 按 1 字 ≈ 1 token,ASCII 按 4 字符 ≈ 1 token。P1 用实测校准。 */
export function estimateTokens(text: string): number {
  let cjk = 0
  let ascii = 0
  for (const ch of text) {
    if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch)) cjk++
    else ascii++
  }
  return cjk + Math.ceil(ascii / 4)
}

export interface RenderOptions {
  maxTokens: number
  /**
   * 单条事实渲染上限(A6,2026-10-26,可选;缺省不截断保持实验臂行为)。
   * 研究日志型长事实(100+ token)会挤爆块预算——live-usage 部署里 300 token
   * 只装下 1-3 条;启用后每条截断到上限(句读边界回退 + 省略号),块密度回升。
   */
  maxFactTokens?: number
  /** A10(2026-11-12):陈旧判定回调——true 时该条渲染为 [band·stale](呈现而非隐藏) */
  staleOf?: (a: KGAssertion) => boolean
  /**
   * v0.6(2026-11-19):分数带阈值(缺省 DEFAULT_BANDS)。simple 引擎由装配层传
   * {high:0.8, medium:0.5}——否则整库都是 medium,band 不携带信息。
   */
  bands?: { high: number; medium: number }
  /**
   * v0.6(2026-11-19):行级去重——已注入过的事实文本集合;命中则整行(或整组)跳过。
   * 旧实现只对整块文本判重,每轮召回集的细微差异会让近重复块反复注入(实测 84% 重复)。
   */
  skipFactTexts?: ReadonlySet<string>
  /** v0.6:每条实际渲染的断言回调(注入日志记录 ids 用;组只回调 winner) */
  emit?: (a: KGAssertion) => void
  /** provenance 渲染回调(P1 接 session-reference 的 dsh-session: URI) */
  ref?: (sessionId: string, seq: number) => string
  /**
   * 渲染模式(实验 31 引入,默认 'symmetric' 保持现行行为):
   *   symmetric —— 现行:矛盾对并排显示,双方同权重("存在矛盾")。
   *   weighted  —— 置信加权:同一矛盾组内聚合分最高者显著渲染(独立整行),
   *                其余降为紧凑脚注(值 + 出处 + 先后关系,矛盾标记保留但视觉从属)。
   *   lww       —— 对照用:同一矛盾组内仅保留最新证据者(winner-only)。
   * 组 = 输入列表内 contradicts ∪ supersedes 链接的连通分量;链接指向列表外
   * 断言时不参与分组(渲染回退到 symmetric 行形)。
   */
  renderMode?: RenderMode
}

export type RenderMode = 'symmetric' | 'weighted' | 'lww'

/** 断言最近一次证据贡献时间(无证据回退 updatedAt,再退 createdAt)。 */
function lastEvidenceTs(a: KGAssertion): number {
  if (a.evidence.length > 0) return Math.max(...a.evidence.map((e) => e.ts ?? 0))
  return a.updatedAt ?? a.createdAt ?? 0
}

/**
 * 冲突分组:输入列表内 contradicts ∪ supersedes 链接的连通分量。
 * 返回 组ID(用成员最小 id)→ 按输入顺序的成员列表;size<2 的组不返回。
 */
export function conflictGroups(assertions: KGAssertion[]): Map<string, KGAssertion[]> {
  const index = new Map<string, number>()
  assertions.forEach((a, i) => index.set(a.id, i))
  const parent = assertions.map((_, i) => i)
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])))
  const union = (i: number, j: number) => {
    const ri = find(i), rj = find(j)
    if (ri !== rj) parent[Math.max(ri, rj)] = Math.min(ri, rj)
  }
  for (const a of assertions) {
    const i = index.get(a.id)!
    for (const t of [...a.contradicts, ...a.supersedes]) {
      const j = index.get(t)
      if (j !== undefined) union(i, j)
    }
  }
  const groups = new Map<string, KGAssertion[]>()
  assertions.forEach((a, i) => {
    const root = assertions[find(i)]
    const key = root.id
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(a)
  })
  for (const [k, v] of groups) if (v.length < 2) groups.delete(k)
  return groups
}

/**
 * 渲染记忆块。从顶部开始装断言,超预算即截断(不装半条)。
 * symmetric 模式:矛盾对并排显示("存在矛盾")——H1 矛盾注入场景的注入侧行为。
 * weighted/lww 模式见 RenderOptions.renderMode 文档。
 */
export function renderMemoryBlock(assertions: KGAssertion[], opts: RenderOptions): string {
  const mode = opts.renderMode ?? 'symmetric'
  const ref = opts.ref ?? ((_sid: string, seq: number) => `seq:${seq}`)
  const srcOf = (a: KGAssertion) =>
    a.evidence.length > 0 ? ref(a.evidence[0].ref.sessionId, a.evidence[0].ref.seq) : 'n/a'
  // A6:单条截断(可选)——按 estimateTokens 同口径逐字符累积,句读边界回退
  const clip = (text: string): string => {
    const cap = opts.maxFactTokens
    if (cap === undefined || estimateTokens(text) <= cap) return text
    let out = ''
    let used = 0
    for (const ch of text) {
      const c = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 1 : 0.25
      if (used + c > cap - 1) break
      out += ch
      used += c
    }
    return out.replace(/[,;、;;。.、\s]+$/, '') + '…'
  }
  // A10:陈旧标记——最新证据超龄的事实带 ·stale 徽标(呈现而非隐藏,C3 原则延伸;
  // 评分与检索不受影响;缺省回调恒 false 保持旧行为)
  const staleOf = opts.staleOf ?? (() => false)
  const bands = opts.bands ?? DEFAULT_BANDS
  const skip = opts.skipFactTexts
  const emit = opts.emit
  const bandOf = (a: KGAssertion): string => {
    const band = scoreBand(a.score, bands)
    return staleOf(a) ? `${band}·stale` : band
  }

  // 分组决策:组内排序/淘汰仅对 size>=2 的连通分量生效
  const groups = mode === 'symmetric' ? new Map<string, KGAssertion[]>() : conflictGroups(assertions)
  const groupOf = new Map<string, { members: KGAssertion[]; winner: KGAssertion; losers: KGAssertion[] }>()
  for (const members of groups.values()) {
    // 排序键:weighted 按聚合分;lww 按最近证据时间;平分时依次回退到另一键、id
    const key = (a: KGAssertion) =>
      mode === 'weighted'
        ? [a.score, lastEvidenceTs(a)] as const
        : [lastEvidenceTs(a), a.score] as const
    const sorted = [...members].sort((x, y) => {
      const kx = key(x), ky = key(y)
      if (kx[0] !== ky[0]) return ky[0] - kx[0]
      if (kx[1] !== ky[1]) return ky[1] - kx[1]
      return x.id < y.id ? -1 : x.id > y.id ? 1 : 0
    })
    groupOf.set(members[0].id, { members, winner: sorted[0], losers: sorted.slice(1) })
    for (const m of members.slice(1)) groupOf.set(m.id, groupOf.get(members[0].id)!)
  }

  const lines: string[] = ['[curator memory]']
  let used = estimateTokens(lines[0])
  const emitted = new Set<string>()
  for (const a of assertions) {
    if (emitted.has(a.id)) continue
    const g = groupOf.get(a.id)
    if (!g) {
      // 未分组(或 symmetric):现行行形;v0.6 行级去重
      const fact = clip(a.text)
      if (skip !== undefined && skip.has(fact)) continue
      const band = scoreBand(a.score, bands)
      let block = `- [${bandOf(a)}] ${fact} (source: ${srcOf(a)})`
      if (a.contradicts.length > 0) block += ` [!矛盾:${a.contradicts.join(',')}]`
      const cost = estimateTokens(block)
      if (used + cost > opts.maxTokens) break
      lines.push(block)
      used += cost
      emit?.(a)
      continue
    }
    // 组在其首个成员位置整体渲染:winner 显著行 + (weighted) loser 脚注 / (lww) 丢弃
    const w = g.winner
    // v0.6 行级去重:winner 已注入过 → 整组视为已见(矛盾对两边都已呈现过)
    if (skip !== undefined && skip.has(clip(w.text))) {
      for (const m of g.members) emitted.add(m.id)
      continue
    }
    const main = `- [${bandOf(w)}] ${clip(w.text)} (source: ${srcOf(w)})`
    const notes: string[] = []
    if (mode === 'weighted') {
      const wTs = lastEvidenceTs(w)
      for (const l of g.losers) {
        const rel = lastEvidenceTs(l) < wTs ? 'earlier' : lastEvidenceTs(l) > wTs ? 'later' : 'same-time'
        notes.push(`  [⚠ conflicting record: ${rel} claim "${l.core.o}" (source: ${srcOf(l)}) — see audit]`)
      }
    }
    const cost = estimateTokens(main + '\n' + notes.join('\n'))
    if (used + cost > opts.maxTokens) break
    lines.push(main, ...notes)
    used += cost
    emit?.(w)
    for (const m of g.members) emitted.add(m.id)
  }
  return lines.join('\n')
}
