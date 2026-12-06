/**
 * Editor context and pasted code travel with a prompt but stay out of the
 * transcript: the host appends them to the message the model sees inside a
 * `<hydra-context>` block, and strips that block again when it redraws history.
 */
import type { CodeReference, EditorContext, PromptContext } from "./protocol.js";

const OPEN = "<hydra-context>";
const CLOSE = "</hydra-context>";
// Unclosed too: pi cuts long first messages for session titles.
const BLOCK = new RegExp(`\\s*${OPEN}[\\s\\S]*$`);

/** `text` with the context block appended, or `text` alone when there is no context. */
export function withContext(text: string, context: PromptContext | undefined): string {
	const parts: string[] = [];
	const refs = context?.references ?? [];
	if (refs.length > 0) {
		parts.push("Code the user referenced in their message as @path:lines:");
		for (const ref of refs) parts.push(formatReference(ref));
	}
	if (context?.editor) parts.push(formatEditor(context.editor));
	if (parts.length === 0) return text;
	return `${text}\n\n${OPEN}\n${parts.join("\n\n")}\n${CLOSE}`;
}

/** The message as the user typed it. */
export function stripContext(text: string): string {
	return text.replace(BLOCK, "");
}

export function referenceLabel(ref: Pick<CodeReference, "path" | "startLine" | "endLine">): string {
	return ref.startLine === ref.endLine ? `@${ref.path}:${ref.startLine}` : `@${ref.path}:${ref.startLine}-${ref.endLine}`;
}

function formatReference(ref: CodeReference): string {
	return `${referenceLabel(ref)}\n${fence(ref.text, ref.language)}`;
}

function formatEditor(editor: EditorContext): string {
	const lines = [
		"What the user has open in the editor right now. Unless their message points somewhere else, take it to be about the active file: read that file first, before searching the project.",
		`- Active file: ${editor.file}${editor.language ? ` (${editor.language})` : ""}, cursor on line ${editor.cursorLine}`,
	];
	if (editor.visible) lines.push(`- Visible on screen: lines ${editor.visible.startLine}-${editor.visible.endLine}`);
	if (editor.openFiles?.length) lines.push(`- Other open tabs: ${editor.openFiles.join(", ")}`);
	if (editor.selection) {
		const { startLine, endLine, text } = editor.selection;
		lines.push(`- Selected, lines ${startLine}-${endLine}:\n${fence(text, editor.language)}`);
	}
	return lines.join("\n");
}

/** A fenced block whose fence is longer than any backtick run inside the code. */
function fence(text: string, language: string | undefined): string {
	const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
	const ticks = "`".repeat(longest + 1);
	return `${ticks}${language ?? ""}\n${text}\n${ticks}`;
}
