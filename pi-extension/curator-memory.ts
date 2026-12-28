/**
 * curator-memory — pi coding-agent extension (v0.6).
 *
 * Embeds the curator cross-session memory into pi's agent loop through the
 * three seams (see the repository README):
 *   1. recall  : "before_agent_start" appends the rendered memory block for
 *      the current task to the system prompt (deterministic — the model does
 *      not have to choose to remember).
 *   2. capture : "input" feeds each user message to the ingest inbox
 *      (fail-open, <5 ms; seed-gated extraction server-side).
 *   3. govern + record : a "curator" agent tool exposes search / record
 *      (host-model durable facts, the skill protocol) / revoke-plan /
 *      confirm / audit, with the same v0.4 value-anchored semantics as the
 *      ZCode plugin. CLI governance also works against the same store
 *      (integrations/embedded/cli.mjs).
 *
 * Install:
 *   1. copy this file to  ~/.pi/agent/extensions/curator-memory.ts
 *      (project-local: .pi/extensions/ )
 *   2. set CURATOR_EMBED below (or the CURATOR_EMBED env var) to the
 *      absolute path of integrations/embedded/curator-embed.mjs in your
 *      curator repo clone
 *   3. Node >= 22.13 on PATH (pi already requires it); everything stays in
 *      ~/.curator/ — fully local.
 */
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { pathToFileURL, fileURLToPath } from "node:url";
import { basename, dirname, join } from "node:path";

const EMBED_PATH = process.env.CURATOR_EMBED ?? "<CURATOR_ROOT>/embedded/curator-embed.mjs";

