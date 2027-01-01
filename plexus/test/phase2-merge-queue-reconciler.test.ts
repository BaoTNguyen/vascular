import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import {
	binaryTreeBatch,
	classifyMergeLane,
	MergeQueueService,
	PasskeyApprovalStore,
	PulseClient,
	reconcileCandidate,
	startManagerServer,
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

function initRepo(root: string): string {
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	git(repo, ["init", "-q", "-b", "dev"]);
	mkdirSync(join(repo, "web/src"), { recursive: true });
	mkdirSync(join(repo, "crates/core/src"), { recursive: true });
	writeFileSync(
		join(repo, "vascular.toml"),
		[
			"version = 1",
			'project = "demo"',
			"[checks.web]",
			'command = ["echo", "web"]',
			'paths = ["web/"]',
			'phase = "pre_land"',
			"[checks.rust]",
			'command = ["echo", "rust"]',
			'paths = ["crates/"]',
			'phase = "pre_land"',
			"",
		].join("\n"),
	);
	writeFileSync(join(repo, "web/src/app.ts"), "export const v = 0;\n");
	writeFileSync(join(repo, "crates/core/src/lib.rs"), "pub fn v() -> i32 { 0 }\n");
	writeFileSync(join(repo, "shared.txt"), "line1\nline2\nline3\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-qm", "init"]);
	// Detach or switch to a personal branch so `dev` updates via atomic update-ref.
	git(repo, ["checkout", "-q", "-b", "human/dev"]);
	return repo;
}

function makeBranchCommit(repo: string, baseRef: string, branch: string, files: Record<string, string>, msg: string): string {
	git(repo, ["checkout", "-q", "-B", branch, baseRef]);
	for (const [rel, content] of Object.entries(files)) {
		const full = join(repo, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content);
	}
	git(repo, ["add", "."]);
	git(repo, ["commit", "-qm", msg]);
	const sha = git(repo, ["rev-parse", "HEAD"]);
	git(repo, ["checkout", "-q", "human/dev"]);
	return sha;
}

