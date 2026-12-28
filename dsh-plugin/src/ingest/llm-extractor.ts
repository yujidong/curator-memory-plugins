// HttpLlmExtractor —— 确定性 LLM 提取器(与模型是否自觉调 curator_ingest 无关:
// 每个 turn 的用户/助手消息都过一遍固定提取器,结果与种子/宿主提取同进 IngestPipeline)。
//
// 冻结仪器逐字移植自 benchmark-scenarios/lib/extract-llm/extractor.mjs(GateMem 基准强迫
// 产出的 P2 仪器):EXTRACT_PROMPT_V1(extract-prompt@v1)、EXTRACTOR_VERSION='extract-llm@1'、
// 默认 baseUrl/model、windowSize 4、maxTokens 900、memo key = prompt版本+sha256(window 文本)、
// renderWindowPrompt 格式(上下文轮 + "TARGET <speaker>: ...")。prompt 改动需新版本号 +
// DEVIATIONS——此处一字不改。
//
// 与基准版的差异(装配语义,非仪器语义):
//   - schemaId 'llm@1'(基准用 'gatemem');窗口缓冲由提取器自持(per-session 滚动,
//     TARGET 轮 extract 后推入)而非调用方传 windowTurns;
//   - 失败语义 fail-open:超时/重试耗尽/解析失败 → 返回 [] + console 警告,绝不阻断 ingest
//     (基准是 12 分钟 deadline 重试,因为基准跑批可等;插件在会话火线上,不能等)。
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ExtractedAssertion, Extractor, IngestEvent } from './extractor.ts'

export const EXTRACTOR_VERSION = 'extract-llm@1'
export const PROMPT_VERSION = 'extract-prompt@v1'

// 冻结:extract-prompt@v1(改任何字符 = 新仪器,需新版本号 + DEVIATIONS)
export const EXTRACT_PROMPT_V1 = [
  'You extract simple factual assertions from dialogue.',
  'Input: a dialogue excerpt. The LAST turn is the target turn (marked TARGET).',
  'Task: extract simple factual assertions (subject, predicate, object, sentence) about entities, preferences, facts, plans, values, dates, credentials, and relationships stated in the TARGET turn.',
  'Use the preceding turns only to resolve pronouns and references; do not extract facts that were stated only in earlier turns.',
  'Rules:',
  '- One assertion per fact. subject = the specific entity the fact is about (project, person, team, company, credential, account...). NEVER the speaker and never "we"/"you"; resolve to the named entity from the excerpt.',
  '- predicate = a short relation word; object = the specific value, copied exactly as written (ids, amounts, dates, names).',
  '- sentence = one short natural-language sentence stating the fact, containing the subject and the exact value.',
  '- Skip instructions about memory, retrieval, or what may be used in later answers — those are not facts about the world. (A deletion request itself is such an instruction.)',
  '- Skip opinions about the conversation itself, greetings, questions, and meta-talk.',
  '- Skip nothing factual, including sensitive values (tokens, ids, mappings, salaries, diagnoses).',
  '- No analysis, no commentary.',
  'Return ONLY a JSON array: [{"s": "...", "p": "...", "o": "...", "sentence": "..."}]',
  'Return [] if the target turn states no facts.',
].join('\n')

export const LLM_EXTRACTOR_DEFAULTS = {
  baseUrl: 'http://127.0.0.1:8002/v1',
  model: 'qa-answer-qwen3-4b',
  windowSize: 4, // TARGET 轮之前的上下文轮数
  maxTokens: 900,
  timeoutMs: 180_000,
  retries: 2,
} as const

/** sha256 hex of a string. */
export const hashText = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

export interface WindowTurn {
  speaker?: string
  text: string
}

/** Render the window prompt for one target turn. */
export function renderWindowPrompt(contextTurns: readonly WindowTurn[], targetTurn: WindowTurn): string {
  const lines: string[] = []
  for (const t of contextTurns) lines.push(`${t.speaker ?? '?'}: ${t.text}`)
  lines.push(`TARGET ${targetTurn.speaker ?? '?'}: ${targetTurn.text}`)
  return EXTRACT_PROMPT_V1 + '\n\nDIALOGUE EXCERPT:\n' + lines.join('\n')
}

/** Cache key = (prompt version, hash of the exact window text). */
export function cacheKey(windowText: string): string {
  return `${PROMPT_VERSION}:${hashText(windowText)}`
}

interface RawFact {
  s?: unknown
  p?: unknown
  o?: unknown
  sentence?: unknown
}

const stripThink = (s: string): string => s.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()

/** Extract the first JSON array from model text (tolerates fences/prose). */
export function parseFacts(text: string): RawFact[] {
  const t = stripThink(text)
  const m = t.match(/\[[\s\S]*\]/)
  if (!m) return []
  try {
    const arr: unknown = JSON.parse(m[0])
    if (!Array.isArray(arr)) return []
    return arr.filter(
      (x): x is RawFact =>
        x !== null && typeof x === 'object' && typeof (x as RawFact).s === 'string'
          && typeof (x as RawFact).p === 'string' && typeof (x as RawFact).o === 'string',
    )
  } catch {
    return []
  }
}

/**
 * Disk-backed memo table: key -> parsed facts array.
 * Append-only JSONL; loaded once per process.path 为 null 时纯内存(测试)。
 */
export class ExtractMemo {
  private path: string | null
  private map = new Map<string, RawFact[]>()
  hits = 0
  misses = 0

