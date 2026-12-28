// SidecarHost 单测(全 fake 依赖,不真起 python):健康直连、spawn 成功、超时降级、strict 抛错。
import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileMemo, SidecarHost, type SpawnedChildLike } from '../src/scoring/sidecar-host.ts'
import type { NliBackend, NliProbs } from '../src/scoring/nli.ts'

const MEMO = join(tmpdir(), 'curator-test-nli-memo.json')

function healthyFetch(): typeof fetch {
  return (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, model: 'mock', device: 'cpu' }),
  })) as unknown as typeof fetch
}

function deadFetch(): typeof fetch {
  return (async () => {
    throw new Error('connect ECONNREFUSED')
  }) as unknown as typeof fetch
}

function fakeChild(): SpawnedChildLike & { exited: boolean } {
  const child = {
    exited: false,
    on(event: 'exit', listener: () => void) {
      void event
      void listener
    },
    unref() {},
  }
  return child
}

function baseOpts(over: Record<string, unknown> = {}) {
  return {
    mode: 'sidecar' as const,
    baseUrl: 'http://127.0.0.1:8765',
    port: 8765,
    device: 'cpu',
    pythonPath: 'python',
    serverScript: '/nonexistent/server.py',
    modelId: 'mock-nli',
    memoPath: MEMO,
    logImpl: () => {},
    ...over,
  }
}

test('sidecar: /health 直连成功 → ready,不 spawn', async () => {
  let spawns = 0
  const host = new SidecarHost(
    baseOpts({
      fetchImpl: healthyFetch(),
      spawnImpl: () => {
        spawns++
        return fakeChild()
      },
    }),
  )
  const backend = await host.ensure()
  assert.ok(backend !== null)
  assert.equal(backend.modelId, 'mock-nli')
  assert.equal(host.state, 'ready')
  assert.equal(spawns, 0)
  // 幂等:再调直接返回同一 backend
  assert.equal(await host.ensure(), backend)
})

test('sidecar: 健康不通 → spawn 后轮询成功 → ready', async () => {
  let calls = 0
  let spawns: Array<{ command: string; args: string[] }> = []
  const fetchImpl = (async () => {
    calls++
    if (calls < 3) throw new Error('not up yet')
    return { ok: true, status: 200, json: async () => ({ ok: true, model: 'mock', device: 'cpu' }) }
  }) as unknown as typeof fetch
  const host = new SidecarHost(
    baseOpts({
      fetchImpl,
      sleepImpl: async () => {},
      spawnImpl: (command: string, args: string[]) => {
        spawns.push({ command, args })
        return fakeChild()
      },
    }),
  )
  const backend = await host.ensure()
  assert.ok(backend !== null)
  assert.equal(host.state, 'ready')
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0]?.command, 'python')
  assert.deepEqual(spawns[0]?.args, ['/nonexistent/server.py', '--port', '8765', '--device', 'cpu'])
})

test('sidecar: spawn 后超时 → unavailable,ensure 返回 null(fail-open)', async () => {
  let now = 0
  const host = new SidecarHost(
    baseOpts({
      fetchImpl: deadFetch(),
      spawnImpl: () => fakeChild(),
      sleepImpl: async (ms: number) => {
        now += ms
      },
      nowImpl: () => now,
      startupTimeoutMs: 4000,
    }),
  )
  const backend = await host.ensure()
  assert.equal(backend, null)
  assert.equal(host.state, 'unavailable')
  // 终态:不再重试
  assert.equal(await host.ensure(), null)
})

test('sidecar: strict=true 时拉起失败抛错(恢复 P2 前守卫语义)', async () => {
  let now = 0
  const host = new SidecarHost(
    baseOpts({
      strict: true,
      fetchImpl: deadFetch(),
      spawnImpl: () => fakeChild(),
      sleepImpl: async (ms: number) => {
        now += ms
      },
      nowImpl: () => now,
      startupTimeoutMs: 3000,
    }),
  )
  await assert.rejects(() => host.ensure(), /sidecar not healthy/)
  assert.equal(host.state, 'unavailable')
})

test('sidecar: mode=off 恒返回 null(不探健康不 spawn)', async () => {
  let fetches = 0
  const host = new SidecarHost(
    baseOpts({
      mode: 'off',
      fetchImpl: (async () => {
        fetches++
        throw new Error('should not be called')
      }) as unknown as typeof fetch,
    }),
  )
  assert.equal(await host.ensure(), null)
  assert.equal(host.state, 'off')
  assert.equal(fetches, 0)
})

test('FileMemo: 持久层跨实例复用(inner 只打一次)', async () => {
  const file = join(tmpdir(), `curator-test-memo-${Date.now()}.json`)
  const probs: NliProbs[] = [{ entail: 0.9, neutral: 0.05, contradict: 0.05 }]
  let innerCalls = 0
  const inner: NliBackend = {
    modelId: 'mock',
    async probs() {
      innerCalls++
      return probs
    },
  }
  const m1 = new FileMemo(inner, file)
  assert.deepEqual(await m1.probs('p', ['h']), probs)
  assert.equal(innerCalls, 1)
  m1.flush()
  // 新实例(模拟进程重启)从磁盘命中
  const m2 = new FileMemo(inner, file)
  assert.deepEqual(await m2.probs('p', ['h']), probs)
  assert.equal(innerCalls, 1)
  assert.equal(m2.hits, 1)
})
