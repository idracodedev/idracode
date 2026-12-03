/**
 * A fake LLM provider for tests and demos: no keys, no network, no cost.
 *
 * Off unless the host is started with `HYDRA_PI_FAUX=1` (or `faux: true`).
 * Each turn it thinks, reads the first file the prompt mentions with pi's
 * `read` tool, then answers about what it read. That exercises streaming,
 * tool calls and the transcript end to end. A prompt with `faux-edit <path>`
 * reads that file and then edits two of its lines, for change review;
 * `faux-shell <path>` appends a line to it with a shell command, and
 * `faux-rm <path>` deletes it with one, and `faux-note <path>` appends a
 * line with `faux_note`, a tool the way a pi package adds one. As the
 * reviewer model for `auto` permissions it allows every call but `rm` and
 * `faux_note`. `faux-ask` runs `faux_ask`, which asks the user to pick a
 * color through `ctx.ui`, and `faux-ask-user` calls Hydra's `ask_user`
 * with three choices.
 */
import {
	type AssistantMessage,
	type Context,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
	type Message,
} from "@earendil-works/pi-ai";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ASK_USER_TOOL } from "./askUser.js";

export const FAUX_PROVIDER = "hydra-faux";
export const FAUX_MODEL = "faux-1";
export const FAUX_MODEL_2 = "faux-2";

export interface FauxHandle {
	dispose(): void;
}

export function isFauxEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.HYDRA_PI_FAUX === "1";
}

/** Register the faux provider with `runtime`, so it lists, resolves and counts as signed in. */
export function enableFaux(runtime: ModelRuntime, options: { tokensPerSecond?: number } = {}): FauxHandle {
	const faux = fauxProvider({
		provider: FAUX_PROVIDER,
		// Two models, so switching an open agent's model can be tested end to end.
		models: [
			{ id: FAUX_MODEL, name: "Faux (test)", reasoning: false, input: ["text"] },
			{ id: FAUX_MODEL_2, name: "Faux 2 (test)", reasoning: false, input: ["text"] },
		],
		tokensPerSecond: options.tokensPerSecond ?? 400,
	});
	const { provider } = faux;
	const refill = () => {
		if (faux.getPendingResponseCount() === 0) faux.appendResponses([respond]);
	};
	runtime.registerNativeProvider({
		...provider,
		name: "Faux (test)",
		getModels: () => provider.getModels(),
		stream: (model, context, opts) => {
			refill();
			reportPayload(model, context, opts);
			return provider.stream(model, context, opts);
		},
		streamSimple: (model, context, opts) => {
			refill();
			reportPayload(model, context, opts);
			return provider.streamSimple(model, context, opts);
		},
	});
	return {
		dispose() {
			runtime.unregisterProvider(FAUX_PROVIDER);
		},
	};
}

/**
 * Real providers hand their request body to `onPayload` (pi's
 * `before_provider_request`); the faux one builds none. Report one shaped
 * like a chat request, so the prompt inspector has something to show.
 */
export function reportPayload(
	model: { id: string },
	context: { systemPrompt?: string; messages: unknown[]; tools?: { name: string; description?: string; parameters?: unknown }[] },
	opts: { onPayload?: (payload: unknown, model: never) => unknown } | undefined,
): void {
	if (!opts?.onPayload) return;
	const payload = {
		model: model.id,
		system: context.systemPrompt,
		messages: context.messages,
		tools: context.tools?.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
	};
	void Promise.resolve(opts.onPayload(payload, model as never)).catch(() => undefined);
}

export const FAUX_NOTE_TOOL = "faux_note";
/** Asks the user to pick a color through `ctx.ui`, the way a package asks. */
export const FAUX_ASK_TOOL = "faux_ask";
export const FAUX_ASK_COLORS = ["Red", "Green", "Blue"];

