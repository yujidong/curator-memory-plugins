import { evidenceOccurrence, setEvidenceOccurrence } from "../model.js";
const keyOf = (entry) => JSON.stringify(entry);
const LEGACY_ALL_OCCURRENCES = -1;
export class EvidenceMask {
    legacyKeys = new Set();
    occurrenceKeys = new Map();
    store = null;
    /** 建表/旧表迁移 + 载入掩码。迁移把旧行显式记为 -1,绝不误改成只删 occurrence 0。 */
    bind(store) {
        this.store = store;
        store.db.exec(`CREATE TABLE IF NOT EXISTS evidence_mask (
      entry_key    TEXT NOT NULL,
      occurrence   INTEGER NOT NULL DEFAULT -1,
      assertion_id TEXT NOT NULL,
      session_id   TEXT,
      seq          INTEGER,
      reason       TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      PRIMARY KEY (entry_key, occurrence)
    ) STRICT`);
        const columns = store.db.prepare('PRAGMA table_info(evidence_mask)').all();
        if (!columns.some(column => column.name === 'occurrence')) {
            store.db.exec('BEGIN IMMEDIATE');
            try {
                store.db.exec('ALTER TABLE evidence_mask RENAME TO evidence_mask_legacy_v1');
                store.db.exec(`CREATE TABLE evidence_mask (
          entry_key    TEXT NOT NULL,
          occurrence   INTEGER NOT NULL DEFAULT -1,
          assertion_id TEXT NOT NULL,
          session_id   TEXT,
          seq          INTEGER,
          reason       TEXT NOT NULL,
          created_at   INTEGER NOT NULL,
          PRIMARY KEY (entry_key, occurrence)
        ) STRICT`);
                store.db.exec(`INSERT INTO evidence_mask
          (entry_key, occurrence, assertion_id, session_id, seq, reason, created_at)
          SELECT entry_key, -1, assertion_id, session_id, seq, reason, created_at FROM evidence_mask_legacy_v1`);
                store.db.exec('DROP TABLE evidence_mask_legacy_v1');
                store.db.exec('COMMIT');
            }
            catch (error) {
                store.db.exec('ROLLBACK');
                throw error;
            }
        }
        this.legacyKeys.clear();
        this.occurrenceKeys.clear();
        const rows = store.db.prepare('SELECT entry_key, occurrence FROM evidence_mask').all();
        for (const row of rows) {
            if (row.occurrence === LEGACY_ALL_OCCURRENCES)
                this.legacyKeys.add(row.entry_key);
            else {
                if (!this.occurrenceKeys.has(row.entry_key))
                    this.occurrenceKeys.set(row.entry_key, new Set());
                this.occurrenceKeys.get(row.entry_key)?.add(row.occurrence);
            }
        }
    }
    get size() {
        return this.legacyKeys.size + [...this.occurrenceKeys.values()].reduce((n, occurrences) => n + occurrences.size, 0);
    }
    /** 兼容旧调用:任一 legacy/occurrence 掩码存在即 true;内部过滤使用 isMasked 精确序号。 */
    has(entry) {
        const key = keyOf(entry);
        return this.legacyKeys.has(key) || (this.occurrenceKeys.get(key)?.size ?? 0) > 0;
    }
    isMasked(key, occurrence) {
        return this.legacyKeys.has(key) || this.occurrenceKeys.get(key)?.has(occurrence) === true;
    }
    occurrenceIndices(evidence) {
        const maxByKey = new Map();
        for (const entry of evidence) {
            const persisted = evidenceOccurrence(entry);
            if (persisted === undefined)
                continue;
            const key = keyOf(entry);
            maxByKey.set(key, Math.max(maxByKey.get(key) ?? -1, persisted));
        }
        return evidence.map(entry => {
            const persisted = evidenceOccurrence(entry);
            if (persisted !== undefined)
                return persisted;
            // 已持久化项先占位;新项从现有最大原序号之后分配,绝不在混合数组中重启为 0。
            const key = keyOf(entry);
            const occurrence = (maxByKey.get(key) ?? -1) + 1;
            maxByKey.set(key, occurrence);
            setEvidenceOccurrence(entry, occurrence);
            return occurrence;
        });
    }
    /** aggregate 接缝:同一断言内同 serialized key 的出现顺序决定 occurrence,原位收缩不变。 */
    wrapAggregate(inner) {
        return (evidence) => {
            if (this.size > 0) {
                const mut = evidence;
                const occurrences = this.occurrenceIndices(mut);
                for (let i = mut.length - 1; i >= 0; i--) {
                    if (this.isMasked(keyOf(mut[i]), occurrences[i] ?? 0))
                        mut.splice(i, 1);
                }
            }
            return inner(evidence);
        };
    }
    /** 旧 revoke_content 的整断言语义:legacy whole-key,包括历史/未来重放的全部相同项。 */
    record(assertion, reason, now) {
        for (const entry of assertion.evidence)
            this.insert(assertion, entry, LEGACY_ALL_OCCURRENCES, reason, now);
    }
    /** 非重复 evidence-key 计划的兼容路径;每项记录其实际 0-based occurrence。 */
    recordEntries(assertion, entries, reason, now) {
        for (const entry of entries) {
            const occurrences = assertion.evidence.filter(candidate => keyOf(candidate) === keyOf(entry));
            if (occurrences.length !== 1)
                throw new Error('recordEntries requires a unique serialized evidence key; use recordOccurrence');
            this.insert(assertion, entry, evidenceOccurrence(entry) ?? 0, reason, now);
        }
    }
    /** 精确重复项地址:(assertion,key,occurrence)。越界/键不符响亮拒绝。 */
    recordOccurrence(assertion, entry, occurrence, reason, now) {
        const selected = assertion.evidence.find(candidate => keyOf(candidate) === keyOf(entry) && evidenceOccurrence(candidate) === occurrence);
        if (!Number.isSafeInteger(occurrence) || occurrence < 0 || !selected) {
            throw new Error(`invalid evidence occurrence ${occurrence} for ${assertion.id}`);
        }
        this.insert(assertion, selected, occurrence, reason, now);
    }
    insert(assertion, entry, occurrence, reason, now) {
        const store = this.requireStore();
        const key = keyOf(entry);
        store.db.prepare('INSERT OR IGNORE INTO evidence_mask (entry_key, occurrence, assertion_id, session_id, seq, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(key, occurrence, assertion.id, typeof entry.ref?.sessionId === 'string' ? entry.ref.sessionId : null, Number.isInteger(entry.ref?.seq) ? entry.ref.seq : null, reason, now);
        if (occurrence === LEGACY_ALL_OCCURRENCES)
            this.legacyKeys.add(key);
        else {
            if (!this.occurrenceKeys.has(key))
                this.occurrenceKeys.set(key, new Set());
            this.occurrenceKeys.get(key)?.add(occurrence);
        }
    }
    apply(reason, now, aggregate) {
        const store = this.requireStore();
        store.db.exec('BEGIN IMMEDIATE');
        try {
            const revoked = this.applyWithinTransaction(reason, now, aggregate);
            store.db.exec('COMMIT');
            return revoked;
        }
        catch (error) {
            store.db.exec('ROLLBACK');
            throw error;
        }
    }
    /** 调用方持有事务;回滚后由调用方 bind(store) 恢复 legacy/occurrence 两套进程内索引。 */
    applyWithinTransaction(_reason, now, aggregate) {
        const store = this.requireStore();
        const revokedNow = [];
        for (const assertion of store.list()) {
            const occurrences = this.occurrenceIndices(assertion.evidence);
            const kept = assertion.evidence.filter((entry, index) => !this.isMasked(keyOf(entry), occurrences[index] ?? 0));
            if (kept.length === assertion.evidence.length)
                continue;
            // 不在 apply 中扩写 record:只有 record/recordOccurrence 已显式选择的身份才能被删除。
            store.upsert({
                ...assertion,
                evidence: kept,
                score: aggregate(kept),
                status: kept.length === 0 ? 'revoked' : assertion.status,
                updatedAt: now,
            });
            if (kept.length === 0)
                revokedNow.push(assertion.id);
        }
        if (revokedNow.length > 0 || this.size > 0) {
            let all = store.list();
            for (const assertion of all) {
                if (assertion.status !== 'superseded')
                    continue;
                const winners = all.filter(winner => winner.supersedes.includes(assertion.id));
                if (winners.length > 0 && winners.every(winner => winner.status === 'revoked')) {
                    store.upsert({ ...assertion, status: 'active' });
                    all = store.list();
                }
            }
            for (const assertion of store.list()) {
                if (revokedNow.includes(assertion.id)) {
                    if (assertion.supersedes.length > 0)
                        store.upsert({ ...assertion, supersedes: [] });
                    continue;
                }
                if (revokedNow.some(id => assertion.contradicts.includes(id))) {
                    store.upsert({ ...assertion, contradicts: assertion.contradicts.filter(id => !revokedNow.includes(id)) });
                }
            }
        }
        return revokedNow;
    }
    records() {
        if (this.store === null)
            return [];
        return this.store.db
            .prepare('SELECT assertion_id, session_id, seq, occurrence, reason, created_at FROM evidence_mask ORDER BY created_at, entry_key, occurrence')
            .all();
    }
    requireStore() {
        if (this.store === null)
            throw new Error('EvidenceMask.bind(store) 必须先于使用');
        return this.store;
    }
}
