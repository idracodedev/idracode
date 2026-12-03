import { join } from "node:path";
import type { AgentSession, ExtensionAPI, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { DefaultsScope, HarnessBudget, HarnessInfo, HarnessItem, ModelRef, ProviderRequestInfo } from "./protocol.js";

/** Tokens in `text`, estimated the way pi does (four characters a token). */
export function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

/** A tool's cost: its declaration (name, description, parameter schema) and its guideline lines in the prompt. */
function toolTokens(tool: { name: string; description?: string; parameters?: unknown; promptGuidelines?: string[] }): number {
	const declaration = JSON.stringify({ name: tool.name, description: tool.description ?? "", input_schema: tool.parameters ?? {} });
	return estimateTokens(declaration) + estimateTokens((tool.promptGuidelines ?? []).map((g) => `- ${g}\n`).join(""));
}

/** A skill's entry in the prompt's skill list; skills the model may not invoke have none. */
function skillTokens(skill: { name: string; description: string; filePath: string; disableModelInvocation?: boolean }): number {
	if (skill.disableModelInvocation) return 0;
	return estimateTokens(`  <skill>\n    <name>${skill.name}</name>\n    <description>${skill.description}</description>\n    <location>${skill.filePath}</location>\n  </skill>\n`);
}

/** pi's built-in tools when no `defaultTools` setting names others. */
const PI_DEFAULT_TOOLS = ["read", "bash", "edit", "write"];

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
	const systemPrompt = session.systemPrompt;
	// pi lists skills only when the agent can read their files.
	const skillsListed = systemPrompt.includes("<available_skills>");
	const allTools = session.getAllTools();
	const agentsFiles = loader.getAgentsFiles().agentsFiles;
	const appendSources = loader.getAppendSystemPromptSources();
	const appendTexts = loader.getAppendSystemPrompt();
	const fileTokens: Record<string, number> = {};
	for (const f of agentsFiles) fileTokens[f.path] = estimateTokens(f.content);
	appendSources.forEach((source, i) => (fileTokens[source.path] = estimateTokens(appendTexts[i] ?? "")));
	const custom = loader.getSystemPromptSource()?.path;
	if (custom) fileTokens[custom] = estimateTokens(loader.getSystemPrompt() ?? "");
	const skillCost = new Map(skills.skills.map((s) => [s.filePath, skillsListed ? skillTokens(s) : 0]));
	const budget: HarnessBudget = {
		systemPrompt: estimateTokens(systemPrompt),
		context: agentsFiles.reduce((n, f) => n + (fileTokens[f.path] ?? 0), 0),
		append: appendSources.reduce((n, f) => n + (fileTokens[f.path] ?? 0), 0),
		skills: [...skillCost.values()].reduce((n, t) => n + t, 0),
		tools: allTools.filter((t) => active.has(t.name)).reduce((n, t) => n + toolTokens(t), 0),
		base: 0,
		total: 0,
		...(session.model?.contextWindow ? { contextWindow: session.model.contextWindow } : {}),
	};
	budget.base = Math.max(0, budget.systemPrompt - budget.context - budget.append - budget.skills);
	budget.total = budget.systemPrompt + budget.tools;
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
		systemPrompt,
		systemPromptFiles: [loader.getSystemPromptSource()?.path, ...loader.getAppendSystemPromptSources().map((s) => s.path)].filter(
			(p): p is string => Boolean(fileOf(p)),
		),
		contextFiles: agentsFiles.map((f) => f.path),
		fileTokens,
		budget,
		tools: allTools
			.map((t) => ({ ...item(t.name, t.sourceInfo?.path, t.sourceInfo, t.description), active: active.has(t.name), tokens: toolTokens(t) }))
			.sort((a, b) => order(a.source) - order(b.source) || a.name.localeCompare(b.name)),
		extensions: extensions.extensions
			.filter((e) => !e.hidden)
			.map((e) => item(extensionName(e.path), e.resolvedPath || e.path, e.sourceInfo)),
		skills: skills.skills.map((s) => ({ ...item(s.name, s.filePath, s.sourceInfo, s.description), tokens: skillCost.get(s.filePath) ?? 0 })),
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
		defaultTools: {
			user: toolList(session.settingsManager.getGlobalSettings().defaultTools),
			project: toolList(session.settingsManager.getProjectSettings().defaultTools),
		},
		hasRequest,
		busy: session.isStreaming,
	};
}

