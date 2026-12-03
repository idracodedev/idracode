/**
 * The half of subagent gating that runs inside a subagent's session.
 *
 * pi-subagents runs each child as its own pi session (inside the Pi Host for
 * foreground children, in a detached runner process for background ones),
 * so Hydra's own `tool_call` hooks never see what a child does. Hydra
 * registers this extension as one every child must load (see
 * `childGateHost.ts`). Before each tool call it asks the Hydra host over a
 * local socket, which applies the parent session's rules: permission mode,
 * allow-list, reviewer, approval card, change tracking. When Hydra can't be
 * reached, the call is blocked: a child never runs ungated.
 *
 * Only Node built-ins here: a detached runner loads this file on its own.
 */
import { connect } from "node:net";

export interface ChildGateTarget {
	/** The host's socket. */
	socket: string;
	/** Proves the caller was started by this host. */
	token: string;
	/** The Hydra session the subagent works for. */
	sessionId: string;
}

/** A child's tool call, as sent to the host. */
export interface ChildCallRequest {
	type: "call";
	token: string;
	sessionId: string;
	cwd: string;
	toolCallId: string;
	toolName: string;
	input: unknown;
	/** What the tool says about itself, for deciding whether it is gated. */
	info?: { annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean }; reachesTools?: boolean };
}

/** The call finished; the host can look for the files it changed. */
export interface ChildResultNotice {
	type: "result";
	token: string;
	sessionId: string;
	toolCallId: string;
}

export type ChildGateMessage = ChildCallRequest | ChildResultNotice;
/** The host's answer to a call: `block` is why it may not run. */
export interface ChildCallReply {
	block?: string;
}

const UNREACHABLE = "Hydra is not running, so it can't approve this subagent's tool call. Stop and report what you need.";

/** Sends one message and waits for one reply line; aborting closes the connection, which cancels the request. */
function exchange(target: ChildGateTarget, message: ChildGateMessage, signal?: AbortSignal): Promise<ChildCallReply> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve({ block: "Cancelled." });
		const socket = connect(target.socket);
		let buffer = "";
		let settled = false;
		const finish = (reply: ChildCallReply) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			socket.destroy();
			resolve(reply);
		};
		const onAbort = () => finish({ block: "Cancelled." });
		signal?.addEventListener("abort", onAbort, { once: true });
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify(message)}\n`));
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			const end = buffer.indexOf("\n");
			if (end < 0) return;
			try {
				const reply = JSON.parse(buffer.slice(0, end)) as ChildCallReply;
				finish(typeof reply.block === "string" ? { block: reply.block } : {});
			} catch {
				finish({ block: UNREACHABLE });
			}
		});
		socket.on("error", () => finish({ block: UNREACHABLE }));
		socket.on("close", () => finish({ block: UNREACHABLE }));
	});
}

interface GateApi {
	on(event: "tool_call", handler: (event: { toolCallId: string; toolName: string; input: unknown }, ctx: { cwd: string; signal?: AbortSignal }) => unknown): void;
	on(event: "tool_result", handler: (event: { toolCallId: string }) => unknown): void;
	getAllTools(): { name: string; annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean }; reachesTools?: unknown }[];
}

/** The extension factory a child loads: every tool call waits for the host's answer. */
export function createChildGate(target: ChildGateTarget) {
	return (pi: GateApi) => {
		const asked = new Set<string>();
		pi.on("tool_call", async (event, ctx) => {
			const tool = pi.getAllTools().find((t) => t.name === event.toolName);
			const reply = await exchange(
				target,
				{
					type: "call",
					token: target.token,
					sessionId: target.sessionId,
					cwd: ctx.cwd,
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					input: event.input,
					...(tool ? { info: { ...(tool.annotations ? { annotations: tool.annotations } : {}), ...(tool.reachesTools ? { reachesTools: true } : {}) } } : {}),
				},
				ctx.signal,
			);
			if (reply.block) return { block: true, reason: reply.block };
			asked.add(event.toolCallId);
			return undefined;
		});
		pi.on("tool_result", async (event) => {
			if (!asked.delete(event.toolCallId)) return;
			await exchange(target, { type: "result", token: target.token, sessionId: target.sessionId, toolCallId: event.toolCallId });
		});
	};
}
