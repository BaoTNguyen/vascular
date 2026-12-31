import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	classifyChangedAreas,
	detectWebNeedsRebuild,
	PLEXUS_RELOAD_EXIT_CODE,
	SelfUpdateService,
} from "../src/self-update.ts";

function initTempRepo(): { dir: string; initialSha: string } {
	const dir = mkdtempSync(join(tmpdir(), "vascular-self-update-"));
	mkdirSync(join(dir, "web", "src"), { recursive: true });
	mkdirSync(join(dir, "web", "dist"), { recursive: true });
	mkdirSync(join(dir, "plexus", "src"), { recursive: true });
	writeFileSync(join(dir, "web", "index.html"), "<html>v1</html>");
	writeFileSync(join(dir, "web", "src", "App.svelte"), "<h1>v1</h1>");
	writeFileSync(join(dir, "web", "dist", "index.html"), "<html>dist-v1</html>");
	writeFileSync(join(dir, "plexus", "src", "daemon.ts"), "// v1\n");

	// Make dist newer than src initially so detectWebNeedsRebuild is false.
	const future = new Date(Date.now() + 5000);
	utimesSync(join(dir, "web", "dist", "index.html"), future, future);

	execFileSync("git", ["-C", dir, "init", "-b", "main"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "config", "user.email", "test@vascular.dev"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "config", "user.name", "Test"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "add", "."], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "commit", "-m", "initial"], { stdio: "ignore" });
	const initialSha = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	return { dir, initialSha };
}

test("classifyChangedAreas separates web, plexus, and rust changes cleanly", () => {
	assert.deepEqual(classifyChangedAreas(["web/src/App.svelte"]), { web: true, plexus: false, rust: false });
	assert.deepEqual(classifyChangedAreas(["plexus/src/daemon.ts", "factory.toml"]), {
		web: false,
		plexus: true,
		rust: false,
	});
	assert.deepEqual(classifyChangedAreas(["crates/heartd/src/main.rs"]), {
		web: false,
		plexus: false,
		rust: true,
	});
});

