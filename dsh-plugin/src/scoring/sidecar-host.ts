// SidecarHost —— NLI sidecar 的懒启动管理器(移植 zcode curator-server.mjs:359-421
// 的 ensureNli 模式;架构 §4.3 方案 B 的装配侧)。
//
// 状态机:off(mode='off' 恒 null);idle → ready / unavailable(spawn 中仅内部瞬时)。
// 策略(fail-open,响亮可见):
//   1. 先探 /health——已有实例直连复用(开发时手工起的 sidecar 不重起);
//   2. 不通则 spawn python server.py(--port --device,detached,stdio ignore,
//      windowsHide)并轮询健康至超时;
//   3. 超时/子进程退出/spawn 失败 → unavailable,返回 null(装配层降级 SimpleScorer
//      + 警告);strict=true 时改为抛错(恢复 P2 前守卫的响亮语义)。
//   unavailable 是终态(进程生命周期内不重试,与 zcode 一致)——重试策略属部署层。
// 成功时返回 MemoizedNliBackend(进程内)包 FileMemo(持久 JSON)包 SidecarNliBackend。
// 全部外部效应(fetch/spawn/sleep/时钟/日志)可注入,单测不真起 python。
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { NliBackend, NliProbs } from './nli.ts'
import { SidecarNliBackend } from './nli-sidecar.ts'
import { MemoizedNliBackend } from '../retrieval/rerank.ts'

export type SidecarState = 'off' | 'idle' | 'spawning' | 'ready' | 'unavailable'

/** 子进程最小形状(node:child_process.spawn 返回值的使用面) */
export interface SpawnedChildLike {
  on(event: 'exit', listener: () => void): void
  unref(): void
}

export type SpawnImpl = (
  command: string,
  args: string[],
  opts: { stdio: 'ignore'; detached: boolean; windowsHide: boolean },
) => SpawnedChildLike

export interface SidecarHostOptions {
  /** 'off' 恒返回 null;'sidecar' 走懒启动 */
  mode: 'off' | 'sidecar'
  /** sidecar 基址(健康探测与 backend 共用),如 http://127.0.0.1:8765 */
  baseUrl: string
  port: number
  device: string
  /** python 解释器(缺省 'python') */
  pythonPath: string
  /** server.py 路径(plugin/nli-sidecar/server.py) */
  serverScript: string
  /** 冻结仪器:cross-encoder/nli-deberta-v3-large(config.scoring.llr.nliModel) */
  modelId: string
  /** 持久 memo 路径($DSH_HOME/curator/nli-memo.json) */
  memoPath: string
  /** true:拉起失败抛错;false:返回 null 由装配层降级(缺省 false) */
  strict?: boolean
  /** spawn 后健康轮询总预算(缺省 90s;torch 冷加载实测数十秒) */
  startupTimeoutMs?: number
  /** 单次 /health 探测超时(缺省 2500ms) */
  healthTimeoutMs?: number
  /** backend 单次 /probs 超时(缺省 60s) */
  requestTimeoutMs?: number
  fetchImpl?: typeof fetch
  spawnImpl?: SpawnImpl
  sleepImpl?: (ms: number) => Promise<void>
  nowImpl?: () => number
  logImpl?: (...args: unknown[]) => void
}

/**
 * 持久文件 memo(zcode FileMemoNliBackend 的 TS 移植):key 与 MemoizedNliBackend
 * 同规则(premise \u0000 + hypotheses \u0001 连接),跨进程复用 NLI 结果;每 8 次写盘一次,
 * flush() 供关闭路径显式落盘。
 */
export class FileMemo implements NliBackend {
  readonly modelId: string
  private inner: NliBackend
  private file: string
  private disk: Record<string, NliProbs[]>
  private dirty = 0
  hits = 0
  misses = 0

  constructor(inner: NliBackend, file: string) {
    this.inner = inner
    this.modelId = inner.modelId
    this.file = file
    try {
      this.disk = JSON.parse(readFileSync(file, 'utf8')) as Record<string, NliProbs[]>
    } catch {
      this.disk = {}
    }
  }

  async probs(premise: string, hypotheses: string[]): Promise<NliProbs[]> {
    const key = `${premise}\u0000${hypotheses.join('\u0001')}`
    const hit = this.disk[key]
    if (hit !== undefined) {
      this.hits++
      return hit
    }
    this.misses++
    const out = await this.inner.probs(premise, hypotheses)
    this.disk[key] = out
    if (++this.dirty >= 8) this.flush()
    return out
  }