test("Phase 2: classifyMergeLane separates disjoint scopes and pins migrations/contracts/lockfiles to serial_critical", () => {
	const root = mkdtempSync(join(tmpdir(), "vascular-p2-lane-"));
	try {
		const repo = initRepo(root);
		const checks: LymphCheckSpec[] = [
			{ name: "web", command: ["echo", "web"], parser: "exit_code", blocking: true, paths: ["web/"], phase: "pre_land" },
			{ name: "rust", command: ["echo", "rust"], parser: "exit_code", blocking: true, paths: ["crates/"], phase: "pre_land" },
		];

		const webSha = makeBranchCommit(repo, "dev", "vascular/web-1", { "web/src/app.ts": "export const v = 1;\n" }, "web");
		const rustSha = makeBranchCommit(repo, "dev", "vascular/rust-1", { "crates/core/src/lib.rs": "pub fn v() -> i32 { 1 }\n" }, "rust");
		const migSha = makeBranchCommit(repo, "dev", "vascular/mig-1", { "migrations/001.sql": "CREATE TABLE t(id INT);\n" }, "mig");
		const lockSha = makeBranchCommit(repo, "dev", "vascular/lock-1", { "Cargo.lock": "# lock\n" }, "lock");
		const mixedSha = makeBranchCommit(
			repo,
			"dev",
			"vascular/mixed-1",
			{ "web/src/app.ts": "export const v = 2;\n", "crates/core/src/lib.rs": "pub fn v() -> i32 { 2 }\n" },
			"mixed",
		);

		assert.equal(classifyMergeLane(repo, "dev", webSha, checks), "scope:web");
		assert.equal(classifyMergeLane(repo, "dev", rustSha, checks), "scope:rust");
		assert.equal(classifyMergeLane(repo, "dev", migSha, checks), "serial_critical");
		assert.equal(classifyMergeLane(repo, "dev", lockSha, checks), "serial_critical");
		assert.equal(classifyMergeLane(repo, "dev", mixedSha, checks), "default");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Phase 2: binaryTreeBatch isolates a single bad commit in O(log N) verifications", async () => {
	const items = ["c1", "c2", "c3", "c4", "c5-bad", "c6", "c7", "c8"];
	const res = await binaryTreeBatch(items, async (batch) => !batch.includes("c5-bad"));
	assert.deepEqual(res.failed, ["c5-bad"]);
	assert.equal(res.passed.length, 7);
	assert.ok(res.verificationsRun < items.length, `expected < ${items.length}, got ${res.verificationsRun}`);
});

test("Phase 2: reconciler resolves conflicts via Stage 2b agent and enforces PM-4 out-of-scope & blast-radius escalation", async () => {
	const root = mkdtempSync(join(tmpdir(), "vascular-p2-rec-"));
	try {
		const repo = initRepo(root);
		const baseSha = git(repo, ["rev-parse", "dev"]);
		const oursSha = makeBranchCommit(repo, "dev", "vascular/a", { "shared.txt": "line1-A\nline2\nline3\n" }, "A");
		const theirsSha = makeBranchCommit(repo, "dev", "vascular/b", { "shared.txt": "line1-B\nline2\nline3\n" }, "B");

		// 1. Clean in-scope reconciliation -> reconciled.
		const okRes = await reconcileCandidate({
			repoDir: repo,
			project: "demo",
			runId: "rec-ok",
			baseSha,
			oursSha,
			theirsSha,
			structuralMergeBin: null,
			reconcileAgent: async ({ workDir, conflictingFiles }) => {
				assert.deepEqual(conflictingFiles, ["shared.txt"]);
				writeFileSync(join(workDir, "shared.txt"), "line1-A-and-B\nline2\nline3\n");
				return { ok: true };
			},
		});
		assert.equal(okRes.status, "reconciled");
		assert.equal(okRes.method, "agent");
		assert.equal(git(repo, ["show", `${okRes.reconciledSha}:shared.txt`]), "line1-A-and-B\nline2\nline3");

		// 2. PM-4 Scope creep: reconciler touches an out-of-scope file -> MUST escalate to needs_approval.
		const creepRes = await reconcileCandidate({
			repoDir: repo,
			project: "demo",
			runId: "rec-creep",
			baseSha,
			oursSha,
			theirsSha,
			structuralMergeBin: null,
			reconcileAgent: async ({ workDir }) => {
				writeFileSync(join(workDir, "shared.txt"), "line1-A-and-B\nline2\nline3\n");
				writeFileSync(join(workDir, "sneaky-extra.ts"), "export const x = 1;\n");
				return { ok: true };
			},
		});
		assert.equal(creepRes.status, "needs_approval");
		assert.deepEqual(creepRes.outOfScopeFiles, ["sneaky-extra.ts"]);
		assert.match(creepRes.reason, /out-of-scope/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Phase 2: MergeQueueService runs disjoint lanes in parallel, speculates up to depth 4, evicts failing #2, and re-speculates #3 cleanly", async () => {
	const schema = `p2_mq_${process.pid}_${Date.now().toString(36)}`;
	const root = mkdtempSync(join(tmpdir(), "vascular-p2-mq-"));
	const pool = new pg.Pool(pgConfig());
	const pulse = new PulseClient({ pool, schema, home: join(root, "home") });
	const mq = new MergeQueueService(pool, pulse);

	try {
		await pulse.ensureSchema();
		const repo = initRepo(root);

		// 1. Disjoint parallel lanes (scope:web + scope:rust) run concurrently and both land.
		const webSha = makeBranchCommit(repo, "dev", "vascular/web-p", { "web/src/app.ts": "export const v = 10;\n" }, "web-p");
		const rustSha = makeBranchCommit(repo, "dev", "vascular/rust-p", { "crates/core/src/lib.rs": "pub fn v() -> i32 { 10 }\n" }, "rust-p");
		await mq.enqueue({ project: "demo", goalId: "g1", runId: "web-p", branch: "vascular/web-p", candidateSha: webSha, repoDir: repo, baseBranch: "dev" });
		await mq.enqueue({ project: "demo", goalId: "g2", runId: "rust-p", branch: "vascular/rust-p", candidateSha: rustSha, repoDir: repo, baseBranch: "dev" });

		let inFlight = 0;
		let peakInFlight = 0;
		const parallelReports = await mq.processProject("demo", {
			repoDir: repo,
			baseBranch: "dev",
			structuralMergeBin: null,
			verifyCandidate: async () => {
				inFlight += 1;
				peakInFlight = Math.max(peakInFlight, inFlight);
				await new Promise((r) => setTimeout(r, 60));
				inFlight -= 1;
				return { ok: true };
			},
		});
		assert.equal(parallelReports.length, 2);
		assert.ok(peakInFlight >= 2, `expected parallel lane concurrency >= 2, got ${peakInFlight}`);
		assert.equal(git(repo, ["show", "dev:web/src/app.ts"]), "export const v = 10;");
		assert.equal(git(repo, ["show", "dev:crates/core/src/lib.rs"]), "pub fn v() -> i32 { 10 }");

		// 2. Speculative stack of 3 commits in `default` lane where #2 fails Gate 0:
		// #1 lands, #2 is evicted, #3 automatically re-speculates on #1 and lands.
		const s1 = makeBranchCommit(repo, "dev", "vascular/s1", { "f1.txt": "1\n" }, "s1");
		const s2 = makeBranchCommit(repo, "dev", "vascular/s2", { "f2.txt": "bad\n" }, "s2");
		const s3 = makeBranchCommit(repo, "dev", "vascular/s3", { "f3.txt": "3\n" }, "s3");
		await mq.enqueue({ project: "demo", goalId: "g3", runId: "s1", branch: "vascular/s1", candidateSha: s1, repoDir: repo, baseBranch: "dev", lane: "default" });
		await mq.enqueue({ project: "demo", goalId: "g3", runId: "s2", branch: "vascular/s2", candidateSha: s2, repoDir: repo, baseBranch: "dev", lane: "default" });
		await mq.enqueue({ project: "demo", goalId: "g3", runId: "s3", branch: "vascular/s3", candidateSha: s3, repoDir: repo, baseBranch: "dev", lane: "default" });

		const specReport = await mq.processLane("demo", "default", {
			repoDir: repo,
			baseBranch: "dev",
			maxSpeculativeDepth: 4,
			structuralMergeBin: null,
			verifyCandidate: async ({ entry }) => {
				if (entry.run_id === "s2") return { ok: false, reason: "unit test failed in s2" };
				return { ok: true };
			},
		});
		assert.equal(specReport.landed.length, 2);
		assert.equal(specReport.evicted.length, 1);
		assert.match(specReport.evicted[0]!.reason, /unit test failed in s2/);
		assert.equal(specReport.speculativeWaves, 2);
		assert.equal(git(repo, ["show", "dev:f1.txt"]), "1");
		assert.equal(git(repo, ["show", "dev:f3.txt"]), "3");
		assert.throws(() => git(repo, ["show", "dev:f2.txt"]));

		// 3. HTTP API endpoints for Merge Queue observability & controls.
		const srv = await startManagerServer({
			pool,
			pulse,
			approvals: new PasskeyApprovalStore(),
			defaultWorkdir: repo,
		});
		try {
			const e4 = await mq.enqueue({ project: "demo", goalId: "g4", runId: "s4", branch: "vascular/s4", candidateSha: s1, repoDir: repo, baseBranch: "dev", lane: "scope:web" });

			const listRes = await fetch(`${srv.url}/api/merge-queue?project=demo`);
			assert.equal(listRes.status, 200);
			const listBody = (await listRes.json()) as { entries: { entry_id: string }[]; paused: boolean };
			assert.ok(listBody.entries.some((e) => e.entry_id === e4.entry_id));
			assert.equal(listBody.paused, false);

			const pauseRes = await fetch(`${srv.url}/api/merge-queue/pause`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ project: "demo", paused: true, reason: "maintenance" }),
			});
			assert.equal(pauseRes.status, 200);

			const serialRes = await fetch(`${srv.url}/api/merge-queue/${encodeURIComponent(e4.entry_id)}/force-serial`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			assert.equal(serialRes.status, 200);
			const serialBody = (await serialRes.json()) as { entry: { lane: string } };
			assert.equal(serialBody.entry.lane, "serial_critical");

			const evictRes = await fetch(`${srv.url}/api/merge-queue/${encodeURIComponent(e4.entry_id)}/evict`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ reason: "operator evicted" }),
			});
			assert.equal(evictRes.status, 200);
			const evictBody = (await evictRes.json()) as { entry: { status: string } };
			assert.equal(evictBody.entry.status, "evicted");
		} finally {
			await srv.close();
		}
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close().catch(() => {});
		await pool.end().catch(() => {});
		rmSync(root, { recursive: true, force: true });
	}
});
