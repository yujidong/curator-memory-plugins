import { toNliProbs } from "./nli.js";
export class SidecarNliBackend {
    modelId;
    opts;
    labelIndex = null;
    constructor(modelId, opts) {
        this.modelId = modelId;
        this.opts = { timeoutMs: 30_000, fetchImpl: fetch, ...opts };
    }
    async probs(premise, hypotheses) {
        const res = await this.post('/probs', { premise, hypotheses });
        const body = res;
        this.labelIndex = body.labelIndex;
        return body.probs.map((raw) => toNliProbs(raw, body.labelIndex));
    }
    /** 启动健康检查(装配层用;失败早暴露)。GET /health。 */
    async health() {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs);
        try {
            const res = await this.opts.fetchImpl(`${this.opts.baseUrl}/health`, { signal: ctrl.signal });
            if (!res.ok)
                throw new Error(`sidecar /health -> HTTP ${res.status}`);
            return (await res.json());
        }
        finally {
            clearTimeout(timer);
        }
    }
    async post(path, payload) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs);
        try {
            const res = await this.opts.fetchImpl(`${this.opts.baseUrl}${path}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
                signal: ctrl.signal,
            });
            if (!res.ok)
                throw new Error(`sidecar ${path} -> HTTP ${res.status}`);
            return await res.json();
        }
        finally {
            clearTimeout(timer);
        }
    }
}
