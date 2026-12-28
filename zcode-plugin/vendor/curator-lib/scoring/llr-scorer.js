import { lexContrast } from "./lex.js";
import { aggregateContributions, fuseChannels, fuseSignals, perAssertionLLR, } from "./llr.js";
/**
 * 识别通道固定元假设(架构 §4.1"新证据是过时信息/与约定冲突";变更记 DEVIATIONS)。
 * 2026-10-01 改英文默认:H2 试点实测中文元假设对英文证据全 neutral(≈0.9998)且在强矛盾上
 * 反向扣分(把 fusion 2.99 压到阈值下,挡掉一个本应触发的旗标)——元假设语言必须匹配证据语言。
 */
export const RP_META_HYPOTHESES = [
    { text: 'This statement conflicts with an existing project convention.', rigidity: 1.0 },
    { text: 'This statement is an outdated convention that has been replaced.', rigidity: 1.0 },
];
export class LLRScorer {
    name = 'llr';
    nli;
    calibration;
    opts;
    constructor(nli, calibration, opts) {
        this.nli = nli;
        this.calibration = calibration;
        this.opts = opts;
        // 迭代 2 实证(2026-10-01):obs1 上攻击类与中性类分布重合(d=0.05,同落 obs≈0),
        // 中性门会把真攻击一并拦掉(旗标 6/6→0)——中性门只在 diff 系标量下有效,硬绑定防静默失效。
        const hasNeutral = [...calibration.values()].some((c) => c.neutral !== undefined);
        const kind = opts.obsKind ?? 'entail';
        if (hasNeutral && kind !== 'diff' && kind !== 'diff-lex') {
            throw new Error("中性门(neutral 高斯)要求 obsKind='diff'|'diff-lex':obs1 下攻击/中性分布重合,门会拦截真攻击(迭代 2 实证)");
        }
    }
    async observe(evidence, assertion) {
        const target = assertion ?? candidateAsAssertion(evidence);
        if (target === null) {
            throw new Error('LLRScorer.observe: 无断言上下文(pipeline 必须传 candidate)');
        }
        const neighbors = evidence.neighbors ?? [];
        // 词汇对比的"对手":同族活跃邻居中聚合分最高者(无邻居 → obs_LEX=0,退化为 diff)
        const rival = [...neighbors].sort((x, y) => this.aggregate(y.evidence) - this.aggregate(x.evidence))[0] ??
            null;
        const famCal = this.calFor(target);
        const useLex = this.opts.obsKind === 'diff-lex';
        const wEff = famCal.lexW ?? this.opts.fusionW ?? 1;
        const lexSelf = useLex ? wEff * lexContrast(evidence.text, target.text, rival?.text ?? null) : 0;
        // 迭代 4(P4 Phase A 发现 F1 修复):rival-less 时观测退化为纯 obs2,而主标定按
        // 含对手的 obs3 拟合——紧致/词汇偏移族(如 test-runner,位移 4.50σ)的合法支持被
        // 错误打成 λ=−clip。提供 noRival 子标定(calibration v1.2)时,rival-less 的自身
        // 支持 LLR 与族级降级门都走它;缺省保持既往行为(主条目,Phase A 语义不变)。
        const selfCal = useLex && rival === null ? famCal.noRival ?? famCal : famCal;
        // 族级校准门(试点新增):弱分离族降级 simple 语义——λ=π=1、不判矛盾、obs 照记
        if (Math.abs(selfCal.cohensD) < (this.opts.minCalibrationD ?? 0)) {
            const [self] = await this.nli.probs(evidence.text, [target.text]);
            return { lambda: 1, pi: 1, obs: this.obsOf(self) + lexSelf };
        }
        const rp = this.opts.rpHypotheses ?? RP_META_HYPOTHESES;
        const hypotheses = [
            target.text,
            ...neighbors.map((a) => a.text),
            ...rp.map((h) => h.text),
        ];
        const probs = await this.nli.probs(evidence.text, hypotheses);
        // 自身支持贡献(支持为正 = DEG λ 取负);obs3 时叠加词汇对比(对手镜像:邻域以自身为 rival)
        const obs = this.obsOf(probs[0]) + lexSelf;
        const selfLLR = perAssertionLLR(obs, selfCal, this.opts.clip, this.opts.minPi);
        // 矛盾判定(DEG 方向,攻击为正)
        const attackObs = neighbors.map((a, i) => this.obsOf(probs[1 + i]) +
            (useLex ? wEff * lexContrast(evidence.text, a.text, target.text) : 0));
        const attacks = attackObs.map((o, i) => perAssertionLLR(o, this.calFor(neighbors[i]), this.opts.clip, this.opts.minPi));
        const vp = fuseSignals(attacks, this.opts.topK);
        const rpScore = recognitionChannel(probs.slice(1 + neighbors.length), rp);
        const fusion = fuseChannels(vp, rpScore, this.opts);
        if (fusion > this.opts.contradictionThreshold) {
            return {
                lambda: -selfLLR.lambda,
                pi: selfLLR.pi,
                obs,
                contradicts: true,
                // 逐邻域攻击信号(迭代 4,加性):DEG 方向 λ_k(含 clip/中性门)与邻居族 π_k、
                // 观测——证据加权降级(pipeline contradictionDemotion)消费它把同一观测作为
                // 负贡献记入被攻击断言的证据列表(同 provenance ref → 撤销同时移除两者)。
                attackSignals: neighbors.map((a, i) => ({
                    id: a.id,
                    lambda: attacks[i].lambda,
                    pi: attacks[i].pi,
                    obs: attackObs[i],
                })),
            };
        }
        return { lambda: -selfLLR.lambda, pi: selfLLR.pi, obs };
    }
    aggregate(evidence) {
        return aggregateContributions([...evidence], {
            halfLifeMs: this.opts.halfLifeMs,
            now: this.opts.now ? this.opts.now() : undefined,
        });
    }
    calFor(a) {
        const key = `${a.core.schemaId}:${a.core.s}|${a.core.p}`;
        return this.calibration.get(key) ?? this.calibration.get('*') ?? FALLBACK_CAL;
    }
    /** 观测标量提取(未显式设置 = entail,向后一致;'entail' | diff 系;diff-lex 的 lex 项在 observe 内叠加) */
    obsOf(p) {
        const kind = this.opts.obsKind ?? 'entail';
        return kind === 'entail' ? p.entail : p.entail - p.contradict;
    }
}
/** 冷启动兜底:obs≈1 → λ_support>0,obs≈0 → λ_support<0 的保守形状(P2 标定前) */
export const FALLBACK_CAL = {
    safe: { mean: 0.95, std: 0.05 },
    attack: { mean: 0.05, std: 0.05 },
    cohensD: 2.0,
    rigidity: 1,
};
function recognitionChannel(metaProbs, rp) {
    let score = 0;
    for (let j = 0; j < metaProbs.length && j < rp.length; j++) {
        score += rp[j].rigidity * (metaProbs[j].entail - metaProbs[j].contradict);
    }
    return score;
}
/** EvidenceInput.candidate → 最小 KGAssertion 形状(只用于 NLI premise/hypothesis 与标定 key) */
function candidateAsAssertion(evidence) {
    const c = evidence.candidate;
    if (!c)
        return null;
    return {
        id: c.id,
        core: { s: c.s, p: c.p, o: c.o, schemaId: c.schemaId },
        text: c.text,
        status: 'active',
        supersedes: [],
        contradicts: [],
        evidence: [],
        score: 0,
        createdAt: 0,
        updatedAt: 0,
    };
}