/** A tool the way a pi package adds one: appends a line to a file. */
export function registerFauxTools(pi: ExtensionAPI, cwd: string): void {
	pi.registerTool({
		name: FAUX_NOTE_TOOL,
		label: "Faux note",
		description: "Append a line of text to a file (faux test tool).",
		// Plain JSON Schema; TypeBox schemas are JSON Schema too.
		parameters: {
			type: "object",
			properties: { path: { type: "string" }, text: { type: "string" } },
			required: ["path", "text"],
		} as never,
		execute: async (_toolCallId, params) => {
			const { path, text } = params as { path: string; text: string };
			appendFileSync(resolve(cwd, path), `${text}\n`);
			return { content: [{ type: "text", text: `Added a note to ${path}.` }], details: undefined };
		},
	});
	pi.registerTool({
		name: FAUX_ASK_TOOL,
		label: "Faux ask",
		description: "Ask the user to pick a color (faux test tool).",
		parameters: { type: "object", properties: {} } as never,
		annotations: { readOnlyHint: true },
		execute: async (_toolCallId, _params, signal, _onUpdate, ctx) => {
			const color = await ctx.ui.select("Pick a color", FAUX_ASK_COLORS, { signal });
			if (!color) return { content: [{ type: "text", text: "The user picked nothing." }], details: undefined };
			const sure = await ctx.ui.confirm(`Use ${color}?`, "The faux package will remember it.", { signal });
			if (sure) {
				ctx.ui.setStatus("faux", `Color: ${color}`);
				ctx.ui.notify(`Faux color set to ${color}.`, "info");
			}
			return { content: [{ type: "text", text: sure ? `The user picked ${color}.` : `The user picked ${color}, then changed their mind.` }], details: undefined };
		},
	});
}

