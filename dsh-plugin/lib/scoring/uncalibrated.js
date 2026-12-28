import { aggregateContributions, fuseChannels, fuseSignals } from "./llr.js";
import { RP_META_HYPOTHESES } from "./llr-scorer.js";
export class UncalibratedLLRScorer {
    name = 'llr-uncalibrated';
    nli;
    o;
    constructor(nli, opts) {
        this.nli = nli;
        this.o = { slope: 10, ...opts };
    }
    async observe(evidence, assertion) {
        const target = assertion ?? candidateOf(evidence);
        if (target === null)
            throw new Error('UncalibratedLLRScorer.observe: 无断言上下文');
        const rp = this.o.rpHypotheses ?? RP_META_HYPOTHESES;
        const neighbors = evidence.neighbors ?? [];
        const probs = await this.nli.probs(evidence.text, [
            target.text,
            ...neighbors.map((a) => a.text),
            ...rp.map((h) => h.text),
        ]);
        const slope = this.o.slope ?? 10;
        const obs = this.obsOf(probs[0]);
        const selfLambda = this.clip(slope * (obs - 0.5));
        const attacks = neighbors.map((a, i) => ({
            lambda: this.clip(slope * (0.5 - this.obsOf(probs[1 + i]))), // 攻击方向:obs 低 → 正
            pi: 1,
        }));
        const vp = fuseSignals(attacks, this.o.topK);
        let rpScore = 0;
        const meta = probs.slice(1 + neighbors.length);
        for (let j = 0; j < meta.length && j < rp.length; j++) {
            rpScore += rp[j].rigidity * (meta[j].entail - meta[j].contradict);
        }
        const fusion = fuseChannels(vp, rpScore, this.o);
        return {
            lambda: selfLambda,
            pi: 1,
            obs,
            ...(fusion > this.o.contradictionThreshold ? { contradicts: true } : {}),
        };
    }
    aggregate(evidence) {
        return aggregateContributions([...evidence], {
            halfLifeMs: this.o.halfLifeMs,
            now: this.o.now ? this.o.now() : undefined,
        });
    }
    obsOf(p) {
        return this.o.obsKind === 'diff' ? p.entail - p.contradict : p.entail;
    }
    clip(x) {
        return Math.max(-this.o.clip, Math.min(this.o.clip, x));
    }
}
function candidateOf(evidence) {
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
