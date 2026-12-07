import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { isNodeBinary, nodeShim, PI_PACKAGE_ROOT_ENV, piPackageRoot, prepareChildRuntime } from "../src/childRuntime.js";

describe("child runtime", () => {
	it("knows node from Electron helpers", () => {
		expect(isNodeBinary("/usr/local/bin/node")).toBe(true);
		expect(isNodeBinary("/Applications/Idra Code.app/Contents/Frameworks/Idra Helper.app/Contents/MacOS/Idra Helper")).toBe(false);
	});

	it("finds the pi package the host runs", () => {
		const root = piPackageRoot();
		expect(root).toBeDefined();
		expect(JSON.parse(readFileSync(join(root!, "package.json"), "utf8")).name).toBe("@earendil-works/pi-coding-agent");
	});

	it("puts a working node shim last on PATH when the host is not node", () => {
		const binDir = join(mkdtempSync(join(tmpdir(), "idra-shim-")), "bin");
		const env: NodeJS.ProcessEnv = { PATH: `/usr/bin${delimiter}/bin` };
		// A path with a quote and spaces, as an app bundle might have.
		prepareChildRuntime({ binDir, env, execPath: process.execPath.replace(/node$/, "fake it's Helper"), platform: "darwin", packageRoot: "/pi" });
		expect(env.PATH).toBe(`/usr/bin${delimiter}/bin${delimiter}${binDir}`);
		expect(env[PI_PACKAGE_ROOT_ENV]).toBe("/pi");
		expect(statSync(join(binDir, "node")).mode & 0o111).toBeTruthy();

		// Running again does not add the folder twice.
		prepareChildRuntime({ binDir, env, execPath: "/x/Helper", platform: "darwin", packageRoot: "/other" });
		expect(env.PATH?.split(delimiter).filter((p) => p === binDir)).toHaveLength(1);
		expect(env[PI_PACKAGE_ROOT_ENV]).toBe("/pi");
		expect(readFileSync(join(binDir, "node"), "utf8")).toBe(nodeShim("/x/Helper"));
	});

	it("runs the binary it names", () => {
		const binDir = join(mkdtempSync(join(tmpdir(), "idra-shim-")), "bin");
		prepareChildRuntime({ binDir, env: {}, execPath: process.execPath, platform: "darwin", packageRoot: "/pi" });
		// A real node needs no shim.
		expect(() => statSync(join(binDir, "node"))).toThrow();
		const script = join(binDir, "..", "shim");
		writeFileSync(script, nodeShim(process.execPath), { mode: 0o755 });
		expect(execFileSync(script, ["-e", "process.stdout.write(process.env.ELECTRON_RUN_AS_NODE)"]).toString()).toBe("1");
	});
});