/** One scripted turn: read the file the user mentioned, then talk about it. */
export function respond(context: Context): AssistantMessage {
	// pi's compaction asks for a summary of the conversation: answer with text, never a tool call.
	const first = context.messages[0] as { role: string; content?: unknown } | undefined;
	const system = context.systemPrompt ?? (first?.role === "system" && typeof first.content === "string" ? first.content : "");
	if (system.startsWith("You are a context summarization assistant")) {
		return fauxAssistantMessage(fauxText("## Goal\nThe user asked about files in the workspace.\n\n## Progress\nAnswered from the files read."));
	}
	const last = context.messages.at(-1);
	if (last?.role === "toolResult") {
		const text = textOf(last);
		const call = toolCall(last.toolCallId, context.messages);
		if (call?.name === FAUX_ASK_TOOL || call?.name === ASK_USER_TOOL) {
			return fauxAssistantMessage(fauxText(text));
		}
		if (call?.name === FAUX_NOTE_TOOL) {
			return fauxAssistantMessage(fauxText(last.isError ? `The note was not added: ${firstLine(text)}` : "Added the note."));
		}
		if (call?.name === "bash") {
			return fauxAssistantMessage(
				fauxText(last.isError ? `The command did not run: ${firstLine(text)}` : "Ran the command; the file changed, ready for review."),
			);
		}
		if (call?.name === "edit" || call?.name === "write") {
			return fauxAssistantMessage(
				fauxText(last.isError ? `The edit failed: ${firstLine(text)}` : `Edited \`${call.path}\`: two changes, ready for review.`),
			);
		}
		if (last.isError) {
			return fauxAssistantMessage(fauxText(`I couldn't read that file: ${firstLine(text)}`));
		}
		if (call?.name === "read" && editTarget(lastUserText(context.messages))) {
			const edits = fauxEdits(text);
			if (edits) {
				return fauxAssistantMessage(
					[fauxThinking("Change two lines."), fauxToolCall("edit", { path: call.path, edits })],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage(fauxText(`\`${call.path}\` has no lines I can edit.`));
		}
		return fauxAssistantMessage(fauxText(describe(last.toolCallId, text, context.messages)));
	}

	const prompt = lastUserText(context.messages);
	const completion = completeFaux(prompt);
	if (completion !== undefined) return fauxAssistantMessage(fauxText(completion));
	const shell = shellTarget(prompt);
	if (shell) {
		return fauxAssistantMessage(
			[fauxThinking("Append a line with a shell command."), fauxToolCall("bash", { command: `printf '// shell edit\\n' >> '${shell}'` })],
			{ stopReason: "toolUse" },
		);
	}
	const removed = removeTarget(prompt);
	if (removed) {
		return fauxAssistantMessage([fauxThinking("Delete the file."), fauxToolCall("bash", { command: `rm -f '${removed}'` })], {
			stopReason: "toolUse",
		});
	}
	if (/(?:^|\s)faux-ask-user\b/.test(prompt)) {
		return fauxAssistantMessage(
			[fauxThinking("Ask which test runner to use."), fauxToolCall(ASK_USER_TOOL, { question: "Which test runner?", options: ["Vitest", "Jest", "Mocha"] })],
			{ stopReason: "toolUse" },
		);
	}
	if (/(?:^|\s)faux-ask\b/.test(prompt)) {
		return fauxAssistantMessage([fauxThinking("Ask the user."), fauxToolCall(FAUX_ASK_TOOL, {})], { stopReason: "toolUse" });
	}
	const noted = noteTarget(prompt);
	if (noted) {
		return fauxAssistantMessage(
			[fauxThinking("Add a note with the package tool."), fauxToolCall(FAUX_NOTE_TOOL, { path: noted, text: "// faux note" })],
			{ stopReason: "toolUse" },
		);
	}
	const path = editTarget(prompt) ?? mentionedPath(prompt);
	if (!path) {
		return fauxAssistantMessage([
			fauxThinking("No file mentioned, so there is nothing to read. Answer directly."),
			fauxText(`This is the faux test provider. You said: "${prompt.trim()}". Mention a file and I'll read it.`),
		]);
	}
	return fauxAssistantMessage(
		[fauxThinking(`The user mentioned ${path}. Read it before answering.`), fauxToolCall("read", { path })],
		{ stopReason: "toolUse" },
	);
}

/**
 * Answers for `complete` (no session): an inline edit marks the code it
 * rewrites with <selection>, autocomplete marks the cursor with <|cursor|>
 * and, predicting the next edit, the lines it may rewrite with <|region_start|>.
 */
function completeFaux(prompt: string): string | undefined {
	const command = /<command>\n([\s\S]*?)\n<\/command>/.exec(prompt)?.[1];
	if (command !== undefined) {
		return /\brm\b/.test(command) ? "ASK\nIt deletes files." : "ALLOW\nIt only changes a file in the workspace.";
	}
	const tool = /<tool name="([^"]+)">/.exec(prompt)?.[1];
	if (tool !== undefined) {
		return tool === FAUX_NOTE_TOOL ? "ASK\nA package tool that writes files." : `ALLOW\n${tool} only looks things up.`;
	}
	const selection = /<selection>\n?([\s\S]*?)\n?<\/selection>/.exec(prompt);
	if (selection) {
		const instruction = /<instruction>\s*([\s\S]*?)\s*<\/instruction>/.exec(prompt)?.[1] ?? "edit";
		const code = selection[1] ?? "";
		const indent = /^[ \t]*/.exec(code)?.[0] ?? "";
		return `${indent}// faux edit: ${instruction.split("\n")[0]}\n${code}`;
	}
	// Next-edit prediction: rewrite the marked region. A region that says
	// FAUX_NEXT_EDIT gets that renamed (an edit away from the cursor); any
	// other gets text typed at the cursor.
	const region = /<\|region_start\|>\n?([\s\S]*?)<\|region_end\|>/.exec(prompt);
	if (region) {
		const code = region[1] ?? "";
		const next = code.includes("FAUX_NEXT_EDIT")
			? code.replaceAll("<|cursor|>", "").replaceAll("FAUX_NEXT_EDIT", "fauxNextEdit")
			: code.replace("<|cursor|>", "/* faux completion */");
		return `<|region_start|>\n${next}<|region_end|>`;
	}
	if (prompt.includes("<|cursor|>")) return "/* faux completion */";
	return undefined;
}

