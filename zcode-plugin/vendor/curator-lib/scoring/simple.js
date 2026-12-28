import { recencyWeight } from "./llr.js";
export class SimpleScorer {
    name = 'simple';
    opts;
    constructor(opts) {
        this.opts = opts;
    }
    async observe(_evidence, _assertion) {
        // 朴素语义:不判一致性,每条证据同权支持
        return { lambda: 1, pi: 1, obs: 1 };
    }
    aggregate(evidence) {
        const now = this.opts.now ? this.opts.now() : Date.now();
        return evidence.reduce((acc, e) => acc + recencyWeight(now - e.ts, this.opts.recencyHalfLifeMs), 0);
    }
}
