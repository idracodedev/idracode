/**
 * pi packages talk to the user through `ctx.ui`: questions (confirm, select,
 * input, editor), notifications, status lines and widgets. pi's own TUI draws
 * them in the terminal; Hydra has no terminal, so this context forwards them
 * to the workbench as session events and waits for `answerUi`. Anything that
 * needs pi's TUI (custom components, footers, editor components, themes)
 * keeps pi's no-op behaviour.
 */
import { type ExtensionUIContext, type ExtensionUIDialogOptions, initTheme } from "@earendil-works/pi-coding-agent";
import type { HydraAgentEvent, UiRequestKind } from "./protocol.js";

type UiRequestEvent = Extract<HydraAgentEvent, { type: "uiRequest" }>;
export type UiQuestion = Omit<UiRequestEvent, "type" | "requestId">;

export interface UiBridge {
	/** Sends a session event to the workbench. */
	send(data: HydraAgentEvent): void;
	/**
	 * Asks the workbench and resolves with its answer: a string or boolean,
	 * or undefined when the user cancelled or the question was dismissed.
	 */
	ask(question: UiQuestion, signal: AbortSignal | undefined): Promise<unknown>;
}

let themeReady = false;
/** pi reads `ctx.ui.theme` eagerly when it wraps a UI context, so the theme must exist first. */
export function ensureTheme(): void {
	if (themeReady) return;
	themeReady = true;
	initTheme("dark");
}

/**
 * A UI context on top of `base` (pi's no-op context, whose `theme` getter we
 * keep): the methods a workbench can show are replaced, the rest stay no-ops.
 */
export function createUIContext(base: ExtensionUIContext, bridge: UiBridge): ExtensionUIContext {
	ensureTheme();
	const ui = Object.defineProperties({}, Object.getOwnPropertyDescriptors(base)) as ExtensionUIContext;
	let editorText = "";

	/** Waits for the answer, up to `opts.timeout`; a timeout or abort counts as cancelled. */
	const dialog = async (kind: UiRequestKind, fields: Omit<UiQuestion, "kind">, opts: ExtensionUIDialogOptions | undefined): Promise<unknown> => {
		if (opts?.signal?.aborted) return undefined;
		const abort = new AbortController();
		const onAbort = () => abort.abort();
		opts?.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = opts?.timeout ? setTimeout(onAbort, opts.timeout) : undefined;
		try {
			return await bridge.ask({ kind, ...fields, ...(opts?.timeout ? { timeout: opts.timeout } : {}) }, abort.signal);
		} finally {
			if (timer) clearTimeout(timer);
			opts?.signal?.removeEventListener("abort", onAbort);
		}
	};

	ui.confirm = async (title, message, opts) => (await dialog("confirm", { title, message }, opts)) === true;
	ui.select = async (title, options, opts) => {
		const value = await dialog("select", { title, options }, opts);
		return typeof value === "string" && options.includes(value) ? value : undefined;
	};
	ui.input = async (title, placeholder, opts) => {
		const value = await dialog("input", { title, ...(placeholder ? { placeholder } : {}) }, opts);
		return typeof value === "string" ? value : undefined;
	};
	ui.editor = async (title, prefill) => {
		const value = await dialog("editor", { title, ...(prefill ? { prefill } : {}) }, undefined);
		return typeof value === "string" ? value : undefined;
	};
	ui.notify = (message, type) => bridge.send({ type: "uiNotify", message, level: type ?? "info" });
	ui.setStatus = (key, text) => bridge.send({ type: "uiStatus", key, ...(text ? { text } : {}) });
	ui.setWidget = ((key: string, content: unknown) => {
		// Component factories need pi's TUI; only plain lines can be shown.
		if (content === undefined || Array.isArray(content)) {
			bridge.send({ type: "uiWidget", key, ...(content ? { lines: content.map(String) } : {}) });
		}
	}) as ExtensionUIContext["setWidget"];
	ui.setEditorText = (text) => {
		editorText = text;
		bridge.send({ type: "uiEditorText", text });
	};
	ui.pasteToEditor = (text) => ui.setEditorText(editorText + text);
	ui.getEditorText = () => editorText;
	return ui;
}
