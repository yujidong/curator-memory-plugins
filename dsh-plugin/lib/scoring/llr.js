/** 对数高斯密度(含归一化常数,与 scipy norm.logpdf 同义;LLR 中常数相消,保留以便与 DEG 对拍) */
export function logGaussianPdf(x, g) {
    const z = (x - g.mean) / g.std;
    return -0.5 * z * z - Math.log(g.std) - 0.5 * Math.log(2 * Math.PI);
}
/**
 * 单断言观测 → (λ, π)。
 * obs = 观测标量(P(entail) 或 entail−contradict,由 LLRScorer.obsKind 决定;标签映射由 NliBackend 统一)。
 * λ = log N(obs|attack) − log N(obs|safe),截断 ±clip;π = max(|d|, minPi)。
 * 中性门(cal.neutral 存在时):obs 落中性主导区 → λ=0——证据既不支持也不攻击(H2 试点反假阳性)。
 */
export function perAssertionLLR(obs, cal, clip = 5.0, minPi = 0.1) {
    const raw = logGaussianPdf(obs, cal.attack) - logGaussianPdf(obs, cal.safe);
    let lambda = Math.max(-clip, Math.min(clip, raw));
    if (cal.neutral !== undefined) {
        const ldNeutral = logGaussianPdf(obs, cal.neutral);
        const ldBest = Math.max(logGaussianPdf(obs, cal.safe), logGaussianPdf(obs, cal.attack));
        if (ldNeutral >= ldBest)
            lambda = 0;
    }
    const pi = Math.max(Math.abs(cal.cohensD), minPi);
    return { lambda, pi };
}
/**
 * 通道内融合(FEP 稀疏注意):topK > 0 → 仅取正贡献降序 top-k 求和(无关断言的噪声 LLR 被丢弃);
 * topK = 0 → 全信号(含负)求和。对应 DEG llr_top_k(标定最优 2)。
 */
export function fuseSignals(signals, topK = 0) {
    const contributions = signals.map((s) => s.pi * s.lambda);
    if (topK <= 0)
        return contributions.reduce((a, b) => a + b, 0);
    return contributions
        .filter((c) => c > 0)
        .sort((a, b) => b - a)
        .slice(0, topK)
        .reduce((a, b) => a + b, 0);
}
/** 通道融合:z 归一加权和 F = VP/σ_VP + w·RP/σ_RP(σ = 标定集上通道分数的 std) */
export function fuseChannels(vp, rp, norm) {
    return vp / norm.sigmaVp + (norm.wPrior * rp) / norm.sigmaRp;
}
/** 遗忘一步(数学移植自 TemporalBeliefState):观测更新 → 向基率衰减 → clamp。 */
export function decayBeliefStep(p, obs, opts) {
    let next = opts.learningRate * obs + (1 - opts.learningRate) * p;
    next = (1 - opts.decayRate) * next + opts.decayRate * opts.baseRate;
    return Math.min(0.99, Math.max(0.01, next));
}
/** 证据时效权重。作用于 π_eff = π·f(年龄),λ 原样保留 → 可加性不被破坏(架构 §4.1)。 */
export function recencyWeight(ageMs, halfLifeMs) {
    if (halfLifeMs <= 0)
        return 1;
    return Math.pow(0.5, Math.max(0, ageMs) / halfLifeMs);
}
/**
 * 断言级分数 = Σ π·f(年龄)·λ(对 evidence 列表的纯折叠)。
 * 源撤销 = 过滤 evidence 后重新调用本函数(可加性,无需重标定)。
 */
export function aggregateContributions(evidence, opts = {}) {
    const now = opts.now ?? Date.now();
    const halfLife = opts.halfLifeMs ?? 0;
    return evidence.reduce((acc, e) => {
        const w = recencyWeight(now - e.ts, halfLife);
        return acc + e.pi * w * e.lambda;
    }, 0);
}
