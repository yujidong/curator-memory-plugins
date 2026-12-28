// SidecarNliBackend —— NliBackend 的 sidecar 宿主实现(架构 §4.3 方案 B)。
// HTTP 调 plugin/nli-sidecar/server.py(与 DEG 数值同源:同模型 fp32 transformers)。
// labelIndex 由服务器启动时从 model.config.id2label 解析并随响应返回——
// 标定与推理全链路经 toNliProbs 构造,禁止裸读数组下标(DEG 移植陷阱)。
import type { NliBackend, NliProbs } from './nli.ts'
import { toNliProbs } from './nli.ts'

export interface SidecarOptions {
  /** 默认 http://127.0.0.1:8765;config.llr.nliSidecarUrl 覆盖 */
  baseUrl: string
  /** 单次请求超时(ms) */
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

interface ProbsResponse {
  probs: number[][]
  labelIndex: { entail: number; neutral: number; contradict: number }
}

export class SidecarNliBackend implements NliBackend {
  readonly modelId: string
  private opts: Required<SidecarOptions>
  private labelIndex: ProbsResponse['labelIndex'] | null = null

  constructor(modelId: string, opts: SidecarOptions) {
    this.modelId = modelId
    this.opts = { timeoutMs: 30_000, fetchImpl: fetch, ...opts }
  }

  async probs(premise: string, hypotheses: string[]): Promise<NliProbs[]> {
    const res = await this.post('/probs', { premise, hypotheses })
    const body = res as ProbsResponse
    this.labelIndex = body.labelIndex
    return body.probs.map((raw) => toNliProbs(raw, body.labelIndex))
  }

  /** 启动健康检查(装配层用;失败早暴露)。GET /health。 */
  async health(): Promise<{ ok: boolean; model: string; device: string }> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs)
    try {
      const res = await this.opts.fetchImpl(`${this.opts.baseUrl}/health`, { signal: ctrl.signal })
      if (!res.ok) throw new Error(`sidecar /health -> HTTP ${res.status}`)
      return (await res.json()) as { ok: boolean; model: string; device: string }
    } finally {
      clearTimeout(timer)
    }
  }

  private async post(path: string, payload: object): Promise<unknown> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs)
    try {
      const res = await this.opts.fetchImpl(`${this.opts.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      })
      if (!res.ok) throw new Error(`sidecar ${path} -> HTTP ${res.status}`)
      return await res.json()
    } finally {
      clearTimeout(timer)
    }
  }
}
