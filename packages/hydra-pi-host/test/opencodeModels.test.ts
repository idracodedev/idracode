import { getModels } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { type LiveModel, toPiModels } from "../src/opencodeModels.js";

const go = getModels("opencode-go") as never[];

const live: LiveModel[] = [
	{ id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", type: "chat", recommended_api: "chat-completions", api: { "chat-completions": {} }, capabilities: { tools: { supported: true }, reasoning: { supported: true } }, limit: { context: 1_000_000, output: 384_000 } },
	{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", type: "chat", recommended_api: "chat-completions", api: { "chat-completions": {} }, modalities: { input: ["text", "image/png"] }, capabilities: { tools: { supported: true }, reasoning: { supported: true } }, limit: { context: 1_000_000, output: 384_000 }, cost: { text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } } } },
	{ id: "qwen4-max", name: "Qwen4 Max", type: "chat", recommended_api: "messages", api: { messages: {} }, capabilities: { tools: { supported: true } } },
	{ id: "gpt-6-luna", type: "chat", recommended_api: "responses", api: { responses: {} } },
	{ id: "gemini-4-argon", type: "chat", recommended_api: "interactions", api: { "generate-content": {}, interactions: {} } },
	{ id: "text-embedding-3-small", type: "embedding", api: { embeddings: {} } },
	{ id: "jev-1.14", type: "chat", recommended_api: "systemone", api: { systemone: {} } },
	{ id: "no-tools", type: "chat", recommended_api: "chat-completions", api: { "chat-completions": {} }, capabilities: { tools: { supported: false } } },
];

describe("OpenCode live models", () => {
	const models = toPiModels("opencode-go", live, go);
	const byId = (id: string) => models.find((m) => m.id === id);

	it("keeps only chat models with tools that pi can call", () => {
		expect(models.map((m) => m.id)).toEqual(["deepseek-v4-pro", "deepseek-v4.1-flash", "qwen4-max", "gpt-6-luna", "gemini-4-argon"]);
	});

	it("keeps pi's settings for models it already knows", () => {
		const known = (go as { id: string; compat?: unknown; baseUrl: string }[]).find((m) => m.id === "deepseek-v4-pro")!;
		expect(byId("deepseek-v4-pro")).toMatchObject({ api: "openai-completions", baseUrl: known.baseUrl, compat: known.compat });
	});

	it("borrows thinking settings from a sibling for new models", () => {
		expect(byId("deepseek-v4.1-flash")).toMatchObject({
			provider: "opencode-go",
			baseUrl: "https://opencode.ai/inference/go/openai/v1",
			compat: { thinkingFormat: "deepseek" },
			input: ["text", "image"],
			cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
			maxTokens: 384_000,
		});
	});

	it("maps OpenCode's APIs onto pi's, with the right base URL", () => {
		expect(byId("qwen4-max")).toMatchObject({ api: "anthropic-messages", baseUrl: "https://opencode.ai/inference/go/anthropic" });
		expect(byId("qwen4-max")?.compat).toBeUndefined();
		expect(byId("gpt-6-luna")).toMatchObject({ api: "openai-responses", baseUrl: "https://opencode.ai/inference/go/openai/v1" });
		expect(byId("gemini-4-argon")).toMatchObject({ api: "google-generative-ai" });
	});
});