test("SelfUpdateService detects uncommitted web/src edits, rebuilds web/dist, and rolls back on build failure", async () => {
	const { dir, initialSha } = initTempRepo();
	try {
		const svcClean = new SelfUpdateService({ workdir: dir, bootSha: initialSha, supervisorActive: false });
		assert.equal(detectWebNeedsRebuild(dir), false);
		assert.equal(svcClean.getStatus().updateAvailable, false);

		// Touch web/src/App.svelte with a newer timestamp
		writeFileSync(join(dir, "web", "src", "App.svelte"), "<h1>v2</h1>");
		const later = new Date(Date.now() + 15_000);
		utimesSync(join(dir, "web", "src", "App.svelte"), later, later);
		assert.equal(detectWebNeedsRebuild(dir), true);

		// 1) Failing build must automatically roll back web/dist to the previous bundle
		const svcFail = new SelfUpdateService({
			workdir: dir,
			bootSha: initialSha,
			supervisorActive: false,
			buildWeb: async (webDir) => {
				writeFileSync(join(webDir, "dist", "index.html"), "<html>CORRUPT</html>");
				return { ok: false, output: "vite syntax error" };
			},
		});
		const failRes = await svcFail.applyUpdate({ target: "web" });
		assert.equal(failRes.status, "rolled_back");
		assert.equal(failRes.rebuiltWeb, false);
		assert.equal(readFileSync(join(dir, "web", "dist", "index.html"), "utf8"), "<html>dist-v1</html>");

		// 2) Successful build updates web/dist without restarting plexus
		const svcOk = new SelfUpdateService({
			workdir: dir,
			bootSha: initialSha,
			supervisorActive: false,
			buildWeb: async (webDir) => {
				writeFileSync(join(webDir, "dist", "index.html"), "<html>dist-v2</html>");
				return { ok: true, output: "built" };
			},
		});
		const okRes = await svcOk.applyUpdate({ target: "web" });
		assert.equal(okRes.status, "ok");
		assert.equal(okRes.rebuiltWeb, true);
		assert.equal(okRes.restartedPlexus, false);
		assert.equal(readFileSync(join(dir, "web", "dist", "index.html"), "utf8"), "<html>dist-v2</html>");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("SelfUpdateService triggers supervisor exit code 42 when plexus/src changes", async () => {
	const { dir, initialSha } = initTempRepo();
	const homeDir = mkdtempSync(join(tmpdir(), "vascular-home-"));
	try {
		writeFileSync(join(dir, "plexus", "src", "daemon.ts"), "// v2\n");
		execFileSync("git", ["-C", dir, "add", "plexus/src/daemon.ts"], { stdio: "ignore" });
		execFileSync("git", ["-C", dir, "commit", "-m", "update plexus"], { stdio: "ignore" });

		let exitCode: number | null = null;
		const svc = new SelfUpdateService({
			workdir: dir,
			homeDir,
			bootSha: initialSha,
			supervisorActive: true,
			onRequestProcessExit: (code) => {
				exitCode = code;
			},
		});
		const st = svc.getStatus();
		assert.equal(st.updateAvailable, true);
		assert.equal(st.changedAreas.plexus, true);
		assert.equal(st.behindCount, 1);

		const res = await svc.applyUpdate({ target: "all" });
		assert.equal(res.status, "ok");
		assert.equal(res.restartedPlexus, true);
		assert.equal(exitCode, PLEXUS_RELOAD_EXIT_CODE);
		const marker = JSON.parse(readFileSync(join(homeDir, "reload.json"), "utf8")) as {
			fromSha: string;
			toSha: string;
		};
		assert.equal(marker.fromSha, initialSha);
		assert.notEqual(marker.toSha, initialSha);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(homeDir, { recursive: true, force: true });
	}
});

test("SelfUpdateService.startAutoWatch automatically rebuilds web/dist in the background on file edit", async () => {
	const { dir, initialSha } = initTempRepo();
	try {
		let builds = 0;
		let reloadedMeta: { bootId: string; webVersion: number } | null = null;
		const svc = new SelfUpdateService({
			workdir: dir,
			bootSha: initialSha,
			supervisorActive: false,
			buildWeb: async (webDir) => {
				builds += 1;
				writeFileSync(join(webDir, "dist", "index.html"), `<html>dist-auto-${builds}</html>`);
				return { ok: true, output: "built" };
			},
			onReloaded: (_res, meta) => {
				reloadedMeta = meta;
			},
		});

		const stop = svc.startAutoWatch({ debounceMs: 80 });
		try {
			assert.equal(svc.getStatus().autoReloadActive, true);
			writeFileSync(join(dir, "web", "src", "App.svelte"), "<h1>auto-reloaded</h1>");
			// Wait for debounce + build to complete
			for (let i = 0; i < 40 && !reloadedMeta; i++) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.equal(builds, 1);
			assert.ok(reloadedMeta);
			assert.equal((reloadedMeta as { webVersion: number }).webVersion, 2);
			assert.equal(readFileSync(join(dir, "web", "dist", "index.html"), "utf8"), "<html>dist-auto-1</html>");
		} finally {
			stop();
		}
		assert.equal(svc.getStatus().autoReloadActive, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a broken control plane edit is refused, and the fix that follows it is picked up", async () => {
	const { dir, initialSha } = initTempRepo();
	const homeDir = mkdtempSync(join(tmpdir(), "vascular-home-"));
	const daemon = join(dir, "plexus", "src", "daemon.ts");
	const exits: number[] = [];
	const svc = new SelfUpdateService({
		workdir: dir,
		homeDir,
		bootSha: initialSha,
		supervisorActive: true,
		buildWeb: async () => ({ ok: true, output: "" }),
		onRequestProcessExit: (code) => exits.push(code),
	});
	const until = async (done: () => boolean) => {
		for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 50));
		assert.ok(done(), `gave up waiting; last result: ${JSON.stringify(svc.getStatus().lastResult)}`);
	};
	try {
		svc.startAutoWatch({ debounceMs: 30 });
		writeFileSync(daemon, 'import { gone } from "./missing.ts";\ngone();\n');
		await until(() => svc.getStatus().lastResult?.status === "failed");
		assert.match(svc.getStatus().lastResult!.message, /missing\.ts/);
		assert.deepEqual(exits, []);

		// Saved while a reload is being checked: must not be lost.
		const checking = svc.applyUpdate({ target: "all" });
		writeFileSync(daemon, "export const fixed = true;\n");
		await checking;
		await until(() => exits.length > 0);
		assert.equal(exits[0], PLEXUS_RELOAD_EXIT_CODE);
	} finally {
		svc.stopAutoWatch();
		rmSync(dir, { recursive: true, force: true });
		rmSync(homeDir, { recursive: true, force: true });
	}
});

test("supervise-plexus.sh survives a failed start and stops on a clean exit", () => {
	const dir = mkdtempSync(join(tmpdir(), "vascular-supervise-"));
	try {
		// Exits 1 (cannot start), then 42 (hot reload), then 0.
		const script = `echo x >> ${dir}/starts; case $(wc -l < ${dir}/starts) in 1) exit 1;; 2) exit 42;; *) exit 0;; esac`;
		execFileSync(join(import.meta.dirname, "..", "..", "scripts", "supervise-plexus.sh"), ["sh", "-c", script], {
			timeout: 15_000,
			stdio: "ignore",
		});
		assert.equal(readFileSync(join(dir, "starts"), "utf8"), "x\nx\nx\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