export default function curatorMemoryExtension(pi: ExtensionAPI) {
	let mem: any = null;
	let lastInput = "";
	let seq = 0;
	let sessionId = `pi-${new Date().toISOString().slice(0, 10)}`;

	async function getMem() {
		if (!mem) {
			try {
				const mod: any = await import(pathToFileURL(EMBED_PATH).href);
				const extDir = dirname(fileURLToPath(import.meta.url));
				mem = new mod.CuratorMemory({
					env: { CURATOR_SEEDS: join(extDir, "seeds") },
				});
			} catch (e) {
				console.error(`[curator] embed unavailable at ${EMBED_PATH} (${String(e)})`);
				return null;
			}
		}
		return mem;
	}

	// ---- seam 2: capture every user input (fail-open) ----------------------
	pi.on("input", async (event, ctx) => {
		lastInput = event.text ?? "";
		seq += 1;
		try {
			const m = await getMem();
			if (m && lastInput.trim()) {
				const sid =
					(ctx.sessionManager as any)?.getSessionFile?.() ||
					(ctx.sessionManager as any)?.currentSession?.();
				if (typeof sid === "string" && sid) sessionId = `pi-${basename(sid).replace(/\.[^.]+$/, "")}`;
				await m.ingest({ sessionId, seq, text: lastInput, cwd: ctx.cwd });
			}
		} catch {
			/* fail-open: memory must never block input */
		}
	});

	// ---- seam 1: deterministic recall into the system prompt ---------------
	pi.on("before_agent_start", async (event) => {
		try {
			const m = await getMem();
			if (!m) return;
			const query = lastInput.trim() || basename(process.cwd());
			const { block } = await m.contextBlock(query, { k: 5 });
			if (!block || block.includes("no recall for this query")) return;
			return {
				systemPrompt:
					event.systemPrompt +
					`

## curator memory (cross-session, local)

${block}

Source marks (session#seq) make every line auditable via the curator tool.
When the user corrects or asks to forget something, propose the curator
revoke plan first — never delete silently.`,
			};
		} catch {
			return; // fail-open
		}
	});

	pi.on("session_shutdown", async () => {
		if (mem) await mem.close();
		mem = null;
	});

	// ---- seam 3: governance + host-model recording --------------------------
	const curatorTool = defineTool({
		name: "curator",
		label: "curator",
		description:
			"Cross-session memory (local store). Actions: " +
			"'search' (query) returns assertions with provenance marks; 'record' stores 1-8 durable facts " +
			"established this turn (each: s subject, p UPPER_SNAKE predicate, o value, text one faithful " +
			"sentence, confidence 0..1) — only durable facts (preferences, constraints, conventions, " +
			"corrections), never boilerplate or diffs; 'revoke-plan' (query, e.g. 'forget the 8081 thing') " +
			"returns a dry-run plan — show it to the user; 'revoke-confirm' executes a confirmed plan; " +
			"'repair-candidates' (failure, project) starts failure-linked repair; 'repair-select' (repairId, targets) " +
			"selects failure-causing lines; 'repair-plan' (repairId, restatements, protectedValues) returns a dry-run plan " +
			"to show the user; 'repair-confirm' executes only after explicit user confirmation; 'audit' (subject) shows provenance.",
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("search"),
				Type.Literal("record"),
				Type.Literal("revoke-plan"),
				Type.Literal("revoke-confirm"),
				Type.Literal("repair-candidates"),
				Type.Literal("repair-select"),
				Type.Literal("repair-plan"),
				Type.Literal("repair-confirm"),
				Type.Literal("audit"),
			]),
			query: Type.Optional(Type.String({ description: "search / revoke / audit subject query" })),
			failure: Type.Optional(Type.String({ description: "repair-candidates: failure and relevant action/tool results" })),
			repairId: Type.Optional(Type.String({ description: "repair-select / repair-plan / repair-confirm: id returned by repair-candidates" })),
			project: Type.Optional(Type.String({ description: "repair: workspace slug; defaults to the current directory basename" })),
			limit: Type.Optional(Type.Number({ description: "repair-candidates: maximum active memories, 1..32" })),
			targets: Type.Optional(Type.Array(Type.Object({ id: Type.String(), rationale: Type.String() }), { minItems: 1, maxItems: 12 })),
			restatements: Type.Optional(Type.Array(Type.Object({ id: Type.String(), affirmsTargetId: Type.String(), rationale: Type.String() }), { maxItems: 12 })),
			protectedValues: Type.Optional(Type.Array(Type.String())),
			assertions: Type.Optional(
				Type.Array(
					Type.Object({
						s: Type.String(),
						p: Type.String(),
						o: Type.String(),
						text: Type.String(),
						confidence: Type.Optional(Type.Number()),
					}),
					{ minItems: 1, maxItems: 8 },
				),
			),
		}),
		async execute(_id, params, _signal, _onU, ctx) {
			const m = await getMem();
			if (!m) return { content: [{ type: "text", text: "curator embed unavailable" }], details: { action: params.action } };
			try {
				if (params.action.startsWith("repair-")) {
					const stage = {
						"repair-candidates": "candidates",
						"repair-select": "select",
						"repair-plan": "plan",
						"repair-confirm": "execute",
					}[params.action]
					const r = await m.repair({
						action: stage,
						failure: params.failure ?? params.query ?? "",
						repairId: params.repairId,
						project: params.project ?? basename(ctx.cwd),
						limit: params.limit,
						targets: params.targets,
						restatements: params.restatements,
						protectedValues: params.protectedValues,
						confirm: params.action === "repair-confirm" ? true : undefined,
						dryRun: params.action === "repair-confirm" ? false : undefined,
					})
					return { content: [{ type: "text", text: r.text }], details: { action: params.action, repairId: params.repairId } }
				}
				if (params.action === "record") {
					const r = await m.ingestAssertions({
						sessionId,
						seq,
						cwd: ctx.cwd,
						assertions: params.assertions ?? [],
					});
					return { content: [{ type: "text", text: r.text || "nothing recorded" }], details: { action: "record", n: params.assertions?.length ?? 0 } };
				}
				if (params.action === "revoke-plan") {
					const r = await m.revokeContent({ query: params.query ?? "" });
					return { content: [{ type: "text", text: r.text }], details: { action: params.action, query: params.query ?? "" } };
				}
				if (params.action === "revoke-confirm") {
					const r = await m.revokeContent({ query: params.query ?? "", confirmed: true });
					return { content: [{ type: "text", text: r.text }], details: { action: params.action, query: params.query ?? "" } };
				}
				if (params.action === "audit") {
					const r = await m.audit(params.query ?? "");
					return { content: [{ type: "text", text: r.text }], details: { action: params.action, query: params.query ?? "" } };
				}
				const r = await m.search(params.query ?? "", { k: 5 });
				return { content: [{ type: "text", text: r.text }], details: { action: params.action, query: params.query ?? "" } };
			} catch (e) {
				return { content: [{ type: "text", text: `curator error: ${String(e)}` }], details: { action: params.action, error: true } };
			}
		},
	});
	pi.registerTool(curatorTool);
}
