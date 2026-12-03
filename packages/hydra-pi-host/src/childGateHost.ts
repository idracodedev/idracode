/**
 * The host half of subagent gating (see `childGate.ts` for the child half).
 *
 * A Unix socket that children's gate extensions call, and the per-session
 * registration that makes pi-subagents load that extension into every child
 * of a Hydra session: foreground, background and nested. Launches on
 * runners that can't load it (external CLIs, remote machines) are refused.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildCallReply, ChildCallRequest, ChildGateMessage, ChildResultNotice } from "./childGate.js";

export interface ChildGateHandler {
	call(request: ChildCallRequest, signal: AbortSignal): Promise<ChildCallReply>;
	result(notice: ChildResultNotice): Promise<void>;
}

/** pi-subagents' registry of extensions a parent session's children must load (its `required-child-extensions` API). */
const REGISTRY_KEY = Symbol.for("pi-subagents.required-child-extensions.v1");
const GATE_ID = "hydra-gate";

type RegistryEntry = Readonly<{ id: string; path: string; requireForAllRunners: true }>;

function registry(): Map<string, readonly RegistryEntry[]> | undefined {
	const root = globalThis as Record<symbol, unknown>;
	if (root[REGISTRY_KEY] === undefined) root[REGISTRY_KEY] = { version: 1, bySession: new Map() };
	const store = root[REGISTRY_KEY] as { version?: unknown; bySession?: unknown };
	return store?.version === 1 && store.bySession instanceof Map ? (store.bySession as Map<string, readonly RegistryEntry[]>) : undefined;
}

/** childGate as a file a child can load: the built .js next to this one, or the .ts source under tests. */
function gateModule(): string {
	const js = fileURLToPath(new URL("./childGate.js", import.meta.url));
	return existsSync(js) ? js : fileURLToPath(new URL("./childGate.ts", import.meta.url));
}

export class ChildGateServer {
	readonly socketPath = join(tmpdir(), `hydra-gate-${process.pid}-${randomBytes(3).toString("hex")}.sock`);
	private readonly token = randomBytes(24).toString("hex");
	private server?: Promise<Server>;

	constructor(
		/** Where the per-session extension files go. */
		private readonly dir: string,
		private readonly handler: ChildGateHandler,
	) {}

	/**
	 * Makes every subagent of `sessionId` load the gate. Returns undefined when
	 * pi-subagents' registry has a shape this version doesn't know.
	 */
	async register(sessionId: string): Promise<{ dispose(): void } | undefined> {
		await this.listen();
		const sessions = registry();
		if (!sessions) return undefined;
		mkdirSync(this.dir, { recursive: true });
		const file = join(this.dir, `${sessionId.replace(/[^\w-]/g, "_")}.ts`);
		const target = { socket: this.socketPath, token: this.token, sessionId };
		writeFileSync(
			file,
			`// Written by Hydra: gates this session's subagents. Removed when the session closes.\n` +
				`import { createChildGate } from ${JSON.stringify(gateModule())};\n` +
				`export default createChildGate(${JSON.stringify(target)});\n`,
			{ mode: 0o600 },
		);
		const entries = Object.freeze([Object.freeze({ id: GATE_ID, path: realpathSync(file), requireForAllRunners: true as const })]);
		sessions.set(sessionId, entries);
		return {
			dispose: () => {
				if (sessions.get(sessionId) === entries) sessions.delete(sessionId);
				rmSync(file, { force: true });
			},
		};
	}

	async dispose(): Promise<void> {
		const server = await this.server?.catch(() => undefined);
		this.server = undefined;
		await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
		rmSync(this.socketPath, { force: true });
	}

	private listen(): Promise<Server> {
		this.server ??= new Promise((resolve, reject) => {
			rmSync(this.socketPath, { force: true });
			const server = createServer((socket) => this.serve(socket));
			server.once("error", reject);
			server.listen(this.socketPath, () => resolve(server));
			server.unref();
		});
		return this.server;
	}

	/** One message per connection; the child closing it before the reply cancels the call. */
	private serve(socket: Socket): void {
		socket.setEncoding("utf8");
		const abort = new AbortController();
		let buffer = "";
		let replied = false;
		const reply = (value: ChildCallReply) => {
			if (replied || socket.destroyed) return;
			replied = true;
			socket.end(`${JSON.stringify(value)}\n`);
		};
		socket.on("close", () => {
			if (!replied) abort.abort();
		});
		socket.on("error", () => abort.abort());
		socket.on("data", (chunk: string) => {
			if (buffer === undefined) return;
			buffer += chunk;
			const end = buffer.indexOf("\n");
			if (end < 0) {
				if (buffer.length > 1_000_000) socket.destroy();
				return;
			}
			const line = buffer.slice(0, end);
			buffer = "";
			socket.removeAllListeners("data");
			let message: ChildGateMessage;
			try {
				message = JSON.parse(line) as ChildGateMessage;
			} catch {
				return reply({ block: "Malformed request." });
			}
			if (message?.token !== this.token) return reply({ block: "Not a Hydra subagent." });
			if (message.type === "result") {
				void this.handler.result(message).catch(() => undefined).finally(() => reply({}));
				return;
			}
			this.handler
				.call(message, abort.signal)
				.then(reply, (err: Error) => reply({ block: `Hydra could not check this call: ${err.message}` }));
		});
	}
}