  flush(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(this.file, JSON.stringify(this.disk))
      this.dirty = 0
    } catch {
      // memo 是加速层:写盘失败只损失缓存,不影响正确性
    }
  }
}

export class SidecarHost {
  private baseUrl: string
  private opts: SidecarHostOptions & {
    strict: boolean
    startupTimeoutMs: number
    healthTimeoutMs: number
    requestTimeoutMs: number
    fetchImpl: typeof fetch
    sleepImpl: (ms: number) => Promise<void>
    nowImpl: () => number
    logImpl: (...args: unknown[]) => void
  }
  state: SidecarState
  private backend: NliBackend | null = null
  private memo: FileMemo | null = null
  private child: SpawnedChildLike | null = null

  constructor(opts: SidecarHostOptions) {
    this.opts = {
      strict: false,
      startupTimeoutMs: 90_000,
      healthTimeoutMs: 2_500,
      requestTimeoutMs: 60_000,
      fetchImpl: fetch,
      sleepImpl: (ms) => new Promise((r) => setTimeout(r, ms)),
      nowImpl: Date.now,
      logImpl: (...args: unknown[]) => console.error('[curator-nli]', ...args),
      ...opts,
    }
    this.baseUrl = this.opts.baseUrl
    this.state = this.opts.mode === 'off' ? 'off' : 'idle'
  }

  /** 取可用的 NliBackend;不可用返回 null(strict 时抛错)。幂等,可反复调。 */
  async ensure(): Promise<NliBackend | null> {
    if (this.opts.mode === 'off') return null
    if (this.state === 'ready') return this.backend
    if (this.state === 'unavailable') return null

    if (await this.healthy()) {
      this.state = 'ready'
      this.backend = this.makeBackend()
      this.opts.logImpl('sidecar already healthy at', this.baseUrl)
      return this.backend
    }

    this.state = 'spawning'
    let exited = false
    try {
      const spawnImpl = this.opts.spawnImpl ?? defaultSpawn
      this.child = spawnImpl(
        this.opts.pythonPath,
        [this.opts.serverScript, '--port', String(this.opts.port), '--device', this.opts.device],
        { stdio: 'ignore', detached: true, windowsHide: true },
      )
      this.child.on('exit', () => {
        exited = true
      })
      this.child.unref()
    } catch (error) {
      return this.fail(`sidecar spawn failed: ${errMsg(error)}`)
    }

    const deadline = this.opts.nowImpl() + this.opts.startupTimeoutMs
    while (this.opts.nowImpl() < deadline && !exited) {
      await this.opts.sleepImpl(1500)
      if (await this.healthy()) {
        this.state = 'ready'
        this.backend = this.makeBackend()
        this.opts.logImpl('sidecar healthy at', this.baseUrl)
        return this.backend
      }
    }
    return this.fail(`sidecar not healthy within ${this.opts.startupTimeoutMs}ms (exited=${exited})`)
  }

  /** 关闭路径:持久 memo 落盘(不 kill sidecar——它是 detached 共享服务) */
  flush(): void {
    this.memo?.flush()
  }

  private makeBackend(): NliBackend {
    const http = new SidecarNliBackend(this.opts.modelId, {
      baseUrl: this.baseUrl,
      timeoutMs: this.opts.requestTimeoutMs,
      fetchImpl: this.opts.fetchImpl,
    })
    this.memo = new FileMemo(http, this.opts.memoPath)
    return new MemoizedNliBackend(this.memo)
  }

  private async healthy(): Promise<boolean> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.opts.healthTimeoutMs)
    try {
      const res = await this.opts.fetchImpl(`${this.baseUrl}/health`, { signal: ctrl.signal })
      if (!res.ok) return false
      const body = (await res.json()) as { ok?: boolean }
      return body.ok === true
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  private fail(message: string): null {
    this.state = 'unavailable'
    this.opts.logImpl(`${message} — NLI 不可用`)
    if (this.opts.strict) throw new Error(`curator: ${message}`)
    return null
  }
}

/** 缺省 spawn(静态 import node:child_process 是 node 内置,不产生宿主解析负担;单测注入 spawnImpl 不走这里) */
const defaultSpawn: SpawnImpl = (command, args, opts) => spawn(command, args, opts)

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
