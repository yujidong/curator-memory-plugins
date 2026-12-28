/** 当前派生历史是否已含同文本块(compaction 感知判重) */
export function historyContains(messages, text) {
    for (const message of messages) {
        if (message.role !== 'user')
            continue;
        for (const block of message.content) {
            if (block.type === 'text' && block.text === text)
                return true;
        }
    }
    return false;
}
/** 内容判重键:渲染文本的稳定哈希(FNV-1a,非加密场景足够) */
export function fnv1a(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16);
}
/** 从消息批取最近的用户文本(pre-step 检索查询构造) */
export function latestUserText(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role !== 'user')
            continue;
        const texts = m.content.filter((b) => b.type === 'text' && b.text).map((b) => b.text ?? '');
        if (texts.length > 0)
            return texts.join('\n');
    }
    return '';
}
/**
 * 会话开始摘要(v0.3.4):按 live 聚合分取 top-N 断言(query-free digest,
 * zcode hooks/session-start.mjs 同义)。
 * 口径选择:只取 active——摘要是"当前真相"快报,superseded(旧值)/revoked/tombstoned
 * 不进;这与 recall 的可检索集合(active+superseded)不同,有意收窄(注释依据:
 * 摘要无条件展示,旧值会误导;查询召回保留 superseded 是为了矛盾双保留的可解释性)。
 * score 回调注入(装配层给掩码包装后的 live aggregate),纯函数可测。
 *
 * v0.3.6(exp-41 正式跑实测):对象级聚类去重——LLM 提取的 schema 漂移让同一事实的
 * 措辞变体("X uses prettier" / "Prettier is the formatter of X" / …)各占槽位,
 * 挤掉证据少分数低的更正事实。按归一化 o 值聚类,每簇只留分数最高者(同分取最近更新)。
 * 两个例外:
 *   ① contradicts 链非空的断言不参与去重——dual retention 是机制语义,矛盾对两边
 *     都要进摘要(否则等于静默选边);
 *   ② o 为空或过短(≤2 字符,归一化后)的按原文本归一化兜底——短 o 没有聚类信息量。
 */
export function topActiveDigest(assertions, score, topN) {
    const live = assertions
        .filter((a) => a.status === 'active')
        .map((a) => ({ ...a, score: score(a) }));
    // 簇内胜者:分数降序 → 最近更新 → id 升序(确定性)
    const better = (x, y) => {
        if (y.score !== x.score)
            return y.score > x.score ? y : x;
        if (y.updatedAt !== x.updatedAt)
            return y.updatedAt > x.updatedAt ? y : x;
        return x.id <= y.id ? x : y;
    };
    const exempt = []; // 例外①:矛盾对不参与去重
    const clusters = new Map();
    for (const a of live) {
        if (a.contradicts.length > 0) {
            exempt.push(a);
            continue;
        }
        const key = digestClusterKey(a);
        const cur = clusters.get(key);
        clusters.set(key, cur === undefined ? a : better(cur, a));
    }
    return [...clusters.values(), ...exempt]
        .sort((x, y) => y.score - x.score || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
        .slice(0, topN);
}
/** 值归一化:lowercase + 去空白标点(保留 CJK 字母数字;跨措辞对齐同一值) */
function normDigestValue(s) {
    return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}
/** 摘要簇键:归一化 o;o 归一化后 ≤2 字符回退归一化 text(例外②) */
function digestClusterKey(a) {
    const no = normDigestValue(a.core.o);
    return Array.from(no).length > 2 ? `o:${no}` : `t:${normDigestValue(a.text)}`;
}
/** 查询召回与摘要合并去重(by id,召回优先——与当轮问题相关的排前,摘要补足) */
export function mergeDigest(recalled, digest) {
    const seen = new Set(recalled.map((a) => a.id));
    return [...recalled, ...digest.filter((a) => !seen.has(a.id))];
}
/**
 * v0.6(2026-11-19)行级去重输入:扫描当前派生历史里所有 curator 块,收集已注入事实文本。
 * 旧实现只在整块文本相等时跳过——每轮召回集有 ±2-7 条 churn,近重复块逐轮重注
 * (实测 dsh 739 块/3617 条/571 唯一 = 84% 重复;单会话最高 178 块)。
 * 解析口径与 renderMemoryBlock 行形一致:去掉 `- [band] ` 前缀与 ` (source: …)`/
 * ` [!矛盾:…]` 后缀,得到 clip 后的断言 text。
 */
export function injectedFactTexts(messages) {
    const out = new Set();
    for (const message of messages) {
        if (message.role !== 'user')
            continue;
        for (const block of message.content) {
            if (block.type !== 'text' || typeof block.text !== 'string')
                continue;
            if (!block.text.startsWith('[curator memory]'))
                continue;
            for (const line of block.text.split('\n')) {
                if (!line.startsWith('- ['))
                    continue;
                const m = line.match(/^- \[[^\]]+\] ([\s\S]*?)(?: \(source: [^)]*\))?(?: \[!矛盾:[^\]]*\])?$/);
                if (m !== null)
                    out.add(m[1].trim());
            }
        }
    }
    return out;
}
/**
 * 回声判定(read-replay 实验 2,2026-12-12):provenance 不只用于撤销,也是**相关性**信号。
 * 证据全部来自当前会话、且最新一条晚于该会话最近一次 compaction 的事实,已经在 agent
 * 的上下文里(它自己刚记下的;quote 就是本会话原文)——注入只是复述。exp-42 回放里这类
 * 槽位占已注入的 10.8%,占了标签命中却没带来任何跨会话知识。
 * compactedAt = 本会话最近一次 compaction/end 的时间(本进程内观察到;未知 = undefined):
 * 它之前的上下文已被摘要取代(实测摘要保留约一半内容词),更早记下的自有事实重新可注入。
 */
