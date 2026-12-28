// LLM 矛盾检测器(P3/Tier2)——值谓词域的轻量矛盾判定,零 GPU。
// 设计:当一条值谓词(USES_*/PORT/VERSION/RUNS_ON…)的新事实与既有事实
// 同 (s,p) 时,除了分数压制(supersession),再问 LLM 一个二值问题:
// "新说法是否与旧说法矛盾?"——矛盾则建 contradicts 链(双保留)。
//
// 与 NLI sidecar 的关系:
//   - NLI(deberta)输出校准的 P(entail)/P(contradict) → LLR 数学(标定链)
//   - LLM API 输出非校准的二值判定 + 粗置信度 → 矛盾链标记(不需要校准)
//   按 C6 边界:开放域叙事不用 NLI(论文已证无增益);值域用 LLM API(本文);
//   周期性标定用 deberta sidecar(三档方案)。
//
// 接口:OpenAI 兼容端点(本地 vLLM / API 均可),一次调用一对事实。
import type { ProvenanceRef } from '../model.ts'

export interface LlmContradictionConfig {
  /** OpenAI 兼容端点(如 http://127.0.0.1:8002/v1) */
  url: string
  model: string
  /** API key(本地端点可空) */
  apiKey?: string
  /** 超时 ms */
  timeoutMs?: number
}

export interface ContradictionVerdict {
  contradicts: boolean
  confidence: number
  reason?: string
}

const PROMPT = `You are a precise fact-checker. Given an EXISTING claim and a NEW claim about the same subject, determine if they CONTRADICT each other.

Rules:
- "contradict" = the new claim explicitly negates or invalidates the existing claim (the old value is now wrong, dead, removed, replaced with explicit mention of the change)
- "update" = the new claim supersedes the existing one (version upgrade, migration, newer value — the old value was correct at the time but is now outdated)
- "neutral" = the claims are about different aspects or coexist (different ports for different purposes, different tools for different tasks)

Respond in EXACTLY this JSON format: {"verdict": "contradict" | "update" | "neutral", "confidence": 0.0-1.0, "reason": "one sentence"}`

export async function checkContradiction(
  existing: string,
  newClaim: string,
  cfg: LlmContradictionConfig,
): Promise<ContradictionVerdict> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 10_000)
  try {
    const resp = await fetch(`${cfg.url}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0,
        max_tokens: 120,
        messages: [
          { role: 'system', content: PROMPT },
          { role: 'user', content: `EXISTING: ${existing}\nNEW: ${newClaim}` },
        ],
      }),
      signal: controller.signal,
    })
    if (!resp.ok) throw new Error(`LLM API ${resp.status}: ${await resp.text()}`)
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const raw = data.choices?.[0]?.message?.content?.trim() ?? ''
    const jsonMatch = raw.match(/\{[^}]+\}/)
    if (jsonMatch === null) throw new Error(`unparseable LLM response: ${raw.slice(0, 100)}`)
    const parsed = JSON.parse(jsonMatch[0]) as { verdict?: string; confidence?: number; reason?: string }
    return {
      contradicts: parsed.verdict === 'contradict',
      confidence: typeof parsed.confidence === 'number' ? Math.min(1, Math.max(0, parsed.confidence)) : 0.5,
      reason: parsed.reason,
    }
  } finally {
    clearTimeout(timer)
  }
}

/** 批量检测(顺序调用,保持 API 礼貌) */
export async function checkContradictions(
  pairs: Array<{ existing: string; newClaim: string }>,
  cfg: LlmContradictionConfig,
): Promise<ContradictionVerdict[]> {
  const results: ContradictionVerdict[] = []
  for (const p of pairs) {
    results.push(await checkContradiction(p.existing, p.newClaim, cfg))
  }
  return results
}
