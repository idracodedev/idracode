import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { PiHost } from "../src/host.js";

async function hostIn(agentDir: string) {
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
	const host = new PiHost(() => {}, { agentDir, modelRuntime, faux: false, childRuntime: false });
	let id = 1;
	const setKey = (provider: string, apiKey: string | null) => host.handle({ id: id++, method: "setApiKey", params: { provider, apiKey } });
	return { host, setKey };
}

const stored = (agentDir: string) => JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"));

describe("API keys from the editor", () => {
	it("are saved to auth.json for other pi processes, and removed with it", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "idra-keys-"));
		const { host, setKey } = await hostIn(agentDir);
		await setKey("opencode-go", "go-key");
		expect(stored(agentDir)["opencode-go"]).toEqual({ type: "api_key", key: "go-key" });
		await setKey("opencode-go", null);
		expect(stored(agentDir)["opencode-go"]).toBeUndefined();
		await host.dispose();
	});

	it("leave an OAuth login in auth.json alone", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "idra-keys-"));
		const oauth = { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3_600_000 };
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: oauth }));
		const { host, setKey } = await hostIn(agentDir);
		await setKey("anthropic", "sk-test");
		expect(stored(agentDir).anthropic).toEqual(oauth);
		await host.dispose();
	});
});
