/**
 * curator-mock-provider — pi extension for offline end-to-end verification of
 * the curator integration (no real LLM credential needed).
 *
 * Registers a "mock" provider whose model answers deterministically:
 *   - default: echoes the TAIL of the system prompt it received (so an
 *     injected curator memory block shows up verbatim in the reply);
 *   - if the user text contains "CURATOR_TOOL_TEST": issues one `curator`
 *     tool call (action=search) and, on the tool-result round, replies with
 *     the tool's text — verifying the governance/recording seam end to end.
 *
 * Test usage (throwaway store):
 *   CURATOR_HOME=$(mktemp -d) \
 *   CURATOR_EMBED=<...>/integrations/embedded/curator-embed.mjs \
 *   pi -p --model mock/mock-1 "what port does koi use?"
 * Seed a distinctive fact first (cli.mjs or embed kit), then grep the reply
 * for "curator memory" + the fact; afterwards check
 * $CURATOR_HOME/inbox/events.jsonl for the captured input line.
 *
 * Not for daily use — remove from ~/.pi/agent/extensions after testing.
 */
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	collapseSystemMessages,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function streamMock(
	model: Model<any>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const systemPrompt = getCurrentSystemPrompt(collapseSystemMessages(context).messages);
	const lastUser = [...context.messages].reverse().find((m: any) => m.role === "user");
	const userText = (lastUser as any)?.content?.map?.((c: any) => c.text ?? "").join(" ") ?? "";
	const sawCuratorResult = context.messages.some(
		(m: any) => m.role === "toolResult",
	);

	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "pending",
		timestamp: Date.now(),
	};

	(async () => {
		try {
			stream.push({ type: "start", partial: output });
			if (/CURATOR_(?:TOOL|REPAIR)_TEST/i.test(userText) && !sawCuratorResult) {
				output.content.push({
					type: "toolCall",
					id: "curator-mock-1",
					name: "curator",
					arguments: /CURATOR_REPAIR_TEST/i.test(userText)
							? { action: "repair-candidates", failure: "npm test failed", project: "smoke-api" }
							: { action: "search", query: userText.replace(/CURATOR_TOOL_TEST/i, "").trim() || "koi" },
				} as any);
				output.stopReason = "toolUse";
			} else {
				const head = "MOCK-RECEIVED-SYSTEM-PROMPT-TAIL>>>";
				const lastResult = [...context.messages].reverse().find((m: any) => m.role === "toolResult");
					const tail = sawCuratorResult ? JSON.stringify(lastResult?.content ?? "").slice(-4000) : systemPrompt.slice(-1400);
				output.content.push({ type: "text", text: `${head}\n${tail}` });
				output.stopReason = "stop";
			}
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			output.stopReason = "error";
			output.errorMessage = String(error);
			stream.push({ type: "error", reason: "error", error: output });
			stream.end();
		}
	})();

	return stream;
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider("mock", {
		api: "mock-api",
		baseUrl: "https://mock.invalid", // schema-required metadata; streamSimple is fully offline, no request is ever made
		models: [
			{
				id: "mock-1",
				name: "Mock 1 (offline echo)",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 100000,
				maxTokens: 2000,
			},
		],
		streamSimple: streamMock,
	});
}
