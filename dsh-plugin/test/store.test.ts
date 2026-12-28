// SqliteCuratorStore 单测:事件溯源不变量、trigram 中文召回、撤销、supersession 自愈。
import test from 'node:test'
import assert from 'node:assert/strict'
import { SqliteCuratorStore } from '../src/store/sqlite-store.ts'
import type { CuratorWriteRecord } from '../src/curator-log.ts'
import type { EvidenceContribution } from '../src/model.ts'

// 测试聚合:Σ π·λ(halfLife=0,纯可加性——LLR 语义)
const aggregate = (evidence: readonly EvidenceContribution[]) =>
  evidence.reduce((acc, e) => acc + e.pi * e.lambda, 0)

function store(): SqliteCuratorStore {
  return SqliteCuratorStore.memory({ aggregate })
}

function contribution(sessionId: string, seq: number, lambda = 2, pi = 1, ts = 1000): EvidenceContribution {
  return { ref: { sessionId, seq, role: 'user' }, lambda, pi, obs: 0.9, ts, extractor: 'test' }
}

function write(id: string, text: string, contribution_: EvidenceContribution, extra: Partial<CuratorWriteRecord> = {}): CuratorWriteRecord {
  return {
    kind: 'write',
    ts: contribution_.ts,
    assertion: {
      id,
      core: { s: 'curator', p: id.includes('npm') ? 'USES_PM' : 'HAS_CONVENTION', o: id, schemaId: 'project-conventions@1' },
      text,
    },
    contribution: contribution_,
    provenance: [contribution_.ref],
    extraction: { extractor: 'test@1', confidence: 0.9 },
    score: { engine: 'llr', value: 0 },
    ...extra,
  }
}

test('事件溯源:write 追加证据可加,rebuild 后视图一致', () => {
  const s = store()
  s.applyWrite(write('conv-prereg', '预注册不可静默改,偏离记录 DEVIATIONS', contribution('s1', 1)))
  s.applyWrite(write('conv-prereg', '预注册不可静默改,偏离记录 DEVIATIONS', contribution('s2', 7, 3)))
  const a = s.get('conv-prereg')
  assert.ok(a !== null)
  assert.equal(a.evidence.length, 2)
  assert.ok(Math.abs(a.score - (2 + 3)) < 1e-9, 'Σ πλ 可加')

  const before = JSON.stringify(s.list())
  s.rebuild()
  assert.equal(JSON.stringify(s.list()), before, 'view ≡ fold(log)')
})

test('trigram 中文召回:≥3 字子串命中,2 字走 LIKE 回退,英文命中', () => {
  const s = store()
  s.applyWrite(write('conv-pnpm', '本仓库用 pnpm 而非 npm 管理依赖', contribution('s1', 1)))
  s.applyWrite(write('conv-prereg', '预注册不可静默改,偏离记录 DEVIATIONS', contribution('s1', 2)))
  assert.equal(s.search('预注册', 10)[0]?.id, 'conv-prereg')
  assert.equal(s.search('静默改', 10)[0]?.id, 'conv-prereg')
  assert.equal(s.search('仓库', 10)[0]?.id, 'conv-pnpm', '2 字查询 LIKE 回退')
  assert.equal(s.search('pnpm', 10)[0]?.id, 'conv-pnpm')
  assert.equal(s.search('不存在的内容xyz', 10).length, 0)
})

test('撤销:整会话撤销清空证据 → revoked;被压制断言恢复 active', () => {
  const s = store()
  // A(s1)先入库;B(s2)同 (s,p) 不同 o、分数更高,压制 A
  s.applyWrite(write('npm', '包管理用 npm', contribution('s1', 1)))
  const a = s.get('npm')
  assert.ok(a !== null)
  s.applyWrite(
    write('pnpm', '包管理改用 pnpm', contribution('s2', 1, 5), { supersedes: ['npm'] }),
  )
  assert.equal(s.get('npm')?.status, 'superseded', '分数压制 → 状态翻转')

  // 撤销 B 的来源会话:B 证据清空 → revoked;A 的压制者全部失效 → 恢复 active
  const record = s.revoke({ sessionId: 's2' })
  assert.deepEqual(record.affected.sort(), ['pnpm'])
  assert.equal(s.get('pnpm')?.status, 'revoked')
  assert.equal(s.get('npm')?.status, 'active', 'supersession 链自愈')
  assert.equal(s.get('npm')?.supersedes.length, 0)

  // 撤销后 rebuild 仍一致(撤销也是日志记录)
  const before = JSON.stringify(s.list())
  s.rebuild()
  assert.equal(JSON.stringify(s.list()), before)
})

test('撤销:单 seq 撤销只移除该条贡献', () => {
  const s = store()
  s.applyWrite(write('conv', '统计至少 3 seeds', contribution('s1', 1)))
  s.applyWrite(write('conv', '统计至少 3 seeds', contribution('s1', 2, 3)))
  s.revoke({ sessionId: 's1', seq: 2 })
  const a = s.get('conv')
  assert.ok(a !== null)
  assert.equal(a.evidence.length, 1)
  assert.equal(a.evidence[0]?.ref.seq, 1)
  assert.equal(a.status, 'active', '仍有证据,不撤销')
})

test('矛盾链:contradicts 双向链接,双方都保留', () => {
  const s = store()
  s.applyWrite(write('rule-a', '约定 A:始终如此', contribution('s1', 1)))
  s.applyWrite(write('rule-b', '约定 B:与 A 冲突的新说法', contribution('s2', 1, 4), { contradicts: ['rule-a'] }))
  assert.equal(s.get('rule-a')?.status, 'active', '矛盾不覆盖')
  assert.equal(s.get('rule-b')?.status, 'active')
  assert.deepEqual(s.get('rule-a')?.contradicts, ['rule-b'], '双向链接')
  // 矛盾双方都可被召回(H1 矛盾注入场景:并排可见)
  assert.equal(s.search('冲突', 10)[0]?.id, 'rule-b')
})

test('naive 块存储:同一条 trigram 索引召回', () => {
  const s = store()
  s.appendChunk({ text: '这个仓库的测试都用 node --test 跑', ts: 1, sessionId: 's1', seq: 1 })
  s.appendChunk({ text: '预注册文档在 PREREGISTER.md', ts: 2, sessionId: 's1', seq: 2 })
  const hits = s.searchChunks('预注册', 10)
  assert.equal(hits.length, 1)
  assert.ok(hits[0]?.text.includes('PREREGISTER'))
  assert.equal(s.searchChunks('仓库', 10).length, 1, 'LIKE 回退')
})
