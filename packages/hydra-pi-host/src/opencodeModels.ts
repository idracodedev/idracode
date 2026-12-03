/**
 * OpenCode Zen and Go change their model line-up far more often than pi ships
 * releases, so pi's built-in list goes stale (Go rejects a model it no longer
 * serves with a 400). OpenCode publishes its list without needing a key.
 *
 * The host never fetches it: `scripts/refresh-opencode-models.mjs` does, at
 * build time (CI and pre-push), and writes `opencodeModels.generated.ts`. At
 * start the host replaces pi's entries for both providers with that snapshot.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export const OPENCODE_PROVIDERS = {
	opencode: "https://opencode.ai/zen",
	"opencode-go": "https://opencode.ai/zen/go",
} as const;

export type OpenCodeProvider = keyof typeof OPENCODE_PROVIDERS;

/** The parts of an entry from OpenCode's `/v1/models` that pi needs. */
export interface LiveModel {
	id: string;
	name?: string;
	type?: string;
	recommended_api?: string;
	api?: Record<string, unknown>;
	modalities?: { input?: string[] };
	capabilities?: { tools?: { supported?: boolean }; reasoning?: { supported?: boolean } };
	limit?: { context?: number; output?: number };
	cost?: { text?: { input?: { price?: number; cache?: { read?: number; write?: number | Record<string, number> } }; output?: { price?: number } } };
}

/** Some models price cache writes per retention ("5m", "1h"); pi has one price, so take the shortest. */
function cacheWritePrice(write: number | Record<string, number> | undefined): number | undefined {
	if (typeof write !== "object") return write;
	return Object.values(write)[0];
}

/** OpenCode API names to pi's, in order of preference. */
const API_MAP: [string, Api][] = [
	["chat-completions", "openai-completions"],
	["responses", "openai-responses"],
	["messages", "anthropic-messages"],
	["generate-content", "google-generative-ai"],
];

/** pi talks to OpenCode through `<root>/v1`, except the Anthropic SDK, which adds `/v1` itself. */
function baseUrlFor(root: string, api: Api): string {
	return api === "anthropic-messages" ? root : `${root}/v1`;
}

function pickApi(live: LiveModel): Api | undefined {
	const offered = new Set(Object.keys(live.api ?? {}));
	const recommended = API_MAP.find(([name]) => name === live.recommended_api && offered.has(name));
	return (recommended ?? API_MAP.find(([name]) => offered.has(name)))?.[1];
}

/** The leading letters of an id, e.g. `deepseek` for `deepseek-v4.1-flash`, used to borrow settings from a sibling model. */
function family(id: string): string {
	return id.match(/^[a-z]+/i)?.[0].toLowerCase() ?? id;
}

/**
 * Turn OpenCode's list into pi models. Settings pi knows that OpenCode does not
 * publish (thinking format, reasoning levels) come from pi's own entry for the
 * same model, else from a sibling in the same family that uses the same API.
 */
export function toPiModels(provider: OpenCodeProvider, live: LiveModel[], builtIn: Model<Api>[]): Model<Api>[] {
	const root = OPENCODE_PROVIDERS[provider];
	const models: Model<Api>[] = [];
	for (const entry of live) {
		if (entry.type && entry.type !== "chat") continue;
		if (entry.capabilities?.tools?.supported === false) continue;
		const same = builtIn.find((m) => m.id === entry.id);
		const api = same?.api ?? pickApi(entry);
		if (!api) continue;
		const sibling = same ?? builtIn.find((m) => m.api === api && family(m.id) === family(entry.id));
		const price = entry.cost?.text;
		models.push({
			id: entry.id,
			name: entry.name ?? same?.name ?? entry.id,
			api,
			provider,
			baseUrl: same?.baseUrl ?? builtIn.find((m) => m.api === api)?.baseUrl ?? baseUrlFor(root, api),
			reasoning: entry.capabilities?.reasoning?.supported ?? same?.reasoning ?? false,
			...(sibling?.thinkingLevelMap ? { thinkingLevelMap: sibling.thinkingLevelMap } : {}),
			...(sibling?.compat ? { compat: sibling.compat } : {}),
			input: entry.modalities?.input?.some((m) => m.startsWith("image")) ? ["text", "image"] : ["text"],
			cost: {
				input: price?.input?.price ?? same?.cost.input ?? 0,
				output: price?.output?.price ?? same?.cost.output ?? 0,
				cacheRead: price?.input?.cache?.read ?? same?.cost.cacheRead ?? 0,
				cacheWrite: cacheWritePrice(price?.input?.cache?.write) ?? same?.cost.cacheWrite ?? 0,
			},
			contextWindow: entry.limit?.context || same?.contextWindow || 128_000,
			maxTokens: entry.limit?.output || same?.maxTokens || 32_000,
		} as Model<Api>);
	}
	return models;
}

export interface OpenCodeSnapshot {
	fetchedAt: string;
	providers: Partial<Record<OpenCodeProvider, LiveModel[]>>;
}

/**
 * Replace pi's OpenCode models with the snapshot. Only the model list changes:
 * auth, headers (pi sends OpenCode's session header) and streams stay pi's.
 * Returns how many models each provider now has.
 */
export function applyOpenCodeSnapshot(runtime: ModelRuntime, snapshot: OpenCodeSnapshot): Partial<Record<OpenCodeProvider, number>> {
	const counts: Partial<Record<OpenCodeProvider, number>> = {};
	for (const provider of Object.keys(OPENCODE_PROVIDERS) as OpenCodeProvider[]) {
		const live = snapshot.providers[provider];
		if (!live?.length || !runtime.getProvider(provider)) continue;
		const models = toPiModels(provider, live, [...runtime.getModels(provider)]);
		if (models.length === 0) continue;
		runtime.registerProvider(provider, { models: models.map(({ provider: _p, headers: _h, ...m }) => m) as never });
		counts[provider] = models.length;
	}
	return counts;
}
