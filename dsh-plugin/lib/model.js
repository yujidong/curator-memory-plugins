// curator 数据模型(架构 §3)。纯类型,无运行时依赖。
/**
 * v0.6.2 稳定 occurrence 元数据。Symbol 不可枚举,故 JSON.stringify(entry) 与旧 key/日志不变;
 * SqliteCuratorStore 用 evidence_occurrences 侧表在读取、合并和重放后恢复它。
 */
export const EVIDENCE_OCCURRENCE = Symbol('curator.evidence-occurrence');
export function setEvidenceOccurrence(entry, occurrence) {
    Object.defineProperty(entry, EVIDENCE_OCCURRENCE, {
        value: occurrence, enumerable: false, writable: false, configurable: true,
    });
    return entry;
}
export function evidenceOccurrence(entry) {
    const value = entry[EVIDENCE_OCCURRENCE];
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
/**
 * F11(2026-10-26):谓词基数判定——列表项支持精确名与前缀通配(如 'HAS_*')。
 * **A8(2026-11-06):缺省翻转**——生产证据(8+ 例:TEAM_MEMBER/PROPOSED/STATUS/
 * MILESTONE_DONE…全为叙事可加被误压,同期值谓词合法命中为零)证明开放词表下
 * "未声明即函数"不可行。新语义:**未声明谓词默认可加(永不压制),仅函数白名单
 * (USES_、PORT、VERSION、RUNS_ON 等值谓词)允许新值取代旧值**。
 * functionalPredicates === undefined = 全部按函数处理(冻结基准臂原始语义保留,
 * 适配器自带 deps 不受生产白名单影响)。
 */
export function isFunctionalPredicate(p, functionalPredicates) {
    if (functionalPredicates === undefined)
        return true;
    return functionalPredicates.some((e) => (e.endsWith('*') ? p.startsWith(e.slice(0, -1)) : e === p));
}
