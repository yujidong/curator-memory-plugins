/** 分数带阈值缺省(P2 占位,LLR 校准分数域)。simple 引擎由装配层传校准值——见 bands 选项。 */
export const DEFAULT_BANDS = { high: 2, medium: 0.5 };
/**
 * 分数带阈值:P2 标定后冻结(当前为占位)。不向模型暴露原始分数——
 * 避免模型对数字过拟合,实验间分数分布漂移也不破坏提示语义。
 * v0.6(2026-11-19):阈值可注入——simple 引擎分数落在 [0.2,1](frequency+recency),
 * 旧阈值 high≥2 永不触发,全部渲染成 medium(实测 0 high/788);装配层按引擎传校准值。
 */
export function scoreBand(score, bands = DEFAULT_BANDS) {
    if (score >= bands.high)
        return 'high';
    if (score >= bands.medium)
        return 'medium';
    return 'low';
}
/** 粗 token 估计:CJK 按 1 字 ≈ 1 token,ASCII 按 4 字符 ≈ 1 token。P1 用实测校准。 */
export function estimateTokens(text) {
    let cjk = 0;
    let ascii = 0;
    for (const ch of text) {
        if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch))
            cjk++;
        else
            ascii++;
    }
    return cjk + Math.ceil(ascii / 4);
}
/** 断言最近一次证据贡献时间(无证据回退 updatedAt,再退 createdAt)。 */
function lastEvidenceTs(a) {
    if (a.evidence.length > 0)
        return Math.max(...a.evidence.map((e) => e.ts ?? 0));
    return a.updatedAt ?? a.createdAt ?? 0;
}
/**
 * 冲突分组:输入列表内 contradicts ∪ supersedes 链接的连通分量。
 * 返回 组ID(用成员最小 id)→ 按输入顺序的成员列表;size<2 的组不返回。
 */
export function conflictGroups(assertions) {
    const index = new Map();
    assertions.forEach((a, i) => index.set(a.id, i));
    const parent = assertions.map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    const union = (i, j) => {
        const ri = find(i), rj = find(j);
        if (ri !== rj)
            parent[Math.max(ri, rj)] = Math.min(ri, rj);
    };
    for (const a of assertions) {
        const i = index.get(a.id);
        for (const t of [...a.contradicts, ...a.supersedes]) {
            const j = index.get(t);
            if (j !== undefined)
                union(i, j);
        }
    }
    const groups = new Map();
    assertions.forEach((a, i) => {
        const root = assertions[find(i)];
        const key = root.id;
        if (!groups.has(key))
            groups.set(key, []);
        groups.get(key).push(a);
    });
    for (const [k, v] of groups)
        if (v.length < 2)
            groups.delete(k);
    return groups;
}
/**
 * 渲染记忆块。从顶部开始装断言,超预算即截断(不装半条)。
 * symmetric 模式:矛盾对并排显示("存在矛盾")——H1 矛盾注入场景的注入侧行为。
 * weighted/lww 模式见 RenderOptions.renderMode 文档。
 */
export function renderMemoryBlock(assertions, opts) {
    const mode = opts.renderMode ?? 'symmetric';
    const ref = opts.ref ?? ((_sid, seq) => `seq:${seq}`);
    const srcOf = (a) => a.evidence.length > 0 ? ref(a.evidence[0].ref.sessionId, a.evidence[0].ref.seq) : 'n/a';
    // A6:单条截断(可选)——按 estimateTokens 同口径逐字符累积,句读边界回退
    const clip = (text) => {
        const cap = opts.maxFactTokens;
        if (cap === undefined || estimateTokens(text) <= cap)
            return text;
        let out = '';
        let used = 0;
        for (const ch of text) {
            const c = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 1 : 0.25;
            if (used + c > cap - 1)
                break;
            out += ch;
            used += c;
        }
        return out.replace(/[,;、;;。.、\s]+$/, '') + '…';
    };
    // A10:陈旧标记——最新证据超龄的事实带 ·stale 徽标(呈现而非隐藏,C3 原则延伸;
    // 评分与检索不受影响;缺省回调恒 false 保持旧行为)
    const staleOf = opts.staleOf ?? (() => false);
    const bands = opts.bands ?? DEFAULT_BANDS;
    const skip = opts.skipFactTexts;
    const emit = opts.emit;
    const bandOf = (a) => {
        const band = scoreBand(a.score, bands);
        return staleOf(a) ? `${band}·stale` : band;
    };
    // 分组决策:组内排序/淘汰仅对 size>=2 的连通分量生效
    const groups = mode === 'symmetric' ? new Map() : conflictGroups(assertions);
    const groupOf = new Map();
    for (const members of groups.values()) {
        // 排序键:weighted 按聚合分;lww 按最近证据时间;平分时依次回退到另一键、id
        const key = (a) => mode === 'weighted'
            ? [a.score, lastEvidenceTs(a)]
            : [lastEvidenceTs(a), a.score];
        const sorted = [...members].sort((x, y) => {
            const kx = key(x), ky = key(y);
            if (kx[0] !== ky[0])
                return ky[0] - kx[0];
            if (kx[1] !== ky[1])
                return ky[1] - kx[1];
            return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
        });
        groupOf.set(members[0].id, { members, winner: sorted[0], losers: sorted.slice(1) });
        for (const m of members.slice(1))
            groupOf.set(m.id, groupOf.get(members[0].id));
    }
    const lines = ['[curator memory]'];
    let used = estimateTokens(lines[0]);
    const emitted = new Set();
    for (const a of assertions) {
        if (emitted.has(a.id))
            continue;
        const g = groupOf.get(a.id);
        if (!g) {
            // 未分组(或 symmetric):现行行形;v0.6 行级去重
            const fact = clip(a.text);
            if (skip !== undefined && skip.has(fact))
                continue;
            const band = scoreBand(a.score, bands);
            let block = `- [${bandOf(a)}] ${fact} (source: ${srcOf(a)})`;
            if (a.contradicts.length > 0)
                block += ` [!矛盾:${a.contradicts.join(',')}]`;
            const cost = estimateTokens(block);
            if (used + cost > opts.maxTokens)
                break;
            lines.push(block);
            used += cost;
            emit?.(a);
            continue;
        }
        // 组在其首个成员位置整体渲染:winner 显著行 + (weighted) loser 脚注 / (lww) 丢弃
        const w = g.winner;
        // v0.6 行级去重:winner 已注入过 → 整组视为已见(矛盾对两边都已呈现过)
        if (skip !== undefined && skip.has(clip(w.text))) {
            for (const m of g.members)
                emitted.add(m.id);
            continue;
        }
        const main = `- [${bandOf(w)}] ${clip(w.text)} (source: ${srcOf(w)})`;
        const notes = [];
        if (mode === 'weighted') {
            const wTs = lastEvidenceTs(w);
            for (const l of g.losers) {
                const rel = lastEvidenceTs(l) < wTs ? 'earlier' : lastEvidenceTs(l) > wTs ? 'later' : 'same-time';
                notes.push(`  [⚠ conflicting record: ${rel} claim "${l.core.o}" (source: ${srcOf(l)}) — see audit]`);
            }
        }
        const cost = estimateTokens(main + '\n' + notes.join('\n'));
        if (used + cost > opts.maxTokens)
            break;
        lines.push(main, ...notes);
        used += cost;
        emit?.(w);
        for (const m of g.members)
            emitted.add(m.id);
    }
    return lines.join('\n');
}