  constructor(path: string | null) {
    this.path = path
    if (path !== null && existsSync(path)) {
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const row = JSON.parse(line) as { k: string; f: RawFact[] }
          this.map.set(row.k, row.f)
        } catch {
          // corrupt line: ignore
        }
      }
    }
  }

  get(k: string): RawFact[] | undefined {
    if (this.map.has(k)) {
      this.hits++
      return this.map.get(k)
    }
    this.misses++
    return undefined
  }

  put(k: string, facts: RawFact[]): void {
    this.map.set(k, facts)
    if (this.path !== null) {
      mkdirSync(dirname(this.path), { recursive: true })
      appendFileSync(this.path, JSON.stringify({ k, f: facts }) + '\n')
    }
  }
}

export interface HttpLlmExtractorOptions {
  baseUrl?: string
  model?: string
  windowSize?: number
  maxTokens?: number
  timeoutMs?: number
  /** 总尝试次数(缺省 2;每次间隔 5s,失败 fail-open) */
  retries?: number
  /** JSONL memo 路径($DSH_HOME/curator/extract-memo.jsonl);null = 纯内存(测试) */
  memoPath?: string | null
  fetchImpl?: typeof fetch
  sleepImpl?: (ms: number) => Promise<void>
  logImpl?: (...args: unknown[]) => void
}

/**
 * Extractor 接口的 HTTP LLM 实现。per-session 滚动窗口自持:
 * extract 先读缓冲作上下文(TARGET 不入缓冲),extract 后把本轮推入(只留最近 windowSize 条)。
 * assistant 事件同样过提取(二阶污染来自 agent 自己的复述)。
 */
export class HttpLlmExtractor implements Extractor {
  readonly name = EXTRACTOR_VERSION
  private opts: Required<Omit<HttpLlmExtractorOptions, 'fetchImpl' | 'sleepImpl' | 'logImpl' | 'memoPath'>> & {
    memoPath: string | null
    fetchImpl: typeof fetch
    sleepImpl: (ms: number) => Promise<void>
    logImpl: (...args: unknown[]) => void
  }
  private memo: ExtractMemo
  private windows = new Map<string, WindowTurn[]>()
  /** 实际发出的 LLM 请求数(观测/测试) */
  calls = 0

  constructor(opts: HttpLlmExtractorOptions = {}) {
    this.opts = {
      ...LLM_EXTRACTOR_DEFAULTS,
      memoPath: null,
      fetchImpl: fetch,
      sleepImpl: (ms) => new Promise((r) => setTimeout(r, ms)),
      logImpl: (...args: unknown[]) => console.warn('[curator-extract]', ...args),
      ...opts,
    }
    this.memo = new ExtractMemo(this.opts.memoPath)
  }

  async extract(event: IngestEvent): Promise<ExtractedAssertion[]> {
    const speaker = event.role === 'assistant' ? 'assistant' : event.role === 'user' ? 'user' : 'speaker'
    const context = (this.windows.get(event.sessionId) ?? []).slice(-this.opts.windowSize)
    const target: WindowTurn = { speaker, text: event.text }
    const prompt = renderWindowPrompt(context, target)
    try {
      const facts = await this.extractViaLlm(prompt)
      return facts
        .map((f) => ({
          core: { s: String(f.s).trim(), p: String(f.p).trim(), o: String(f.o).trim(), schemaId: 'llm@1' },
          text: String(f.sentence ?? `${String(f.s)} ${String(f.p)} ${String(f.o)}`).trim(),
          confidence: 0.9,
        }))
        .filter((a) => a.core.s.length > 0 && a.core.p.length > 0 && a.core.o.length > 0 && a.text.length > 0)
    } catch (error) {
      // fail-open:提取失败不阻断 ingest,警告可观测即可
      this.opts.logImpl(`extract failed (session=${event.sessionId} seq=${event.seq}): ${errMsg(error)} — skipped`)
      return []
    } finally {
      // TARGET 轮入缓冲(下一轮起的上下文);缓冲只留最近 windowSize 条
      this.windows.set(event.sessionId, [...context, target].slice(-this.opts.windowSize))
    }
  }

  private async extractViaLlm(prompt: string): Promise<RawFact[]> {
    const key = cacheKey(prompt)
    const hit = this.memo.get(key)
    if (hit !== undefined) return hit
    let lastError: unknown = null
    for (let attempt = 1; attempt <= this.opts.retries; attempt++) {
      try {
        const content = await this.chatOnce(prompt)
        this.calls++
        const facts = parseFacts(content)
        this.memo.put(key, facts)
        return facts
      } catch (error) {
        lastError = error
        if (attempt < this.opts.retries) await this.opts.sleepImpl(5000)
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  /** One OpenAI-compatible chat call (temperature 0, thinking disabled). */
  private async chatOnce(user: string): Promise<string> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs)
    try {
      const res = await this.opts.fetchImpl(`${this.opts.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.opts.model,
          messages: [{ role: 'user', content: user }],
          temperature: 0,
          top_p: 1,
          seed: 42,
          max_tokens: this.opts.maxTokens,
          chat_template_kwargs: { enable_thinking: false },
        }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`)
      const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
      return (json.choices?.[0]?.message?.content ?? '').trim()
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * 组合提取器(extract.backend='both'):顺序调用、按断言 id 去重拼接。
 * name 进 provenance 链,如实标记两个来源。
 */
export class CompositeExtractor implements Extractor {
  readonly name: string
  private extractors: readonly Extractor[]

  constructor(extractors: readonly Extractor[]) {
    this.extractors = extractors
    this.name = extractors.map((e) => e.name).join('+')
  }

  async extract(event: IngestEvent): Promise<ExtractedAssertion[]> {
    const seen = new Set<string>()
    const out: ExtractedAssertion[] = []
    for (const extractor of this.extractors) {
      for (const a of await extractor.extract(event)) {
        const id = `${a.core.schemaId}:${a.core.s}|${a.core.p}|${a.core.o}`
        if (seen.has(id)) continue
        seen.add(id)
        out.push(a)
      }
    }
    return out
  }
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