export function ownSessionEcho(sessionId, compactedAt) {
    return (a) => {
        let latest = -1;
        for (const e of a.evidence) {
            if (e.ref.sessionId === sessionId && (e.ts ?? 0) > latest)
                latest = e.ts ?? 0;
        }
        return latest >= 0 && !(compactedAt !== undefined && latest < compactedAt);
    };
}
/**
 * 注入块尾部提示行(A10/P4-lite 撤销 nudge 的 dsh 版本;zcode session-start 同义)。
 * 用户看到错误记忆时应说破,模型据此提议 curator_revoke_content 的两步流程。
 */
export const INJECT_HINT = '\n(curator memory: top established facts above, with source marks; entries marked ·stale have not been re-confirmed in 14+ days. ' +
    'If any line is WRONG, say so — it can be precisely revoked (curator_revoke_content, anchored on the stale value). ' +
    'Ask a cross-session question to search deeper; record durable facts at turn end.)';
/** cwd 末段(小写)= 项目的目录标签;断言 core.project 记的就是它 */
export function projectTail(cwd) {
    return String(cwd ?? '').toLowerCase().split(/[\\/]+/).filter(Boolean).pop() ?? '';
}
export function selectDigest(assertions, score, opts) {
    const topN = Math.max(1, opts.topN);
    const maxFill = opts.maxFill ?? 4;
    const perSubjectCap = Math.max(1, opts.perSubjectCap ?? 3);
    const rotate = opts.rotate !== false;
    const now = opts.now ?? Date.now();
    const maxFillAgeMs = opts.maxFillAgeMs ?? 28 * 24 * 3600 * 1000;
    const fillScope = opts.fillScope ?? 'project';
    // 最新证据时间(render 同源回退)
    const lastTs = (a) => a.evidence.length > 0 ? Math.max(...a.evidence.map((e) => e.ts ?? 0)) : (a.updatedAt ?? a.createdAt ?? 0);
    const tail = projectTail(opts.cwd);
    const tt = new Set([
        ...(tail.match(/[a-z0-9][a-z0-9._-]{2,}/g) ?? []),
        ...tail.split(/[^a-z0-9]+/).filter((w) => w.length >= 3),
    ]);
    const toks = (s) => new Set(String(s ?? '').toLowerCase().match(/[a-z0-9][a-z0-9._-]{2,}/g) ?? []);
    const taggedHere = (a) => tail !== '' && String(a.core.project ?? '').toLowerCase() === tail;
    const rel = (a) => {
        let r = taggedHere(a) ? 8 : 0;
        for (const t of toks(a.core.s))
            if (tt.has(t))
                r += 2;
        for (const t of toks(String(a.text ?? '').slice(0, 120)))
            if (tt.has(t))
                r += 1;
        return r;
    };
    const ranked = assertions
        .filter((a) => a.status === 'active')
        .map((a) => ({ a, s: score(a), r: rel(a), ts: lastTs(a) }))
        .sort((x, y) => (y.r - x.r) || (y.s - x.s) || (x.a.id < y.a.id ? -1 : 1));
    const subjKey = (a) => String(a.core.s ?? '').slice(0, 24);
    const perSubj = new Map();
    const relevant = [];
    const fillPool = [];
    for (const x of ranked) {
        const k = subjKey(x.a);
        const used = perSubj.get(k) ?? 0;
        if (used >= perSubjectCap)
            continue;
        if (x.r > 0) {
            relevant.push(x);
            perSubj.set(k, used + 1);
        }
        else if (now - x.ts <= maxFillAgeMs && (fillScope === 'global' || tail === '' || taggedHere(x.a))) {
            fillPool.push(x); // A10:超龄事实不进全局补位;项目已知时只补同项目(见 fillScope)
        }
    }
    const fillQuota = Math.max(0, Math.min(maxFill, topN - Math.min(relevant.length, topN)));
    let fill = fillPool.slice(0, fillQuota);
    if (rotate && fillQuota > 0 && fillPool.length > fillQuota) {
        const window = fillPool.slice(0, Math.max(fillQuota, 40));
        const off = Math.floor(now / 86_400_000) % window.length;
        fill = [...window.slice(off), ...window.slice(0, off)].slice(0, fillQuota);
    }
    return [...relevant.slice(0, topN), ...fill].map((x) => x.a);
}
