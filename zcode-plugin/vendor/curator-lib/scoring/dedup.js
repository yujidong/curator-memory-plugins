/** 每条证据的去重权重(off 恒 1) */
export function dedupeWeights(evidence, mode) {
    if (mode === 'off')
        return evidence.map(() => 1);
    const firstIdx = new Map();
    const counts = new Map();
    evidence.forEach((e, i) => {
        const key = e.ref.sessionId;
        if (!firstIdx.has(key))
            firstIdx.set(key, i);
        counts.set(key, (counts.get(key) ?? 0) + 1);
    });
    return evidence.map((e, i) => {
        const key = e.ref.sessionId;
        if (firstIdx.get(key) !== i)
            return mode === 'first-only' ? 0 : 1 / (counts.get(key) ?? 1);
        return 1;
    });
}
/** 装饰任意 ScorerBackend:aggregate 应用同源去重权重;observe 透传(证据照记,账本不删) */
export function wrapDedup(scorer, mode) {
    if (mode === 'off')
        return scorer;
    return new Proxy(scorer, {
        get(target, prop, receiver) {
            if (prop === 'aggregate') {
                return (evidence) => {
                    const weights = dedupeWeights(evidence, mode);
                    return evidence.reduce((acc, e, i) => acc + weights[i] * target.aggregate([e]), 0);
                };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}
