#!/usr/bin/env node
/**
 * Pi Host entry point.
 *
 * - Inside Hydra, Electron starts this file as a utilityProcess and talks over
 *   `process.parentPort`.
 * - `--stdio` speaks newline-delimited JSON on stdin/stdout, for smoke tests and
 *   for running the host without the editor.
 */
import { createInterface } from "node:readline";
import { PiHost } from "./host.js";
import { type HostMessage, isRequest } from "./protocol.js";

interface ParentPort {
	on(event: "message", listener: (e: { data: unknown }) => void): void;
	postMessage(message: unknown): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;
const useStdio = process.argv.includes("--stdio") || !parentPort;

const send = useStdio
	? (m: HostMessage) => process.stdout.write(`${JSON.stringify(m)}\n`)
	: (m: HostMessage) => parentPort!.postMessage(m);

const host = new PiHost(send);

function onMessage(raw: unknown) {
	const value = typeof raw === "string" ? safeParse(raw) : raw;
	if (!isRequest(value)) {
		process.stderr.write(`hydra-pi-host: ignoring malformed message\n`);
		return;
	}
	void host.handle(value);
}

function safeParse(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

if (useStdio) {
	const rl = createInterface({ input: process.stdin });
	rl.on("line", (line) => line.trim() && onMessage(line));
	rl.on("close", () => void host.dispose().then(() => process.exit(0)));
} else {
	parentPort!.on("message", (e) => onMessage(e.data));
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => void host.dispose().then(() => process.exit(0)));
}
