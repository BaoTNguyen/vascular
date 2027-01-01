import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
	cleanupWarmTargetOverlay,
	computeAffectedCrates,
	computeCheckCacheKey,
	detectFastRustToolchain,
	parseChecksFromProjectToml,
	parseCrateDepsFromProjectToml,
	prepareWarmTargetOverlay,
	promoteIntegrationBranch,
	PulseClient,
	runVerificationPipeline,
	TiaCheckCache,
	type HeartdClient,
	type LymphCheckSpec,
} from "../src/index.ts";

function pgConfig() {
	return {
		host: "/var/run/postgresql",
		database: process.env.PGDATABASE ?? "vascular_test",
		max: 4,
	};
}

function git(dir: string, args: string[]): string {
	return execFileSync(
		"git",
		["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@vascular.local", ...args],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

test("Phase 3: crate-graph dependency slicing parses real vascular.toml and computes transitive affected crates", () => {
	const tomlText = readFileSync(fileURLToPath(new URL("../../vascular.toml", import.meta.url)), "utf8");
	const deps = parseCrateDepsFromProjectToml(tomlText);
	assert.ok(Array.isArray(deps["vascular-contracts"]));
	assert.ok(deps["heartd"]?.includes("vascular-policy"));

	// Leaf quality crate -> affects only vascular-quality and vascular CLI (skips heartd, policy, pulse, config).
	assert.deepEqual(
		computeAffectedCrates(["crates/quality/src/lib.rs"], deps),
		["vascular", "vascular-quality"],
	);

	// Policy crate -> affects vascular-policy and heartd (skips vascular CLI, quality, config).
	assert.deepEqual(
		computeAffectedCrates(["crates/policy/src/lib.rs"], deps),
		["heartd", "vascular-policy"],
	);

	// Shared contracts crate -> affects all 7 workspace crates.
	const allAffected = computeAffectedCrates(["crates/contracts/src/lib.rs"], deps);
	assert.equal(allAffected?.length, 7);

	// Root Cargo.lock or non-crate file -> safe fallback returns null (= run full workspace).
	assert.equal(computeAffectedCrates(["Cargo.lock"], deps), null);
	assert.equal(computeAffectedCrates(["crates/policy/src/lib.rs", "contracts/schemas/run.json"], deps), null);
});

test("Phase 3: content-addressed TIA cache hits across unrelated commits, busts on input/global changes, and isolates projects", async () => {
	const schema = `p3_tia_${process.pid}_${Date.now().toString(36)}`;
	const root = mkdtempSync(join(tmpdir(), "vascular-p3-tia-"));
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	const pool = new pg.Pool(pgConfig());
	const pulse = new PulseClient({ pool, schema, home: join(root, "home") });

	try {
		await pulse.ensureSchema();
		git(repo, ["init", "-q", "-b", "main"]);
		mkdirSync(join(repo, "web/src"), { recursive: true });
		mkdirSync(join(repo, "crates/core"), { recursive: true });
		writeFileSync(join(repo, "Cargo.lock"), "v1\n");
		writeFileSync(join(repo, "web/src/App.svelte"), "<h1>v1</h1>\n");
		writeFileSync(join(repo, "crates/core/lib.rs"), "pub fn a() {}\n");
		writeFileSync(
			join(repo, "vascular.toml"),
			[
				"version = 1",
				'project = "demo"',
				"[checks.web]",
				'command = ["npm", "run", "build"]',
				'paths = ["web/"]',
				'inputs = ["web/"]',
				'phase = "pre_land"',
				"",
			].join("\n"),
		);
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "c1"]);
		const sha1 = git(repo, ["rev-parse", "HEAD"]);

		const checks = parseChecksFromProjectToml(readFileSync(join(repo, "vascular.toml"), "utf8"));
		const webCheck: LymphCheckSpec = checks.find((c) => c.name === "web")!;
		assert.deepEqual(webCheck.inputs, ["web/"]);

		// Commit 2: touches ONLY crates/core/lib.rs -> web/ tree hash & global salt are UNCHANGED.
		writeFileSync(join(repo, "crates/core/lib.rs"), "pub fn a() { 1 }\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "c2-crates-only"]);
		const sha2 = git(repo, ["rev-parse", "HEAD"]);

		const k1 = computeCheckCacheKey({ project: "demo", repoDir: repo, commitSha: sha1, check: webCheck, toolchainHash: "vascular-dev:0" });
		const k2 = computeCheckCacheKey({ project: "demo", repoDir: repo, commitSha: sha2, check: webCheck, toolchainHash: "vascular-dev:0" });
		assert.equal(k1.cacheKey, k2.cacheKey, "unrelated crates/ commit must hit web check cache");
		const kNewImg = computeCheckCacheKey({ project: "demo", repoDir: repo, commitSha: sha1, check: webCheck, toolchainHash: "vascular-dev:1" });
		assert.notEqual(k1.cacheKey, kNewImg.cacheKey, "different sandbox image must bust cache");

		// PM-9 Project isolation: same repo & commit under a different project name MUST have a different key.
		const kOtherProj = computeCheckCacheKey({ project: "other-proj", repoDir: repo, commitSha: sha1, check: webCheck });
		assert.notEqual(k1.cacheKey, kOtherProj.cacheKey);

		// Commit 3: touches web/src/App.svelte -> busts web check cache.
		writeFileSync(join(repo, "web/src/App.svelte"), "<h1>v2</h1>\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "c3-web"]);
		const sha3 = git(repo, ["rev-parse", "HEAD"]);
		const k3 = computeCheckCacheKey({ project: "demo", repoDir: repo, commitSha: sha3, check: webCheck });
		assert.notEqual(k1.cacheKey, k3.cacheKey);

		// Commit 4: touches root Cargo.lock (PM-5 global invalidation set) -> busts ALL check caches.
		writeFileSync(join(repo, "Cargo.lock"), "v2\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "c4-lock"]);
		const sha4 = git(repo, ["rev-parse", "HEAD"]);
		const k4 = computeCheckCacheKey({ project: "demo", repoDir: repo, commitSha: sha4, check: webCheck });
		assert.notEqual(k3.cacheKey, k4.cacheKey);

		// Record cached pass for sha1, then verify runVerificationPipeline short-circuits sha2 with 0 sandbox calls!
		const tia = new TiaCheckCache(pulse);
		await tia.recordPass({ project: "demo", checkName: "web", commitSha: sha1, key: k1 });
		const neverCalledHeartd = {
			runStart: async () => {
				throw new Error("heartd sandbox must NOT be invoked on full TIA cache hit");
			},
		} as unknown as HeartdClient;
		const summary = await runVerificationPipeline({
			project: "demo",
			parentRunId: "p3-run-cached",
			baseCommit: sha2,
			vascularCommit: sha2,
			briefDir: root,
			image: "vascular-dev:0",
			checks: [webCheck],
			heartd: neverCalledHeartd,
			pulse,
			repoDir: repo,
		});
		assert.equal(summary.passed, true);
		assert.equal(summary.verdicts.length, 1);
		assert.equal(summary.verdicts[0]?.cached, true);

		// PM-5 Cache Integrity Audit: failing uncached Gate 1 on dev flushes cache and emits cache.false_green.
		git(repo, ["branch", "dev", sha4]);
		git(repo, ["update-ref", "refs/heads/main", sha1]);
		await tia.recordPass({ project: "demo", checkName: "web", commitSha: sha4, key: k4 });
		const promoFail = await promoteIntegrationBranch(pool, pulse, {
			project: "demo",
			repoDir: repo,
			integrationBranch: "dev",
			releaseBranch: "main",
			runGate1Check: async () => ({ ok: false, reason: "uncached E2E caught regression" }),
		});
		assert.equal(promoFail.status, "gate1_failed");
		// Cache for demo must be flushed now!
		const afterFlush = await tia.lookup({ project: "demo", repoDir: repo, commitSha: sha4, check: webCheck });
		assert.equal(afterFlush.hit, false);
		const fgEvents = await pool.query<{ kind: string }>(
			`SELECT kind FROM "${schema}".events WHERE project = 'demo' AND kind = 'cache.false_green'`,
		);
		assert.equal(fgEvents.rowCount, 1);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close().catch(() => {});
		await pool.end().catch(() => {});
		rmSync(root, { recursive: true, force: true });
	}
});

test("Phase 3: warm target overlay isolates per project, preserves lowerdir, cleans up scratch, and detects Rust toolchain", () => {
	const root = mkdtempSync(join(tmpdir(), "vascular-p3-overlay-"));
	try {
		const cacheBaseDir = join(root, "target-cache");
		const lowerDir = join(cacheBaseDir, "demo", "target");
		mkdirSync(lowerDir, { recursive: true });
		writeFileSync(join(lowerDir, "marker.rlib"), "warm-artifact\n");

		const handle = prepareWarmTargetOverlay({ project: "demo", cacheBaseDir });
		assert.ok(["fuse-overlayfs", "cow-copy"].includes(handle.mode));
		assert.equal(readFileSync(join(handle.targetDir, "marker.rlib"), "utf8"), "warm-artifact\n");

		// Writing inside sandbox targetDir must NOT mutate the shared read-only lowerdir.
		writeFileSync(join(handle.targetDir, "ephemeral.o"), "sandbox-only\n");
		assert.equal(existsSync(join(lowerDir, "ephemeral.o")), false);

		cleanupWarmTargetOverlay(handle);
		assert.equal(existsSync(handle.scratchRoot), false);
		assert.equal(readFileSync(join(lowerDir, "marker.rlib"), "utf8"), "warm-artifact\n");

		// Private project with no warm cache gets a clean isolated dir (never borrows another project's cache).
		const privHandle = prepareWarmTargetOverlay({ project: "private-client", cacheBaseDir });
		assert.equal(privHandle.mode, "isolated-dir");
		assert.equal(existsSync(join(privHandle.targetDir, "marker.rlib")), false);
		cleanupWarmTargetOverlay(privHandle);

		const tc = detectFastRustToolchain();
		assert.ok(["mold", "lld", "default"].includes(tc.linker));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
