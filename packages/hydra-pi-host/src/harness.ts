import { join } from "node:path";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HarnessInfo, HarnessItem, ModelRef, ProviderRequestInfo } from "./protocol.js";

/** Strings in an inspected request longer than this are cut (images, huge tool results). */
const MAX_STRING = 200_000;

interface SourceLike {
	path: string;
	source: string;
	scope: string;
	origin: string;
}

/** Where a resource comes from, in words the Harness view shows. */
export function sourceOf(info: SourceLike | undefined): string {
	if (!info) return "builtin";
	if (info.path.startsWith("builtin:") || info.source === "builtin") return "builtin";
	if (info.path.startsWith("<inline:hydra") || info.source === "inline") return "idra";
	if (info.origin === "package") return info.source;
	return info.scope === "project" ? "project" : info.scope === "temporary" ? "temporary" : "user";
}

/** A file path, or undefined for paths that name no file (`builtin:read`, `<inline:x>`). */
function fileOf(path: string | undefined): string | undefined {
	return path && !path.startsWith("builtin:") && !path.startsWith("<") ? path : undefined;
}

/** Everything that decides how `session` behaves, for the Harness view. */
export function describeHarness(session: AgentSession, agentDir: string, hasRequest: boolean): HarnessInfo {
	const loader = session.resourceLoader;
	const active = new Set(session.getActiveToolNames());
	const extensions = loader.getExtensions();
	const skills = loader.getSkills();
	const prompts = loader.getPrompts();
	const cwd = session.sessionManager.getCwd();
	const item = (name: string, path: string | undefined, info: SourceLike | undefined, description?: string): HarnessItem => ({
		name,
		...(fileOf(path) ? { path: fileOf(path) } : {}),
		...(description ? { description: firstLine(description) } : {}),
		source: sourceOf(info),
	});
	return {
		sessionId: session.sessionId,
		cwd,
		agentDir,
		systemPrompt: session.systemPrompt,
		systemPromptFiles: [loader.getSystemPromptSource()?.path, ...loader.getAppendSystemPromptSources().map((s) => s.path)].filter(
			(p): p is string => Boolean(fileOf(p)),
		),
		contextFiles: loader.getAgentsFiles().agentsFiles.map((f) => f.path),
		tools: session
			.getAllTools()
			.map((t) => ({ ...item(t.name, t.sourceInfo?.path, t.sourceInfo, t.description), active: active.has(t.name) }))
			.sort((a, b) => order(a.source) - order(b.source) || a.name.localeCompare(b.name)),
		extensions: extensions.extensions
			.filter((e) => !e.hidden)
			.map((e) => item(extensionName(e.path), e.resolvedPath || e.path, e.sourceInfo)),
		skills: skills.skills.map((s) => item(s.name, s.filePath, s.sourceInfo, s.description)),
		prompts: prompts.prompts.map((p) => item(p.name, p.filePath, p.sourceInfo, p.description)),
		settingsFiles: {
			user: join(agentDir, "settings.json"),
			project: join(cwd, ".pi", "settings.json"),
			models: join(agentDir, "models.json"),
		},
		problems: [
			...extensions.errors.map((e) => `${extensionName(e.path)}: ${e.error}`),
			...[...skills.diagnostics, ...prompts.diagnostics].map((d) => diagnosticText(d)),
		],
		hasRequest,
		busy: session.isStreaming,
	};
}

/**
 * Keeps the request body of each model call (pi's `before_provider_request`),
 * so the prompt inspector can show exactly what was sent. Runs as an inline
 * extension of every agent.
 */
export function recordRequests(pi: ExtensionAPI, record: (payload: unknown, model: ModelRef | undefined) => void): void {
	pi.on("before_provider_request", (event, ctx) => {
		const model = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
		record(event.payload, model);
		return undefined;
	});
}

/** A request body as the inspector shows it: pretty JSON with huge strings cut. */
export function requestInfo(payload: unknown, model: ModelRef | undefined, at = new Date()): ProviderRequestInfo {
	let json: string;
	try {
		json =
			JSON.stringify(
				payload,
				(_key, value) =>
					typeof value === "string" && value.length > MAX_STRING
						? `${value.slice(0, MAX_STRING)}… [${value.length - MAX_STRING} more characters]`
						: value,
				2,
			) ?? "null";
	} catch (err) {
		json = JSON.stringify({ error: `Could not show this request: ${(err as Error).message}` }, null, 2);
	}
	return { at: at.toISOString(), ...(model ? { model } : {}), json };
}

/** Built-in tools first, then Idra's, then the user's and packages'. */
function order(source: string): number {
	return source === "builtin" ? 0 : source === "idra" ? 1 : 2;
}

function extensionName(path: string): string {
	const parts = path.split(/[\\/]/).filter(Boolean);
	const last = parts.pop() ?? path;
	// `extensions/foo/index.ts` is named after its folder.
	return /^index\.[cm]?[jt]s$/.test(last) && parts.length > 0 ? parts[parts.length - 1] : last.replace(/\.[cm]?[jt]s$/, "");
}

function firstLine(text: string): string {
	const line = text.trim().split("\n")[0];
	return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

function diagnosticText(d: unknown): string {
	const { message, path } = d as { message?: string; path?: string };
	return [path, message].filter(Boolean).join(": ") || String(d);
}
