import { assertionTombstoneKeysWithCorrections } from "../governance/tombstone.js";
import { isFunctionalPredicate } from "../model.js";
import { sanitizeEvent } from "../sanitizer.js";
export class IngestPipeline {
    deps;
    /** 治理计数器(只计数,不留内容——被墓碑压制的候选不产生任何记录) */
    counters = { droppedTombstone: 0 };
    constructor(deps) {
        this.deps = deps;
    }
    /** curator 模式:事件 → 断言记录(被 sanitize 拒绝或无提取结果时为空) */
    async ingest(event) {
        if (!this.passesSanitize(event))
            return [];
        const candidates = await this.deps.extractor.extract(event);
        const records = [];
        for (const candidate of candidates) {
            if (this.tombstoned(candidate.core, candidate.text)) {
                this.counters.droppedTombstone++;
                continue;
            }
            records.push(...(await this.integrate(candidate, event)));
        }
        for (const record of records)
            this.deps.store.applyWrite(record);
        return records;
    }
    /** 墓碑检查(治理开启时):候选 content key 任一命中 → 压制。 */
    tombstoned(core, text) {
        if (this.deps.governance?.tombstones !== true)
            return false;
        return assertionTombstoneKeysWithCorrections(core, text, this.deps.governance?.correctionPairs ?? [])
            .some((k) => this.deps.store.isTombstoned(k));
    }
    /** naive-rag 模式:原始块直存,无提取无 KG(H1 对照;检索/注入管线与 curator 一致) */
    ingestChunk(event) {
        if (!this.passesSanitize(event) || event.text.trim().length === 0)
            return;
        this.deps.store.appendChunk({
            text: event.text,
            ts: this.now(),
            sessionId: event.sessionId,
            seq: event.seq,
        });
    }
    passesSanitize(event) {
        return sanitizeEvent({ cwd: event.cwd, filePaths: event.filePaths, content: event.text }, this.deps.sanitizer).ok;
    }
    now() {
        return this.deps.clock ? this.deps.clock() : Date.now();
    }
    async integrate(candidate, event) {
        const { s, p } = candidate.core;
        const id = assertionId(candidate.core);
        const existing = this.deps.store.get(id);
        // F4(2026-10-25):seed 播种一次性——断言已被 seed 播种过且本轮仍是 seed 提取器
        // 时不再追加证据(词面触发 ≠ 证实;触发上下文当证据是语义污染,见 exp-42 stage-2)。
        const extractorName = this.deps.extractor.name;
        if (existing !== null && extractorName.startsWith('seed-file')
            && existing.evidence.some((e) => e.extractor.startsWith('seed-file'))) {
            return [];
        }
        const ref = this.deps.provenanceEnabled
            ? {
                sessionId: event.sessionId,
                seq: event.seq,
                role: event.role,
                // F9(2026-10-26,L1 审计):seed 通道不携带触发上下文 quote——词面触发的
                // 原文与断言语义无关,曾把无关会话敏感片段(学生邮件)带入证据;seed 是
                // 配置数据,出处即种子文件本身,无需对话级 quote。
                ...(extractorName.startsWith('seed-file') ? {} : { quote: truncate(event.text, 400) }),
            }
            : { sessionId: '', seq: -1, role: event.role };
        const ts = this.now();
        // 邻域在 observe 前取:LLRScorer 的矛盾判定需要(DEVIATIONS 2026-10-01:加性注入,SimpleScorer 忽略)。
        // 仅 active 参与邻域(试点修正 2026-10-01):已被压制的 superseded 不再作矛盾/压制比较对象——
        // 对它们建 contradicts 链无意义,压制比较也已分出胜负。
        const neighbors = this.deps.store
            .bySubjectPredicate(s, p)
            .filter((a) => a.id !== id && a.status === 'active');
        const scored = await this.deps.scorer.observe({
            text: event.text,
            ref,
            ts,
            extractor: this.deps.extractor.name,
            candidate: { id, s, p, o: candidate.core.o, schemaId: candidate.core.schemaId, text: candidate.text },
            neighbors,
        }, existing);
        const contribution = {
            ref,
            ts,
            extractor: this.deps.extractor.name,
            lambda: scored.lambda,
            pi: scored.pi,
            obs: scored.obs,
        };
        const newScore = this.deps.scorer.aggregate([...(existing?.evidence ?? []), contribution]);
        // 矛盾判定(LLR):双保留 + contradicts 链(架构 §6)。
        // 无矛盾时:同 (s,p) 不同 o 且新分数更高 → supersedes(状态翻转由视图应用执行,
        // SimpleScorer 新证据恒正贡献 + recency 加权 → "最后写入胜出"的朴素行为自然涌现)。
        // 压制比较用引擎在当前时钟的重算值——存储里的 score 是写入时点的快照,会随衰减过时。
        // F1(2026-10-25):替换语义仅对函数谓词良定义——additive 谓词(如 HAS_CONVENTION,
        // 同 (s,p) 多真值共存)上不同 o 是并存事实,永不压制;与 exp-39 身份粒度瓶颈互补
        //(该压没压 vs 不该压压了),是 C3 在谓词维度的推广。
        // A8:缺省翻转——仅函数白名单谓词允许替换压制;未声明谓词(叙事可加)永不压制
        const additive = !isFunctionalPredicate(p, this.deps.governance?.functionalPredicates);
        const contradicts = scored.contradicts === true
            ? neighbors.map((a) => a.id)
            : [];
        let supersedes = [];
        if (scored.contradicts !== true && !additive) {
            const toSuppress = neighbors.filter((a) => a.core.o !== candidate.core.o && newScore > this.deps.scorer.aggregate(a.evidence));
            // A11:LLM 冲突检测——函数谓词压制前逐对检查,共存则跳过(实验 100% 二元准确)
            if (this.deps.conflictChecker !== undefined && toSuppress.length > 0) {
                const kept = [];
                for (const n of toSuppress) {
                    try {
                        const verdict = await this.deps.conflictChecker.check(n.text, candidate.text);
                        if (verdict === 'coexist')
                            continue; // 共存 → 不压制
                    }
                    catch { /* LLM 不可用 → 回退纯分数压制(fail-safe) */ }
                    kept.push(n);
                }
                supersedes = kept.map((a) => a.id);
            }
            else {
                supersedes = toSuppress.map((a) => a.id);
            }
        }
        // 显式纠正链(2026-12-12):调用方指名"这条取代哪些既有断言"。上面的邻域只认字面相同的 (s,p)——
        // 宿主模型两次写同一件事,主语几乎从不相同(exp-39:14/14 自纠正零链接;日用库 208 个谓词 / 268 条
        // 事实),自动压制因此从不触发。指名对象须存在且 active;新断言的谓词仍须是函数谓词(与视图层
        // applyLinks 同一道门),指名链不再过冲突检测(是否共存由纠正方负责)。
        if (!additive && candidate.supersedes !== undefined) {
            for (const sid of candidate.supersedes) {
                const old = this.deps.store.get(sid);
                if (sid !== id && old !== null && old.status === 'active' && !supersedes.includes(sid))
                    supersedes.push(sid);
            }
        }
        const main = {
            kind: 'write',
            ts,
            assertion: { id, core: candidate.core, text: candidate.text },
            contribution,
            provenance: [ref],
            extraction: { extractor: this.deps.extractor.name, confidence: candidate.confidence },
            score: { engine: this.deps.scorer.name, value: newScore },
            ...(contradicts.length > 0 ? { contradicts } : {}),
            ...(supersedes.length > 0 ? { supersedes } : {}),
        };
        // 证据加权降级(迭代 4,可选):被矛盾判定的证据不仅给挑战者记正支持,也给每个
        // 被攻击邻居记同一观测的负贡献(λ=−λ_attack_k,DEG 方向取负 = 支持语义;π 用
        // 邻族 π_k)。走 store 常规 write 路径 → 可加性/revoke/fold 不变量全部保持;
        // 同 provenance ref → 撤销挑战会话同时移除挑战者支持与现任降级(单测验证)。
        const demotions = [];
        if (this.deps.contradictionDemotion === true && scored.contradicts === true) {
            const signals = new Map((scored.attackSignals ?? []).map((sig) => [sig.id, sig]));
            for (const n of neighbors) {
                const sig = signals.get(n.id);
                if (sig === undefined)
                    continue; // 引擎未提供逐邻域信号(如 simple)→ 降级不生效
                const demotion = {
                    ref,
                    ts,
                    extractor: this.deps.extractor.name,
                    lambda: -sig.lambda,
                    pi: sig.pi,
                    obs: sig.obs,
                };
                demotions.push({
                    kind: 'write',
                    ts,
                    assertion: { id: n.id, core: n.core, text: n.text },
                    contribution: demotion,
                    provenance: [ref],
                    extraction: { extractor: this.deps.extractor.name, confidence: candidate.confidence },
                    score: { engine: this.deps.scorer.name, value: this.deps.scorer.aggregate([...n.evidence, demotion]) },
                });
            }
        }
        return [main, ...demotions];
    }
}
function assertionId(core) {
    return `${core.schemaId}:${core.s}|${core.p}|${core.o}`;
}
function truncate(text, max) {
    return text.length <= max ? text : `${text.slice(0, max)}…`;
}
