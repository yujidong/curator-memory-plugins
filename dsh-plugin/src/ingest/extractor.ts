// Extractor —— 事件 → 候选断言。
//   SeedFileExtractor  P1:结构化 JSON 种子(项目约定文档 → 人工/半自动种子)
//   LlmExtractor       P2:LLM 提取(harness LLM adapter,模型版本冻结入 config)
// 提取器标识(extractor 字段)进 provenance 链——提取本身可审计。
import type { AssertionCore } from '../model.ts'

export interface IngestEvent {
  sessionId: string
  seq: number
  role: 'user' | 'assistant' | 'tool'
  text: string
  cwd?: string
  filePaths?: string[]
}

export interface ExtractedAssertion {
  core: AssertionCore
  /** 自然语言渲染(注入与 NLI 共用的 text) */
  text: string
  confidence: number
  /** 显式纠正链:本条取代的既有断言 id(宿主模型指名;空/缺省 = 只走同 (s,p) 自动压制) */
  supersedes?: string[]
}

export interface Extractor {
  readonly name: string // 含版本,如 'seed-file@1'
  extract(event: IngestEvent): Promise<ExtractedAssertion[]>
}

/** JSON 种子条目(seeds/*.json 的格式) */
export interface SeedEntry {
  s: string
  p: string
  o: string
  text: string
  schemaId: string
  confidence?: number
}

/**
 * 种子提取器:从结构化 JSON 种子建 KG(P1 入场实验——把 AGENTS.md/PREREGISTER.md
 * 的约定人工整理为 seeds/*.json,避免 brittle 的 markdown 解析)。
 * 只在事件文本引用了种子约定时触发(text 与事件有词面重叠),否则每次事件都全量
 * 重复入库——种子断言幂等(同 id merge evidence),重复触发代价可控但无意义。
 */
export class SeedFileExtractor implements Extractor {
  readonly name = 'seed-file@1'
  private seeds: SeedEntry[]

  constructor(seeds: SeedEntry[]) {
    this.seeds = seeds
  }

  async extract(event: IngestEvent): Promise<ExtractedAssertion[]> {
    return this.seeds
      .filter((seed) => overlap(seed.text, event.text) || overlap(seed.o, event.text))
      .map((seed) => ({
        core: { s: seed.s, p: seed.p, o: seed.o, schemaId: seed.schemaId },
        text: seed.text,
        confidence: seed.confidence ?? 0.9,
      }))
  }
}

/**
 * 简单词面重叠:种子的任一 ≥2 字符词元出现在事件文本中(大小写不敏感)。
 * ASCII 词元用词边界匹配(避免 'pnpm' 误触 'npm' 子串);CJK 词元用包含
 * (中文无空格分界,包含即词面重叠)。
 */
function overlap(seedText: string, eventText: string): boolean {
  const e = eventText.toLowerCase()
  for (const token of seedText.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (token.length < 2) continue
    if (/^[\p{Script=Latin}\p{N}]+$/u.test(token)) {
      if (new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(token)}(?![\\p{L}\\p{N}])`, 'u').test(e)) return true
    } else if (e.includes(token)) {
      return true
    }
  }
  return false
}

function escapeRe(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