/** A `defaultTools` setting as a list, or undefined when it is not set. */
function toolList(value: unknown): string[] | undefined {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : undefined;
}

const isModifier = (entry: string) => entry.startsWith("+") || entry.startsWith("-");

/**
 * Applies a `defaultTools` list to `base`, like pi: plain names replace the
 * list, then `+name` adds and `-name` removes a tool, in order.
 */
export function applyToolList(base: readonly string[], entries: readonly string[]): string[] {
	const plain = entries.filter((e) => !isModifier(e));
	const result = plain.length > 0 ? [...plain] : [...base];
	for (const entry of entries.filter(isModifier)) {
		const name = entry.slice(1);
		const at = result.indexOf(name);
		if (entry[0] === "+" && at < 0) result.push(name);
		if (entry[0] === "-" && at >= 0) result.splice(at, 1);
	}
	return result;
}

/**
 * The `defaultTools` list for `scope` that gives the tools switched on now:
 * `+name` for each tool that would be off without it, `-name` for each that
 * would be on. Built-in tools start from pi's defaults, extension tools start
 * switched on; the project scope starts from the user's list.
 */
export function defaultToolsFor(
	tools: readonly { name: string; active: boolean; builtin: boolean }[],
	scope: DefaultsScope,
	userList: readonly string[] | undefined,
): string[] {
	const below = scope === "project" && userList ? userList : [];
	const builtinOn = new Set(applyToolList(PI_DEFAULT_TOOLS, below));
	const removed = new Set(below.filter((e) => e.startsWith("-")).map((e) => e.slice(1)));
	const list: string[] = [];
	for (const tool of tools) {
		const on = tool.builtin ? builtinOn.has(tool.name) : !removed.has(tool.name);
		if (tool.active !== on) list.push(`${tool.active ? "+" : "-"}${tool.name}`);
	}
	return list;
}

/** Writes the tools switched on now to the user's or project's `defaultTools` setting. */
export async function saveDefaultTools(session: AgentSession, scope: DefaultsScope): Promise<void> {
	const settings = session.settingsManager;
	const active = new Set(session.getActiveToolNames());
	const tools = session.getAllTools().map((t) => ({ name: t.name, active: active.has(t.name), builtin: sourceOf(t.sourceInfo) === "builtin" }));
	const list = defaultToolsFor(tools, scope, toolList(settings.getGlobalSettings().defaultTools));
	writeSetting(settings, scope === "user" ? "global" : "project", "defaultTools", list.length > 0 ? list : undefined);
	await settings.reload();
}

/**
 * Applies the `defaultTools` setting to extension tools of a new agent. pi
 * applies it to built-in tools only; extension tools start switched on.
 */
export function applyExtensionDefaults(session: AgentSession): void {
	const settings = session.settingsManager;
	const entries = [toolList(settings.getGlobalSettings().defaultTools), toolList(settings.getProjectSettings().defaultTools)]
		.flatMap((l) => l ?? [])
		.filter(isModifier);
	if (entries.length === 0) return;
	const extensionTools = session
		.getAllTools()
		.filter((t) => sourceOf(t.sourceInfo) !== "builtin")
		.map((t) => t.name);
	const builtin = session.getActiveToolNames().filter((n) => !extensionTools.includes(n));
	const activeExtensions = extensionTools.filter((n) => session.getActiveToolNames().includes(n));
	const wanted = applyToolList(activeExtensions, entries).filter((n) => extensionTools.includes(n));
	if (wanted.length !== activeExtensions.length || wanted.some((n) => !activeExtensions.includes(n))) {
		session.setActiveToolsByName([...builtin, ...wanted]);
	}
}

/**
 * Sets one key of the user's (`global`) or project's settings file, keeping
 * the rest of it; `undefined` removes the key. Goes through pi's settings
 * storage, which locks the file while it writes.
 */
function writeSetting(settings: SettingsManager, scope: "global" | "project", key: string, value: unknown): void {
	const storage = (settings as unknown as { storage?: { withLock(scope: string, fn: (current: string | undefined) => string | undefined): void } }).storage;
	if (!storage) throw new Error("This pi version keeps its settings where Idra cannot write them.");
	storage.withLock(scope, (current) => {
		const text = current?.replace(/^\uFEFF/, "").trim();
		const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
		if (typeof json !== "object" || json === null || Array.isArray(json)) throw new Error("The settings file does not hold a JSON object.");
		if (value === undefined) delete json[key];
		else json[key] = value;
		return `${JSON.stringify(json, null, 2)}\n`;
	});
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
