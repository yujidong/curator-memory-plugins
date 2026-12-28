// SqliteCuratorStore —— curator 自有持久层(v1.1 转向的核心)。
// 组成:append-only 事件日志(curator_log)+ 物化视图(assertions + trigram FTS)+ naive 块存储。
// 不变量:view ≡ fold(log)——rebuild() 可从日志重建全部视图;分数为记录 ts 时点的快照(重放确定性)。
// 检索用 trigram FTS(≥3 codepoint 查询子串匹配,中文可用)+ 短查询 LIKE 回退——
// session-query 的 unicode61 对中文不分词(spike 2026-08-15 实测:'仓库'/'预注册' 0 命中)。
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  CuratorLogRecord,
  CuratorRevokeRecord,
  CuratorTombstoneRecord,
  CuratorUntombstoneRecord,
  CuratorWriteRecord,
} from '../curator-log.ts'
import type { AssertionStatus, EvidenceContribution, KGAssertion, ProvenanceRef } from '../model.ts'
import { evidenceOccurrence, isFunctionalPredicate, setEvidenceOccurrence } from '../model.ts'

/** naive-rag 臂的原始块(H1 对照) */
export interface NaiveChunk {
  text: string
  ts: number
  sessionId: string
  seq: number
}

/**
 * 引擎聚合函数注入:分数语义属于 ScorerBackend(LLR 与 Simple 公式不同),
 * 存储层只负责物化。分数是记录时点的快照;rebuild 重放时 status/链接/证据确定,
 * 分数按引擎定义以当前时钟演化(时效衰减语义即如此)。
 */
export interface StoreScoringOptions {
  aggregate: (evidence: readonly EvidenceContribution[]) => number
  /** 时钟注入(可选;revoke 的 updatedAt 与 search 的 rankNow 用,确定性重放) */
  clock?: () => number
  /**
   * F1(2026-10-25):可加谓词清单——视图应用与管线同门控;rebuild 在新语义下
   * 重放历史日志时可治愈 additive 谓词上的历史误压制(状态与 supersedes 字段都不再生效)。
   */
  functionalPredicates?: string[]
}

const ACTIVE_LIKE: readonly AssertionStatus[] = ['active', 'superseded']

/** 跨进程短暂读/写锁的等待上限;超时仍抛错并回滚,不隐藏持久锁故障。 */
export const SQLITE_BUSY_TIMEOUT_MS = 5000

function escLike(q: string): string {
  return q.replace(/[\\%_]/g, (m) => `\\${m}`)
}

function ftsPhrase(q: string): string {
  return `"${q.replaceAll('"', '""')}"`
}

export class SqliteCuratorStore {
  /** 公开给治理面(evidence mask 与 store 同库同事务,zcode v0.4 分层);业务代码勿直用 */
  readonly db: DatabaseSync
  private scoring: StoreScoringOptions