/** Markdown on purpose (bold, list, inline code, a fenced block) so renderers get exercised. */
function describe(toolCallId: string, text: string, messages: Message[]): string {
	const path = toolPath(toolCallId, messages) ?? "the file";
	const lines = text.split("\n");
	const lang = path.split(".").pop() ?? "";
	const excerpt = `\`\`\`${lang}\n${lines.slice(0, 6).join("\n")}\n\`\`\``;
	if (path.endsWith(".json")) {
		try {
			const json = JSON.parse(stripLineNumbers(text)) as {
				name?: string;
				description?: string;
				scripts?: Record<string, string>;
			};
			if (json.name) {
				const facts = [`${lines.length} lines`];
				const scripts = Object.keys(json.scripts ?? {});
				if (scripts.length) facts.push(`scripts: ${scripts.map((s) => `\`${s}\``).join(", ")}`);
				return [
					`\`${path}\` describes **${json.name}**${json.description ? `. ${json.description}` : "."}`,
					facts.map((f) => `- ${f}`).join("\n"),
					`It starts like this ([open it](${path}:2–4)):\n\n${excerpt}`,
				].join("\n\n");
			}
		} catch {
			// Not plain JSON (truncated, or line-numbered); fall through.
		}
	}
	return `I read \`${path}\` (${lines.length} lines). It starts like this:\n\n${excerpt}`;
}

function toolPath(toolCallId: string, messages: Message[]): string | undefined {
	return toolCall(toolCallId, messages)?.path;
}

function toolCall(toolCallId: string, messages: Message[]): { name: string; path: string } | undefined {
	for (const m of messages) {
		if (m.role !== "assistant") continue;
		for (const c of m.content) {
			if (c.type === "toolCall" && c.id === toolCallId) return { name: c.name, path: String(c.arguments?.path ?? "") };
		}
	}
	return undefined;
}

/** The path after `faux-edit`, absolute or relative. */
export function editTarget(prompt: string): string | undefined {
	return /(?:^|\s)faux-edit\s+([^\s`'"]+)/.exec(prompt)?.[1];
}

/** The path after `faux-shell`, which a shell command appends a line to. */
export function shellTarget(prompt: string): string | undefined {
	return /(?:^|\s)faux-shell\s+([^\s`'"]+)/.exec(prompt)?.[1];
}

/** The path after `faux-note`, which the `faux_note` tool appends to. */
export function noteTarget(prompt: string): string | undefined {
	return /(?:^|\s)faux-note\s+([^\s`'"]+)/.exec(prompt)?.[1];
}

/** The path after `faux-rm`, which a shell command deletes. */
export function removeTarget(prompt: string): string | undefined {
	return /(?:^|\s)faux-rm\s+([^\s`'"]+)/.exec(prompt)?.[1];
}

/**
 * Two edits far apart, so review shows two hunks: the first line that occurs
 * once gets a trailing comment, and a comment line goes above the last such line.
 */
export function fauxEdits(text: string): { oldText: string; newText: string }[] | undefined {
	const unique = text.split("\n").filter((l) => l.trim().length > 3 && text.split(l).length === 2);
	if (unique.length < 2) return undefined;
	const first = unique[0] as string;
	const last = unique.at(-1) as string;
	const indent = /^[ \t]*/.exec(last)?.[0] ?? "";
	return [
		{ oldText: first, newText: `${first} // faux edit` },
		{ oldText: last, newText: `${indent}// added by faux\n${last}` },
	];
}

function lastUserText(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role === "user") return typeof m.content === "string" ? m.content : textOf(m);
	}
	return "";
}

function textOf(m: { content: string | { type: string; text?: string }[] }): string {
	if (typeof m.content === "string") return m.content;
	return m.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("");
}

/** First token that looks like a file path: has an extension, or a slash. */
export function mentionedPath(prompt: string): string | undefined {
	const match = prompt.match(/(?:^|[\s`'"(])((?:[\w.-]+\/)*[\w-][\w.-]*\.[A-Za-z0-9]{1,8})(?=$|[\s`'"),:;!?]|\.(?:\s|$))/);
	return match?.[1];
}

function firstLine(text: string): string {
	return text.split("\n").find((l) => l.trim())?.trim().slice(0, 160) ?? "";
}

function stripLineNumbers(text: string): string {
	return text.replace(/^\s*\d+\t/gm, "");
}
