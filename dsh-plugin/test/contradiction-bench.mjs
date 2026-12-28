#!/usr/bin/env node
// contradiction-bench.mjs — P3/Tier2 收益测试:Simple vs LLM 矛盾检测。
// 用法:node test/contradiction-bench.mjs [--url http://127.0.0.1:8002/v1] [--model qa-answer-qwen3-4b]
// 输出:逐对判定 + 精确率/召回率/F1 + 延迟。
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const url = args[args.indexOf('--url') + 1] ?? 'http://127.0.0.1:8002/v1'
const model = args[args.indexOf('--model') + 1] ?? 'qa-answer-qwen3-4b'

const testset = JSON.parse(readFileSync(join(HERE, 'contradiction-testset.json'), 'utf8'))
const pairs = testset.pairs

// ---- Simple baseline:纯词面方法 ----
// 对同 (s,p) 不同 o 的值谓词对,Simple 不做矛盾判定(直接 supersede)。
// 我们用最朴素的词面基线:o 值完全不同 → "可能矛盾"(因为没有区分能力)。
function simplePredict(pair) {
  // Simple 无法区分 update vs contradict vs neutral → 全部预测 "not contradict"
  // (这是 Simple 的真实行为:它不做矛盾判定,只做分数比较压制)
  return { contradicts: false, confidence: 0.5 }
}

// ---- LLM 方法 ----
async function llmPredict(pair) {
  const controller = new AbortController()
  const t = setTimeout(() => controller.abort(), 15_000)
  const t0 = performance.now()
  try {
    const resp = await fetch(`${url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 120,
        messages: [
          {
            role: 'system',
            content: `You are a precise fact-checker. Given an EXISTING claim and a NEW claim, determine if they CONTRADICT each other.
"contradict" = the new claim explicitly negates or invalidates the existing claim
"update" = the new claim supersedes (version upgrade, migration)
"neutral" = the claims coexist (different aspects)
Respond ONLY as: {"verdict": "contradict"|"update"|"neutral", "confidence": 0.0-1.0}`,
          },
          { role: 'user', content: `EXISTING: ${pair.existing}\nNEW: ${pair.new}` },
        ],
      }),
      signal: controller.signal,
    })
    if (!resp.ok) throw new Error(`API ${resp.status}`)
    const data = await resp.json()
    const raw = data.choices?.[0]?.message?.content?.trim() ?? ''
    const m = raw.match(/\{[^}]+\}/)
    if (!m) return { contradicts: false, confidence: 0, reason: `unparseable: ${raw.slice(0, 50)}` }
    const parsed = JSON.parse(m[0])
    return { contradicts: parsed.verdict === 'contradict', confidence: parsed.confidence ?? 0.5, reason: parsed.reason ?? parsed.verdict }
  } finally {
    clearTimeout(t)
  }
}

// ---- 跑 ----
console.log(`端点: ${url} | 模型: ${model} | 测试对: ${pairs.length}`)
console.log('---')

const groundTruth = pairs.map((p) => p.label === 'contradict')
const simplePreds = pairs.map(simplePredict)

console.log('LLM 检测中(逐对,~1s/对)...')
const llmPreds = []
const latencies = []
for (const p of pairs) {
  const t0 = performance.now()
  const v = await llmPredict(p)
  latencies.push(performance.now() - t0)
  llmPreds.push(v)
  const gt = p.label === 'contradict' ? '✓矛盾' : p.label
  const pred = v.contradicts ? '矛盾' : '非矛盾'
  const ok = (p.label === 'contradict') === v.contradicts ? '✓' : '✗'
  console.log(`${ok} #${String(p.id).padStart(2)} GT=${gt.padEnd(5)} pred=${pred.padEnd(4)} conf=${v.confidence.toFixed(1)} ${(v.reason ?? '').slice(0, 45)} [${(performance.now() - t0).toFixed(0)}ms]`)
}

// ---- 指标 ----
function metrics(preds, truths) {
  let tp = 0, fp = 0, fn = 0, tn = 0
  preds.forEach((pred, i) => {
    if (pred && truths[i]) tp++
    else if (pred && !truths[i]) fp++
    else if (!pred && truths[i]) fn++
    else tn++
  })
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0
  const f1 = precision + recall > 0 ? 2 * precision * recall / (precision + recall) : 0
  return { tp, fp, fn, tn, precision: +precision.toFixed(2), recall: +recall.toFixed(2), f1: +f1.toFixed(2) }
}

const simpleM = metrics(simplePreds.map((p) => p.contradicts), groundTruth)
const llmM = metrics(llmPreds.map((p) => p.contradicts), groundTruth)
const avgLatency = +(latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(0)
const p50 = latencies.sort((a, b) => a - b)[Math.floor(latencies.length / 2)].toFixed(0)

console.log('---')
console.log(`Simple(现状): P=${simpleM.precision} R=${simpleM.recall} F1=${simpleM.f1} (tp=${simpleM.tp} fp=${simpleM.fp} fn=${simpleM.fn} tn=${simpleM.tn})`)
console.log(`LLM API:      P=${llmM.precision} R=${llmM.recall} F1=${llmM.f1} (tp=${llmM.tp} fp=${llmM.fp} fn=${llmM.fn} tn=${llmM.tn})`)
console.log(`LLM 延迟: avg=${avgLatency}ms p50=${p50}ms | GPU: 零(API)`)

// 附加:三分类准确率(update vs neutral vs contradict)
let threeWay = 0
llmPreds.forEach((v, i) => {
  const predicted = v.contradicts ? 'contradict' : (v.reason?.includes('update') ? 'update' : 'neutral')
  if (predicted === pairs[i].label) threeWay++
})
console.log(`LLM 三分类准确率: ${threeWay}/${pairs.length} = ${(100 * threeWay / pairs.length).toFixed(0)}%`)