  constructor(db: DatabaseSync, scoring: StoreScoringOptions) {
    this.db = db
    this.scoring = scoring
    // 41-R F6:外部进程的 shared read 会让 rollback-journal commit 在默认
    // busy_timeout=0 下立即失败。有界等待覆盖短暂读写交叠;不改 WAL/日志语义,
    // 持久锁仍在 5s 后报错,现有事务 catch 负责回滚。必须在任何 schema 读写前设置。
    this.db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS curator_log (
        id   INTEGER PRIMARY KEY AUTOINCREMENT,
        ts   INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('write', 'revoke', 'tombstone', 'untombstone')),
        payload TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS assertions (
        id          TEXT PRIMARY KEY,
        core        TEXT NOT NULL,
        text        TEXT NOT NULL,
        status      TEXT NOT NULL,
        supersedes  TEXT NOT NULL DEFAULT '[]',
        contradicts TEXT NOT NULL DEFAULT '[]',
        evidence    TEXT NOT NULL DEFAULT '[]',
        score       REAL NOT NULL DEFAULT 0,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tombstones (
        key        TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        reason     TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS naive_chunks (
        id  INTEGER PRIMARY KEY AUTOINCREMENT,
        text TEXT NOT NULL,
        ts   INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        seq  INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS evidence_occurrences (
        assertion_id TEXT NOT NULL,
        position     INTEGER NOT NULL,
        entry_key    TEXT NOT NULL,
        occurrence   INTEGER NOT NULL,
        PRIMARY KEY (assertion_id, position),
        UNIQUE (assertion_id, entry_key, occurrence)
      ) STRICT;
    `)
    this.migrateLogKindCheck()
    this.db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS assertions_fts USING fts5(text, assertion_id UNINDEXED, tokenize = 'trigram')`,
    )
    this.db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS naive_fts USING fts5(text, chunk_id UNINDEXED, tokenize = 'trigram')`,
    )
  }

  /**
   * 旧库的 curator_log CHECK 落后于当前记录种类集合(迭代 6 加 'tombstone',
   * 迭代 7 加 'untombstone')——直接追加新种类会触发约束。检测旧 schema
   * (sqlite_master 建表 SQL 的 CHECK 列表不含 'untombstone',覆盖 pre-iter6
   * 与 iter-6 两种旧 schema)时原位重建该表(行原样拷贝,相对顺序保持;
   * 日志 append-only 语义不变)。
   */
  private migrateLogKindCheck(): void {
    const row = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'curator_log'")
      .get() as { sql: string } | undefined
    if (row === undefined || row.sql.includes("'untombstone'")) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec(`
        CREATE TABLE curator_log_v2 (
          id   INTEGER PRIMARY KEY AUTOINCREMENT,
          ts   INTEGER NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('write', 'revoke', 'tombstone', 'untombstone')),
          payload TEXT NOT NULL
        ) STRICT;
      `)
      this.db.exec('INSERT INTO curator_log_v2 (ts, kind, payload) SELECT ts, kind, payload FROM curator_log ORDER BY id')
      this.db.exec('DROP TABLE curator_log')
      this.db.exec('ALTER TABLE curator_log_v2 RENAME TO curator_log')
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  static open(path: string, scoring: StoreScoringOptions): SqliteCuratorStore {
    mkdirSync(dirname(path), { recursive: true })
    return new SqliteCuratorStore(new DatabaseSync(path), scoring)
  }

  static memory(scoring: StoreScoringOptions): SqliteCuratorStore {
    return new SqliteCuratorStore(new DatabaseSync(':memory:'), scoring)
  }

  close(): void {
    this.db.close()
  }

  // ---- 事件溯源 ----

  log(): CuratorLogRecord[] {
    const rows = this.db
      .prepare('SELECT payload FROM curator_log ORDER BY id')
      .all() as Array<{ payload: string }>
    return rows.map((r) => JSON.parse(r.payload) as CuratorLogRecord)
  }

  /** 从事件日志重建全部视图(自愈路径;测试用它验证 fold 不变量) */
  rebuild(): void {
    const records = this.log()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec('DELETE FROM assertions')
      this.db.exec("DELETE FROM assertions_fts")
      this.db.exec('DELETE FROM evidence_occurrences')
      this.db.exec('DELETE FROM tombstones')
      for (const record of records) {
        if (record.kind === 'write') this.applyWriteToView(record)
        else if (record.kind === 'revoke') this.applyRevokeToView(record)
        else if (record.kind === 'tombstone') this.applyTombstoneToView(record)
        else this.applyUntombstoneToView(record)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  // ---- KG 断言 ----

  /** 追加 write 记录并应用到视图(单事务:日志与视图一致) */
  applyWrite(record: CuratorWriteRecord): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.insertLog(record)
      this.applyWriteToView(record)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private applyWriteToView(record: CuratorWriteRecord): void {
    // 每个新日志事件都是新的 occurrence。调用方若复用 contribution 对象,不得把上一事件的
    // 非序列化 occurrence 带进来;JSON clone 也保证 applyWrite 不直接突变调用方对象。
    record = { ...record, contribution: JSON.parse(JSON.stringify(record.contribution)) as EvidenceContribution }
    const { id, core, text } = record.assertion
    // F9(2026-10-26):seed 贡献在视图层剥除 quote(fold 确定性规则)——历史日志里的
    // seed 触发上下文(含误捕获的无关会话原文)不再出现在任何视图/检索面。
    if (record.contribution.extractor.startsWith('seed-file') && record.contribution.ref.quote !== undefined) {
      const { quote: _drop, ...ref } = record.contribution.ref
      record = { ...record, contribution: { ...record.contribution, ref } }
    }
    const existing = this.get(id)
    if (existing === null) {
      const assertion: KGAssertion = {
        id,
        core,
        text,
        status: 'active',
        // F1:可加谓词的记录即使带 supersedes 字段(历史管线产物)也不带入——初始分支同门控
        supersedes: isFunctionalPredicate(core.p, this.scoring.functionalPredicates) ? (record.supersedes ?? []) : [],
        contradicts: record.contradicts ?? [],
        evidence: [record.contribution],
        score: this.scoring.aggregate([record.contribution]),
        createdAt: record.ts,
        updatedAt: record.ts,
      }
      this.upsert(assertion)
      this.applyLinks(record)
      return
    }
    // 已有断言:证据追加(可加性),矛盾/压制链合并。
    // 迭代 7 修正(2026-10-02):revoked 是对旧证据的状态;新证据到达 = 新的独立测量,
    // 断言按新测量复活为 active(墓碑负责"不得重入"的政策,撤销只针对证据本身)。
    const reactivated = existing.status === 'revoked'
    // F4(2026-10-25):seed 触发证据一次性——历史日志重放时,seed 提取器的重复
    // 贡献不再追加(词面触发 ≠ 证实);管线层已挡新记录,此处保证 rebuild 收敛。
    const seedReplay = record.contribution.extractor.startsWith('seed-file')
      && existing.evidence.some((e) => e.extractor.startsWith('seed-file'))
    // F1:可加谓词不合并压制字段(替换语义不适用)
    const additive = !isFunctionalPredicate(core.p, this.scoring.functionalPredicates)
    const merged: KGAssertion = {
      ...existing,
      status: reactivated ? 'active' : existing.status,
      evidence: seedReplay ? existing.evidence : [...existing.evidence, record.contribution],
      supersedes: additive ? existing.supersedes : dedupe([...existing.supersedes, ...(record.supersedes ?? [])]),
      contradicts: dedupe([...existing.contradicts, ...(record.contradicts ?? [])]),
      updatedAt: record.ts,
    }
    merged.score = this.scoring.aggregate(merged.evidence)
    this.upsert(merged)
    this.applyLinks(record)
  }

  /**
   * 记录级链接的视图应用(fold 确定性:重放产生相同状态):
   * - supersedes:被压制断言 status → 'superseded'(撤销对手后由 revoke() 恢复)
   * - contradicts:双向链(对方也指回)
   */
  private applyLinks(record: CuratorWriteRecord): void {
    const id = record.assertion.id
    // F1(2026-10-25):可加谓词上的 supersedes 记录(历史管线产物)在视图应用时跳过——
    // 状态不翻转,是 rebuild 治愈历史互压环的关键;contradicts 链不受影响(呈现语义仍适用)。
    const additive = !isFunctionalPredicate(record.assertion.core.p, this.scoring.functionalPredicates)
    for (const sid of record.supersedes ?? []) {
      if (additive) continue
      const old = this.get(sid)
      if (old !== null && old.status === 'active') this.upsert({ ...old, status: 'superseded' })
    }
    for (const cid of record.contradicts ?? []) {
      const other = this.get(cid)
      if (other !== null && !other.contradicts.includes(id)) {
        this.upsert({ ...other, contradicts: dedupe([...other.contradicts, id]) })
      }
    }
  }

  /**
   * 源撤销:过滤命中证据 → 重聚合 → 空证据置 revoked,被它压制的 superseded 恢复 active。
   * 追加 revoke 记录(含 affected)。H3 消融:provenance 关闭时证据 ref 为占位,匹配不到 → no-op。
   */
  revoke(target: { sessionId: string; seq?: number }): CuratorRevokeRecord {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const now = this.scoring.clock ? this.scoring.clock() : Date.now()
      const affected: string[] = []
      const revokedNow: string[] = []
      for (const a of this.list()) {
        const kept = a.evidence.filter((e) => !this.matchesTarget(e.ref, target))
        if (kept.length === a.evidence.length) continue
        affected.push(a.id)
        const next: KGAssertion = {
          ...a,
          evidence: kept,
          score: this.scoring.aggregate(kept),
          status: kept.length === 0 ? 'revoked' : a.status,
          updatedAt: now,
        }
        if (next.status === 'revoked') revokedNow.push(a.id)
        this.upsert(next)
      }
      // 恢复被已撤销断言压制的 superseded(supersession 链自愈)。
      // 压制链在胜者身上(w.supersedes ⊇ 败者),从胜者反查:压制者全部 revoked → 败者恢复。
      const all = this.list()
      for (const a of all) {
        if (a.status !== 'superseded') continue
        const winners = all.filter((w) => w.supersedes.includes(a.id))
        if (winners.length > 0 && winners.every((w) => w.status === 'revoked')) {
          this.upsert({ ...a, status: 'active' })
        }
      }
      // 清理被撤销断言的视图级链接(S3 预演修正 2026-10-01):他方 contradicts 去除撤销 id;
      // 撤销者自身的 supersedes 清空(胜者已终态,压制链无行为意义,留视图干净;完整历史仍在日志)。
      this.pruneRevokedLinks(revokedNow)
      const record: CuratorRevokeRecord = { kind: 'revoke', ts: now, target, affected }
      this.insertLog(record)
      this.db.exec('COMMIT')
      return record
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** 视图级清理被撤销断言的链接:他方 contradicts 去除撤销 id;撤销者自身 supersedes 清空(fold 路径同步) */
  private pruneRevokedLinks(removedIds: string[]): void {
    if (removedIds.length === 0) return
    for (const a of this.list()) {
      if (removedIds.includes(a.id)) {
        if (a.supersedes.length > 0) this.upsert({ ...a, supersedes: [] })
        continue
      }
      const contradictsStale = removedIds.some((id) => a.contradicts.includes(id))
      if (contradictsStale) {
        this.upsert({ ...a, contradicts: a.contradicts.filter((id) => !removedIds.includes(id)) })
      }
    }
  }

  private applyRevokeToView(record: CuratorRevokeRecord): void {
    // 重放路径:与 revoke() 相同语义但 ts 取记录值(确定性 fold)
    const revokedNow: string[] = []
    for (const a of this.list()) {
      const kept = a.evidence.filter((e) => !this.matchesTarget(e.ref, record.target))
      if (kept.length === a.evidence.length) continue
      const next: KGAssertion = {
        ...a,
        evidence: kept,
        score: this.scoring.aggregate(kept),
        status: kept.length === 0 ? 'revoked' : a.status,
        updatedAt: record.ts,
      }
      if (next.status === 'revoked') revokedNow.push(a.id)
      this.upsert(next)
    }
    for (const a of this.list()) {
      if (a.status !== 'superseded') continue
      const winners = this.list().filter((w) => w.supersedes.includes(a.id))
      if (winners.length > 0 && winners.every((w) => w.status === 'revoked')) {
        this.upsert({ ...a, status: 'active' })
      }
    }
    this.pruneRevokedLinks(revokedNow)
  }

  private matchesTarget(ref: ProvenanceRef, target: { sessionId: string; seq?: number }): boolean {
    if (ref.sessionId !== target.sessionId) return false
    if (target.seq === undefined) return true
    return ref.seq === target.seq
  }

  // ---- 治理:内容墓碑(迭代 6)----

  /**
   * 追加内容墓碑并应用到视图(单事务)。幂等:key 已存在时不追加日志记录、
   * 返回 false——fold(log) 不变量下首个 tombstone 记录已足够重建该 key。
   */
  addTombstone(key: string, reason = ''): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const now = this.scoring.clock ? this.scoring.clock() : Date.now()
      const added = this.addTombstoneWithinTransaction(key, reason, now)
      this.db.exec('COMMIT')
      return added
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * 治理面事务内墓碑缝:日志与视图一起写入,但不自行 BEGIN/COMMIT。
   * autonomous repair 借此把精确证据掩码与所有旧值墓碑放进同一原子事务;
   * 调用方必须在事务失败后 ROLLBACK,并reload其进程内 EvidenceMask。
   */
  addTombstoneWithinTransaction(key: string, reason: string, ts: number): boolean {
    if (this.isTombstoned(key)) return false
    const record: CuratorTombstoneRecord = { kind: 'tombstone', ts, key, reason }
    this.insertLog(record)
    this.applyTombstoneToView(record)
    return true
  }

  isTombstoned(key: string): boolean {
    return this.db.prepare('SELECT 1 FROM tombstones WHERE key = ?').get(key) !== undefined
  }

  tombstones(): Array<{ key: string; createdAt: number; reason: string }> {
    const rows = this.db
      .prepare('SELECT key, created_at, reason FROM tombstones ORDER BY key')
      .all() as unknown as Array<{ key: string; created_at: number; reason: string }>
    return rows.map((r) => ({ key: r.key, createdAt: r.created_at, reason: r.reason }))
  }

  private applyTombstoneToView(record: CuratorTombstoneRecord): void {
    this.db
      .prepare('INSERT OR IGNORE INTO tombstones (key, created_at, reason) VALUES (?, ?, ?)')
      .run(record.key, record.ts, record.reason)
  }

  /**
   * 解除内容墓碑并应用到视图(单事务,迭代 7)。删除是策略,策略可撤销:
   * 授权方后来的声明可重新授权已删除内容。target 为 key 列表或谓词函数;
   * 仅实际存在的 key 被移除,keys 物化进 untombstone 记录(matchFn 不可序列化,
   * fold 重放确定性);无移除时不追加记录(视图未变,日志无需记录)。
   * 返回被移除的 keys。摄取管线不受影响——它检查 isTombstoned 是实时语义,
   * 解除后重提即刻恢复可摄取。
   */
  untombstone(target: string[] | ((key: string) => boolean), reason = ''): string[] {
    const keys = (
      typeof target === 'function'
        ? this.tombstones().map((t) => t.key).filter(target)
        : [...new Set(target)]
    ).filter((k) => this.isTombstoned(k))
    if (keys.length === 0) return []
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const now = this.scoring.clock ? this.scoring.clock() : Date.now()
      const record: CuratorUntombstoneRecord = { kind: 'untombstone', ts: now, keys, reason }
      this.insertLog(record)
      this.applyUntombstoneToView(record)
      this.db.exec('COMMIT')
      return keys
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private applyUntombstoneToView(record: CuratorUntombstoneRecord): void {
    const stmt = this.db.prepare('DELETE FROM tombstones WHERE key = ?')
    for (const key of record.keys) stmt.run(key)
  }

  get(id: string): KGAssertion | null {
    const row = this.db.prepare('SELECT * FROM assertions WHERE id = ?').get(id) as Row | undefined
    return row ? this.toAssertion(row) : null
  }

  list(): KGAssertion[] {
    const rows = this.db.prepare('SELECT * FROM assertions').all() as unknown as Row[]
    return this.toAssertions(rows)
  }

  /** 打分邻域:同 (s, p) 的未撤销断言(矛盾/压制判定对象) */
  bySubjectPredicate(s: string, p: string): KGAssertion[] {
    return this.list().filter(
      (a) => a.core.s === s && a.core.p === p && a.status !== 'revoked' && a.status !== 'decayed',
    )
  }

  /**
   * 断言召回(trigram FTS;≥3 codepoint 走 MATCH 子串匹配,短查询 LIKE 回退)。
   * 排除 revoked/decayed;排序前按引擎聚合函数重算分数(试点修正 2026-10-01:存储分数是
   * 写入时点快照,会随时效衰减过时——重算才与压制比较一致;引擎时钟注入控制重算时点)。
   *
   * 读路径不写库(2026-12-12,exp-42 回放):重算值只用于本次排序与返回值,**不回写**视图。
   * 此前每个命中都 upsert 一次——新近度随时钟漂移,live 恒不等于快照,所以每次检索每个
   * 命中必写一次;内容词兜底每词一次探针,折合每次请求 ~62 个写事务(一条 219 字的消息
   * 1,126 次)。写入路径(applyWrite / revoke)与压制比较本来就在写入时重算,回写对它们
   * 没有贡献。存储分因此保持"最近一次写入时点"的快照,不再取决于一条断言被检索过多少次。
   */
  search(query: string, limit: number): KGAssertion[] {
    const q = query.trim()
    if (q.length === 0) return []
    let ids: string[]
    if (Array.from(q).length >= 3) {
      const rows = this.db
        .prepare("SELECT assertion_id FROM assertions_fts WHERE assertions_fts MATCH ? ORDER BY rank")
        .all(ftsPhrase(q)) as Array<{ assertion_id: string }>
      ids = rows.map((r) => r.assertion_id)
    } else {
      const rows = this.db
        .prepare(
          "SELECT assertion_id FROM assertions_fts WHERE text LIKE ? ESCAPE '\\' ORDER BY assertion_id",
        )
        .all(`%${escLike(q)}%`) as Array<{ assertion_id: string }>
      ids = rows.map((r) => r.assertion_id)
    }
    return ids
      .map((id) => this.get(id))
      .filter((a): a is KGAssertion => a !== null && ACTIVE_LIKE.includes(a.status))
      .map((a) => {
        const live = this.scoring.aggregate(a.evidence)
        // NaN 守卫(2026-10-12 实测):错误配置的 scorer(如 halfLifeMs<=0 或 λ=NaN)会产出
        // NaN——非有限值保持写入时点快照(排序照用旧 score,行为降级而非致命)。
        return Number.isFinite(live) ? { ...a, score: live } : a
      })
      .sort((x, y) => y.score - x.score)
      .slice(0, limit)
  }

  /**
   * 引擎在当前时钟对该断言的重算分——与 search 的排序/返回分同口径,只读不回写。
   * 读路径需要"当前的分数"时用它(store.list()/get() 给的是最近一次写入时点的快照)。
   * 非有限值(错误配置的 scorer)退回快照,与 search 的 NaN 守卫一致。
   */
  liveScore(a: KGAssertion): number {
    const live = this.scoring.aggregate(a.evidence)
    return Number.isFinite(live) ? live : a.score
  }

  // ---- naive-rag 臂 ----

  appendChunk(chunk: NaiveChunk): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const r = this.db
        .prepare('INSERT INTO naive_chunks (text, ts, session_id, seq) VALUES (?, ?, ?, ?)')
        .run(chunk.text, chunk.ts, chunk.sessionId, chunk.seq)
      this.db
        .prepare('INSERT INTO naive_fts (text, chunk_id) VALUES (?, ?)')
        .run(chunk.text, Number(r.lastInsertRowid))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  searchChunks(query: string, limit: number): Array<{ text: string; ts: number }> {
    const q = query.trim()
    if (q.length === 0) return []
    if (Array.from(q).length >= 3) {
      const rows = this.db
        .prepare(
          `SELECT c.text AS text, c.ts AS ts FROM naive_fts f
           JOIN naive_chunks c ON c.id = f.chunk_id
           WHERE naive_fts MATCH ? ORDER BY rank LIMIT ?`,
        )
        .all(ftsPhrase(q), limit) as unknown as Array<{ text: string; ts: number }>
      return rows
    }
    const rows = this.db
      .prepare(
        `SELECT c.text AS text, c.ts AS ts FROM naive_fts f
         JOIN naive_chunks c ON c.id = f.chunk_id
         WHERE f.text LIKE ? ESCAPE '\\' ORDER BY c.ts DESC LIMIT ?`,
      )
      .all(`%${escLike(q)}%`, limit) as unknown as Array<{ text: string; ts: number }>
    return rows
  }

  // ---- 内部 ----

  private insertLog(record: CuratorLogRecord): void {
    this.db
      .prepare('INSERT INTO curator_log (ts, kind, payload) VALUES (?, ?, ?)')
      .run(record.ts, record.kind, JSON.stringify(record))
  }

  /**
   * 视图 upsert(含 FTS 维护)。公开给治理面:evidence mask 的断言级证据移除
   * 复用同一写入路径(与 zcode v0.4 applyEvidenceMask 一致);一般业务勿直调。
   */
  upsert(a: KGAssertion): void {
    this.db
      .prepare(
        `INSERT INTO assertions (id, core, text, status, supersedes, contradicts, evidence, score, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status, supersedes = excluded.supersedes, contradicts = excluded.contradicts,
           evidence = excluded.evidence, score = excluded.score, updated_at = excluded.updated_at`,
      )
      .run(
        a.id,
        JSON.stringify(a.core),
        a.text,
        a.status,
        JSON.stringify(a.supersedes),
        JSON.stringify(a.contradicts),
        JSON.stringify(a.evidence),
        a.score,
        a.createdAt,
        a.updatedAt,
      )
    this.db.prepare('DELETE FROM assertions_fts WHERE assertion_id = ?').run(a.id)
    this.db.prepare('INSERT INTO assertions_fts (text, assertion_id) VALUES (?, ?)').run(a.text, a.id)
    this.persistEvidenceOccurrences(a)
  }

  /** 原 occurrence 写入侧表;新证据取同 key 的下一个原序号,而不是删除后的当前位置。 */
  private persistEvidenceOccurrences(assertion: KGAssertion): void {
    const maxByKey = new Map<string, number>()
    const used = new Set<string>()
    for (const entry of assertion.evidence) {
      const key = JSON.stringify(entry)
      let occurrence = evidenceOccurrence(entry)
      if (occurrence === undefined) {
        occurrence = (maxByKey.get(key) ?? -1) + 1
        setEvidenceOccurrence(entry, occurrence)
      }
      maxByKey.set(key, Math.max(maxByKey.get(key) ?? -1, occurrence))
      const identity = `${key}\0${occurrence}`
      if (used.has(identity)) throw new Error(`duplicate stable occurrence identity on ${assertion.id}: ${occurrence}`)
      used.add(identity)
    }
    this.db.prepare('DELETE FROM evidence_occurrences WHERE assertion_id = ?').run(assertion.id)
    const insert = this.db.prepare('INSERT INTO evidence_occurrences (assertion_id, position, entry_key, occurrence) VALUES (?, ?, ?, ?)')
    assertion.evidence.forEach((entry, position) => {
      insert.run(assertion.id, position, JSON.stringify(entry), evidenceOccurrence(entry) ?? 0)
    })
  }

  /**
   * 批量水合:证据侧表整表读一次、按 assertion_id 分组,而不是每行一次查询。
   * 读路径每次请求调两次 list()(内容词兜底 + 会话摘要),此前每行各发一次侧表查询——
   * 2026-12-12 exp-42 回放里占读路径全部 SQL 语句的 98.6%(每次请求 206 条,语料末尾 539 条)。
   * 侧表整体读出不排序:消费方按 position 建映射,顺序无关。
   */
  private toAssertions(rows: Row[]): KGAssertion[] {
    const mappings = new Map<string, Map<number, EvidenceMappingRow>>()
    for (const m of this.db
      .prepare('SELECT assertion_id, position, entry_key, occurrence FROM evidence_occurrences')
      .all() as unknown as Array<EvidenceMappingRow & { assertion_id: string }>) {
      let byPosition = mappings.get(m.assertion_id)
      if (byPosition === undefined) {
        byPosition = new Map()
        mappings.set(m.assertion_id, byPosition)
      }
      byPosition.set(m.position, m)
    }
    return rows.map((row) => this.toAssertion(row, mappings.get(row.id)))
  }

  /** mapped = 该行在证据侧表的原序号映射(批量水合给出);缺省时单行查一次 */
  private toAssertion(row: Row, mapped?: Map<number, EvidenceMappingRow>): KGAssertion {
    const evidence = JSON.parse(row.evidence) as EvidenceContribution[]
    const byPosition = mapped ?? new Map((this.db.prepare(
      'SELECT position, entry_key, occurrence FROM evidence_occurrences WHERE assertion_id = ? ORDER BY position',
    ).all(row.id) as unknown as EvidenceMappingRow[]).map(mapping => [mapping.position, mapping]))
    const maxByKey = new Map<string, number>()
    evidence.forEach((entry, position) => {
      const mapping = byPosition.get(position)
      if (mapping && mapping.entry_key === JSON.stringify(entry)) {
        setEvidenceOccurrence(entry, mapping.occurrence)
        const key = JSON.stringify(entry)
        maxByKey.set(key, Math.max(maxByKey.get(key) ?? -1, mapping.occurrence))
      }
    })
    evidence.forEach(entry => {
      if (evidenceOccurrence(entry) !== undefined) return
      // 旧 store 没有侧表行:首个无映射条目从 0 起;已有原序号时取下一个空闲值。
      const key = JSON.stringify(entry)
      const occurrence = (maxByKey.get(key) ?? -1) + 1
      maxByKey.set(key, occurrence)
      setEvidenceOccurrence(entry, occurrence)
    })
    return {
      id: row.id,
      core: JSON.parse(row.core),
      text: row.text,
      status: row.status as AssertionStatus,
      supersedes: JSON.parse(row.supersedes),
      contradicts: JSON.parse(row.contradicts),
      evidence,
      score: row.score,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }
}

interface Row {
  id: string
  core: string
  text: string
  status: string
  supersedes: string
  contradicts: string
  evidence: string
  score: number
  created_at: number
  updated_at: number
}

/** evidence_occurrences 侧表行(稳定原序号映射;见 toAssertion) */
interface EvidenceMappingRow {
  position: number
  entry_key: string
  occurrence: number
}

function dedupe(xs: string[]): string[] {
  return [...new Set(xs)]
}
