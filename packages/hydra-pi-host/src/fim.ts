/**
 * Fill-in-the-middle completions for models whose provider has an endpoint
 * for it: the code before and after the cursor go in, the missing piece comes
 * back. Much faster and better at autocomplete than asking a chat model.
 * pi only speaks chat, so these requests go straight to the provider with
 * pi's credentials.
 */
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export interface FimRequest {
	prefix: string;
	suffix: string;
	maxTokens: number;
	/** Stop reading once the text has this many lines. */
	maxLines?: number;
	signal: AbortSignal;
}

interface FimEndpoint {
	url: string;
	body: Record<string, unknown>;
}

/** Models whose FIM endpoint answered with an error once: they use chat from then on. */
const unsupported = new Set<string>();

function endpoint(model: Model<any>, baseUrl: string, req: FimRequest): FimEndpoint | undefined {
	const base = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
	const common = { prompt: req.prefix, suffix: req.suffix, max_tokens: req.maxTokens, temperature: 0, stream: true };
	if (model.provider === "mistral" && /codestral/.test(model.id)) {
		return { url: `${base}/v1/fim/completions`, body: { model: model.id, ...common } };
	}
	if (model.provider === "deepseek") {
		return { url: `${base}/beta/completions`, body: { model: model.id, ...common } };
	}
	return undefined;
}

/** Whether `model` is completed through a FIM endpoint instead of chat. */
export function supportsFim(model: Model<any>): boolean {
	return !unsupported.has(key(model)) && endpoint(model, model.baseUrl ?? "", { prefix: "", suffix: "", maxTokens: 1, signal: new AbortController().signal }) !== undefined;
}

/**
 * The text between `prefix` and `suffix`, or `undefined` when the endpoint
 * turned the request down (the caller falls back to chat).
 */
export async function completeFim(runtime: ModelRuntime, model: Model<any>, req: FimRequest): Promise<string | undefined> {
	const auth = await runtime.getAuth(model);
	const target = endpoint(model, auth?.auth.baseUrl ?? model.baseUrl ?? "", req);
	if (!target) return undefined;
	const response = await fetch(target.url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "text/event-stream",
			...(auth?.auth.apiKey ? { authorization: `Bearer ${auth.auth.apiKey}` } : {}),
			...(auth?.auth.headers as Record<string, string> | undefined),
		},
		body: JSON.stringify(target.body),
		signal: req.signal,
	});
	if (!response.ok || !response.body) {
		// 4xx: the model or account can't do FIM. Remember, and let chat handle it.
		if (response.status >= 400 && response.status < 500 && response.status !== 429) unsupported.add(key(model));
		return undefined;
	}
	let text = "";
	let buffer = "";
	const decoder = new TextDecoder();
	const reader = response.body.getReader();
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let newline: number;
			while ((newline = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (!line.startsWith("data:")) continue;
				const data = line.slice(5).trim();
				if (data === "[DONE]") return text;
				text += deltaOf(data);
				if (req.maxLines && text.split("\n").length > req.maxLines) {
					return text.split("\n").slice(0, req.maxLines).join("\n");
				}
			}
		}
		return text;
	} finally {
		reader.cancel().catch(() => undefined);
	}
}

/** The new text in one stream chunk: chat-style (`delta.content`, Mistral) or completion-style (`text`, DeepSeek). */
function deltaOf(data: string): string {
	try {
		const choice = JSON.parse(data)?.choices?.[0];
		const delta = choice?.delta?.content ?? choice?.text ?? "";
		return typeof delta === "string" ? delta : "";
	} catch {
		return "";
	}
}

function key(model: Model<any>): string {
	return `${model.provider}/${model.id}`;
}
