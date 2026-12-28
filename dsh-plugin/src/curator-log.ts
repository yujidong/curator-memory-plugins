// curator 自有事件溯源日志的记录类型(v1.1 转向,见 ARCHITECTURE §2 写入行与 DEVIATIONS)。
// 背景:dsh @47f9438 的 Session.append 无法给仓库外事件标 ignorable,持久化读取会拒绝
// 含未知事件类型的日志(coordinator.ts:1063);且 session-query 的 extractSessionEventText
// 对未知事件类型返回空串——自定义事件既不能安全入会话日志,也不会被 FTS 索引。
// 因此 curator 的 write/revoke 记录进自有 sqlite 事件日志(append-only,可重放),
// 会话日志仍是 provenance 的指向目标((sessionId, seq) 引用),注入走已知事件
// (agent/pre-step 尾部 user/message,source.kind='plugin')。
import type { AssertionCore, EvidenceContribution, ProvenanceRef, ScoringEngine } from './model.ts'

/** 断言入库记录(append-only) */
export interface CuratorWriteRecord {
  kind: 'write'
  ts: number
  assertion: { id: string; core: AssertionCore; text: string }
  /** 本次证据贡献(含 provenance ref;provenance.enabled=false 时 ref 为占位) */
  contribution: EvidenceContribution
  provenance: ProvenanceRef[]
  extraction: { extractor: string; confidence: number }
  score: { engine: ScoringEngine; value: number }
  /** 本证据判定为矛盾的既有断言 id(双保留 + contradicts 链) */
  contradicts?: string[]
  /** 本断言按分数压制的既有断言 id(supersedes 链) */
  supersedes?: string[]
}

/** 源撤销记录(append-only) */
export interface CuratorRevokeRecord {
  kind: 'revoke'
  ts: number
  /** seq 省略 = 撤销整个会话的全部贡献 */
  target: { sessionId: string; seq?: number }
  /** 受影响断言 id(应用时计算并留痕) */
  affected: string[]
}

/**
 * 内容墓碑记录(append-only,迭代 6 治理原语)。删除是策略:
 * 内容命中删除请求后,重提不得复活。key 派生见 governance/tombstone.ts;
 * rebuild() 重放本记录(fold 一致性:墓碑与 write/revoke 同一事件流)。
 */
export interface CuratorTombstoneRecord {
  kind: 'tombstone'
  ts: number
  /** content-matching key(tri:/lit:/tok: 前缀,见 governance/tombstone.ts) */
  key: string
  /** 策略出处(如 'gatemem-deletion:<turn>' 或 'manual:<note>') */
  reason: string
}

/**
 * 内容墓碑解除记录(append-only,迭代 7 治理原语)。删除是策略,而策略可撤销:
 * 授权方后来的声明可以重新授权已删除的内容(re-authorize)。keys 为应用时点
 * 实际移除的墓碑 key 列表(物化后入日志——matchFn 不可序列化,fold 重放确定性);
 * rebuild() 按序重放:tombstone → 之后(按日志序)untombstone 移除 → 再之后的
 * tombstone 重新生效,重提按时间线恢复可摄取。
 */
export interface CuratorUntombstoneRecord {
  kind: 'untombstone'
  ts: number
  /** 本次实际移除的 content keys(应用时点物化;空移除不产生记录) */
  keys: string[]
  /** 策略出处(如 'reauthorize:<turn>' 或 'manual:<note>') */
  reason: string
}

export type CuratorLogRecord =
  | CuratorWriteRecord
  | CuratorRevokeRecord
  | CuratorTombstoneRecord
  | CuratorUntombstoneRecord
