// 召回 + 重排接缝(架构 §5)。P1:store.search(trigram FTS,中文子串可用)+ 分数序即结果;
// P2:LLR 重排接入(NLI premise=当前查询,hypotheses=断言 text)——Reranker 接缝已留。
// v0.3.1(exp-41 pilot 修复):整段 FTS 0 命中时启用内容词 OR 兜底(移植 zcode v0.4 lite
// search,exp-40 D1)——自然语言问句是释义而非断言文本的连续子串,整段短语探针对它结构性
// 0 命中(pilot:12 条断言 recall=0);按内容词对 text 走子串匹配(原为 store FTS 探针)+ s/p/o core
// 字段子串匹配,coverage(命中词占比)排序。
import type { KGAssertion } from '../model.ts'
import type { SqliteCuratorStore } from '../store/sqlite-store.ts'
import { contentWords } from './rerank.ts'

/** P2 接缝:重排器。默认实现 = 保持召回序(分数降序)。 */
export interface Reranker {
  rerank(query: string, assertions: KGAssertion[]): Promise<KGAssertion[]>
}

export const scoreOrderReranker: Reranker = {
  async rerank(_query, assertions) {
    return assertions
  },
}

/** 与 store.search 的可见状态集合一致(revoked/decayed 不可见;superseded 仍可检索) */
const RETRIEVABLE: ReadonlySet<string> = new Set(['active', 'superseded'])

/** 含 CJK 字符的词(连续 CJK 段在 contentWords 里是未分词的长词) */
const CJK_RE = /[㐀-䶿一-鿿]/u

/** 字符二元组(CJK 长词的部分匹配探针;trigram FTS 要 ≥3 字,bigram 走子串) */
function bigrams(w: string): string[] {
  const chars = Array.from(w)
  const out: string[] = []
  for (let i = 0; i + 2 <= chars.length; i++) out.push(chars[i] + chars[i + 1])
  return out
}

/**
 * 内容词 OR 兜底召回(model-free,移植 zcode liteSearchFallback + v0.3.2 CJK 修正):
 *   - ≥3 codepoint 的内容词整词命中(text 子串,或 core 子串)→ 该词得分 1.0。
 *     text 子串在内存里判(2026-12-12,exp-42 回放):下面的循环本来就逐条读 text 算部分匹配,
 *     此前每个查询词另发一次 store.search 探针(每个探针命中再一次 SELECT),折合每次请求
 *     294 条 SQL 语句里的 85 条——探针是 trigram FTS 的子串匹配,与 textLC.includes 是
 *     同一个谓词(差异只在极端大小写折叠与 1024 上限);
 *   - CJK 长词整词不中时按字符二元组算命中率(hit bigrams / 全部 bigrams)——
 *     exp-41 生产根因:中文问句的连续 CJK 段(如"项目现在怎么安装依赖")永远不是断言文本的
 *     连续子串,整词探针结构性 0 命中;二元组("安装","依赖","端口")提供部分匹配信号;
 *   - 短词(<3 codepoint)走 text/core 的小写子串匹配;
 *   - coverage = 各词得分均值,>0 才入池;排序 coverage 降序 → 存储分降序 → id 升序。
 * 空内容词(纯功能词查询)→ [](调用方退回"无召回"语义)。
 * exclude:入池前剔除(回声排除——被剔除的不占 limit,见 ownSessionEcho)。
 * list:候选全集的取法——调用方同一次请求里还要用全表(会话摘要)时传记忆化版本,全表只加载一次;
 * 缺省 = store.list()。
 * 平级次序用引擎当前时钟的重算分(store.liveScore,内存内):2026-12-12 起读路径不再回写
 * 视图,此前靠 search 的回写"顺手"刷新的存储分保持为写入时点快照,不能再用作次序键。
 * 返回的断言带重算分(与 search 的返回同口径),渲染层的分数带因此是当前的。
 * 注:兜底只解决"召回有没有",精排由 Reranker 负责。
 */
export function contentWordFallback(
  store: SqliteCuratorStore,
  query: string,
  limit: number,
  exclude?: (a: KGAssertion) => boolean,
  list: () => KGAssertion[] = () => store.list(),
  project?: string,
): KGAssertion[] {
  const words = contentWords(query)
  if (words.length === 0) return []
  const longWords = new Set(words.filter((w) => Array.from(w).length >= 3))
  const proj = String(project ?? '').toLowerCase()
  // 同等覆盖度内本项目的事实优先(标签是特征不是边界,T3):同项目标签的槽位精度是跨项目的 4 倍,
  // 硬性隔离却让 mf1 −8%——只用作平级次序。2026-12-12 回放:优先本项目 +3.4%、反过来 −3.0%
  // (样本内,净增 4 个命中槽;方向随操纵单调)。
  const here = (a: KGAssertion): number => (proj !== '' && String(a.core.project ?? '').toLowerCase() === proj ? 1 : 0)
  const hits: Array<{ a: KGAssertion; coverage: number }> = []
  for (const a of list()) {
    if (!RETRIEVABLE.has(a.status)) continue
    if (exclude !== undefined && exclude(a)) continue
    const textLC = a.text.toLowerCase()
    const coreLC = `${a.core.s} ${a.core.p} ${a.core.o}`.toLowerCase()
    const haystack = `${textLC} ${coreLC}`
    let sum = 0
    for (const w of words) {
      if (longWords.has(w)) {
        if (textLC.includes(w) || coreLC.includes(w)) {
          sum += 1
          continue
        }
        // CJK 长词的部分匹配:二元组命中率(整词不中的唯一信号通道)
        if (CJK_RE.test(w)) {
          const grams = bigrams(w)
          if (grams.length > 0) sum += grams.filter((g) => haystack.includes(g)).length / grams.length
        }
      } else if (haystack.includes(w)) {
        sum += 1
      }
    }
    const coverage = sum / words.length
    if (coverage > 0) {
      const live = store.liveScore(a)
      hits.push({ a: live !== a.score ? { ...a, score: live } : a, coverage })
    }
  }
  return hits
    .sort(
      (x, y) =>
        y.coverage - x.coverage || here(y.a) - here(x.a) || y.a.score - x.a.score || (x.a.id < y.a.id ? -1 : x.a.id > y.a.id ? 1 : 0),
    )
    .slice(0, limit)
    .map(({ a }) => a)
}

export interface RecallOptions {
  limit: number
  reranker?: Reranker
  /** 入池前剔除的断言(回声排除:本会话自己刚记下、仍在上下文里的事实)。undefined = 不剔除 */
  exclude?: (a: KGAssertion) => boolean
  /** 候选全集的取法(调用方同一请求里还要用全表时传记忆化版本);缺省 = store.list() */
  list?: () => KGAssertion[]
  /** 当前项目(cwd 末段):给出时兜底在同等覆盖度内优先本项目的事实 */
  project?: string
}

export async function recall(store: SqliteCuratorStore, query: string, opts: RecallOptions): Promise<KGAssertion[]> {
  // 级 1:整段短语(store.search 既有语义);级 2:0 命中 → 内容词 OR 兜底。
  // 被剔除的断言不算命中:级 1 只剩被剔除者时同样落到级 2。
  const direct = store.search(query, opts.limit).filter((a) => opts.exclude === undefined || !opts.exclude(a))
  const hits = direct.length > 0 ? direct : contentWordFallback(store, query, opts.limit, opts.exclude, opts.list, opts.project)
  const reranker = opts.reranker ?? scoreOrderReranker
  return reranker.rerank(query, hits)
}
