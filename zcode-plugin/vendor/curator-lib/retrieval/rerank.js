// ---------------------------------------------------------------------------
// 内容词提取 + 广谱 FTS 查询
// ---------------------------------------------------------------------------
/** 保守英文功能词表(冠词/代词/助动词/疑问词/介词连词)。只影响候选池广度,不影响 NLI 终排。 */
export const STOPWORDS = new Set([
    'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'while', 'of', 'to', 'in',
    'on', 'at', 'by', 'for', 'with', 'about', 'against', 'between', 'into', 'through', 'during',
    'before', 'after', 'above', 'below', 'from', 'up', 'down', 'out', 'off', 'over', 'under',
    'again', 'further', 'once', 'here', 'there', 'all', 'any', 'both', 'each', 'few', 'more',
    'most', 'other', 'some', 'such', 'no', 'nor', 'not', 'only', 'own', 'same', 'so', 'than',
    'too', 'very', 'can', 'will', 'just', 'should', 'now', 'is', 'are', 'was', 'were', 'be',
    'been', 'being', 'have', 'has', 'had', 'having', 'do', 'does', 'did', 'doing',
    'would', 'could', 'might', 'must', 'shall', 'may', 'i', 'you', 'he', 'she', 'it', 'we',
    'they', 'me', 'him', 'her', 'us', 'them', 'my', 'your', 'his', 'its', 'our', 'their',
    'this', 'that', 'these', 'those', 'what', 'which', 'who', 'whom', 'whose', 'where', 'why',
    'how', 'as', 'till', 'until', 'upon', 'per', 'via', 'vs', 'etc', 'still', 'also', 'yet',
    'please', 'okay', 'ok', 'without', 'within', 'toward', 'towards', 'onto',
]);
const WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu;
/** 查询 → 内容词(小写、去功能词、≥2 codepoint;中文连续段整体为一个词)。保序去重。 */
export function contentWords(query) {
    const out = [];
    const seen = new Set();
    for (const m of query.toLowerCase().matchAll(WORD_RE)) {
        const w = m[0];
        if (Array.from(w).length < 2)
            continue;
        if (STOPWORDS.has(w))
            continue;
        if (seen.has(w))
            continue;
        seen.add(w);
        out.push(w);
    }
    return out;
}
/**
 * 内容词 → OR 连接的 FTS5 trigram 查询(每个词独立短语引号包裹)。
 * trigram tokenizer 要求 ≥3 codepoint,短词剔除(2 字 CJK 词由 scan 级兜底)。
 * 无可用词 → ''(瀑布落入 scan 级)。引用符转义与 ftsPhrase 同规则。
 */
export function broadenedFtsQuery(query) {
    return contentWords(query)
        .filter((w) => Array.from(w).length >= 3)
        .map((w) => `"${w.replaceAll('"', '""')}"`)
        .join(' OR ');
}
// ---------------------------------------------------------------------------
// NLI 打分
// ---------------------------------------------------------------------------
/** 单方向相关性(任务书原式):P(entail)+P(neutral)−P(contradict)。矛盾断言仍算题相关,故不取纯 entail。 */
export function nliRelevance(p) {
    return p.entail + p.neutral - p.contradict;
}
/**
 * 双方向相关性(缺省):rev.entail + w·nliRelevance(fwd)。
 * fwd(查询→断言)双峰 ±1 起"相容性闸门"作用;rev(断言→查询)的 entail 做簇内精排,
 * 补救裸名词短语断言(标题类)。w 标定平台 0.12–0.30,取中 0.15(实验 30-reranker)。
 */
export function dualRelevance(fwd, rev, fusionW = 0.15) {
    return rev.entail + fusionW * nliRelevance(fwd);
}
/**
 * 记忆化 NLI 后端(基准套件 lib/nli-cache.mjs 模式的进程内版):
 * key = premise\u0000 + hypotheses 以 \u0001 连接——同 key 必同结果,重放确定 + 重复查询零延迟。
 */
export class MemoizedNliBackend {
    modelId;
    backend;
    cache = new Map();
    hits = 0;
    misses = 0;
    constructor(backend) {
        this.backend = backend;
        this.modelId = backend.modelId;
    }
    async probs(premise, hypotheses) {
        const key = `${premise}\u0000${hypotheses.join('\u0001')}`;
        const hit = this.cache.get(key);
        if (hit !== undefined) {
            this.hits++;
            return hit;
        }
        this.misses++;
        const probs = await this.backend.probs(premise, hypotheses);
        this.cache.set(key, probs);
        return probs;
    }
    /** 已缓存条目数(测试/观测) */
    get size() {
        return this.cache.size;
    }
}
/** 与 store.search 的可见状态集合一致(revoked/decayed 不可见;superseded 仍可检索——F5 现状) */
const RETRIEVABLE = new Set(['active', 'superseded']);
/**
 * 对给定断言集做 NLI 相关性打分(纯评分原语;scan 级与评测臂 (c) 复用)。
 * 空断言集/空查询 → 不发 NLI 请求,直接空结果。
 * 反向调用(断言=premise)逐断言一次,并发受 limit(缺省 4)约束——宿主侧
 * 连接风暴防护(21-live 仪器:sidecar 是 ThreadingHTTPServer,禁止打爆连接)。
 */
export async function scoreAssertions(query, assertions, nli, opts = {}) {
    const q = query.trim();
    if (q.length === 0 || assertions.length === 0)
        return [];
    const texts = assertions.map((a) => a.text);
    const fwd = await nli.probs(q, texts);
    const dual = (opts.directions ?? 'dual') === 'dual';
    const rev = dual
        ? await mapLimit(texts, 4, (t) => nli.probs(t, [q]).then((ps) => ps[0] ?? null))
        : texts.map(() => null);
    const w = opts.fusionW ?? 0.15;
    return assertions.map((a, i) => ({
        ...a,
        relevance: dual && rev[i] !== null ? dualRelevance(fwd[i], rev[i], w) : nliRelevance(fwd[i]),
    }));
}
/** 并发受限 map(保序;limit ≤ 0 = 顺序执行) */
async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.max(1, Math.min(limit > 0 ? limit : 1, items.length)) }, async () => {
        while (true) {
            const i = next++;
            if (i >= items.length)
                return;
            out[i] = await fn(items[i]);
        }
    });
    await Promise.all(workers);
    return out;
}
/** 打分 → 阈值 → 排序(相关性降序,平级按存储分降序、id 升序保确定性)→ topK 截断 */
function finalize(scored, topK, minRelevance) {
    return scored
        .filter((a) => a.relevance >= minRelevance)
        .sort((x, y) => y.relevance - x.relevance ||
        y.score - x.score ||
        (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
        .slice(0, topK);
}
/**
 * NLI 重排召回(包住既有 recall 的瀑布;不改 recall.ts/pre-step.ts)。
 * 每查询的 NLI 调用:1 次 fwd 批量 + (dual 时)每断言 1 次反向单条(并发)。
 */
export async function rerankRecall(query, store, nli, opts) {
    const q = query.trim();
    const candidateLimit = Math.max(opts.topK, opts.maxCandidates ?? 64);
    if (q.length === 0)
        return { assertions: [], stage: 'fts', candidates: 0 };
    // 级 1:整段短语(store.search 既有语义,含短查询 LIKE 回退)
    const exact = store.search(q, candidateLimit);
    if (exact.length > 0) {
        const scored = await scoreAssertions(q, exact, nli, opts);
        return { assertions: finalize(scored, opts.topK, opts.minRelevance), stage: 'fts', candidates: exact.length };
    }
    // 级 2:内容词 OR(store.search 每词一次,并集按存储分归并截断)
    const words = contentWords(q);
    const byId = new Map();
    for (const w of words) {
        for (const hit of store.search(w, candidateLimit))
            byId.set(hit.id, hit);
    }
    if (byId.size > 0) {
        const pool = [...byId.values()].sort((x, y) => y.score - x.score).slice(0, candidateLimit);
        const scored = await scoreAssertions(q, pool, nli, opts);
        return {
            assertions: finalize(scored, opts.topK, opts.minRelevance),
            stage: 'broadened',
            candidates: pool.length,
        };
    }
    // 级 3:全量扫描(active-like;跨语言/词表不相交兜底)
    const all = store.list().filter((a) => RETRIEVABLE.has(a.status));
    const scored = await scoreAssertions(q, all, nli, opts);
    return { assertions: finalize(scored, opts.topK, opts.minRelevance), stage: 'scan', candidates: all.length };
}
/**
 * P2 接缝适配:把 NLI 重排做成 recall.ts 的 Reranker(候选非空时纯重排;
 * 候选生成瀑布在 rerankRecall,pre-step 装配层选择入口)。
 */
export function nliReranker(nli, opts) {
    return {
        async rerank(query, assertions) {
            const scored = await scoreAssertions(query, assertions, nli, opts);
            // Reranker 接缝无 topK(recall 已先 limit)——全量阈值过滤保序返回
            return finalize(scored, Number.MAX_SAFE_INTEGER, opts.minRelevance);
        },
    };
}
