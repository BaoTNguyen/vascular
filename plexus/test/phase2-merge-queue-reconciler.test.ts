import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import {
	binaryTreeBatch,
	classifyMergeLane,
	MergeQueueService,
	mergeOrAsk,
	parseFactoryRoutingConfig,
	PasskeyApprovalStore,
	PulseClient,
	reconcileCandidate,
	startManagerServer,
	type LymphCheckSpec,
} from "../src/index.ts";
import { CardService, PreferencesService } from "../src/cards.ts";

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
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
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
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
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
		let releaseBarrier: (() => void) | undefined;
		const bothEntered = new Promise<void>((resolveBarrier) => {
			releaseBarrier = resolveBarrier;
		});
		const parallelReports = await mq.processProject("demo", {
			repoDir: repo,
			baseBranch: "dev",
			structuralMergeBin: null,
			verifyCandidate: async () => {
				inFlight += 1;
				peakInFlight = Math.max(peakInFlight, inFlight);
				if (inFlight >= 2) releaseBarrier?.();
				await Promise.race([bothEntered, new Promise((r) => setTimeout(r, 1_500))]);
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

			// 4. GET /api/merge-queue?project=all surfaces paused projects accurately.
			const allRes = await fetch(`${srv.url}/api/merge-queue?project=all`);
			assert.equal(allRes.status, 200);
			const allBody = (await allRes.json()) as { paused: boolean; pausedProjects: string[] };
			assert.equal(allBody.paused, true);
			assert.deepEqual(allBody.pausedProjects, ["demo"]);

			// 5. Crash recovery resets in-flight reconciling/verifying_gate0 rows back to queued.
			const e5 = await mq.enqueue({ project: "demo", goalId: "g5", runId: "s5", branch: "vascular/s5", candidateSha: s3, repoDir: repo, baseBranch: "dev", lane: "default" });
			await pulse.updateMergeQueueEntry(e5.entry_id, { status: "verifying_gate0", speculativeBaseSha: s1 });
			const recovered = await mq.recoverStaleInFlight("demo");
			assert.equal(recovered, 1);
			const afterRec = await pulse.getMergeQueueEntry(e5.entry_id);
			assert.equal(afterRec?.status, "queued");
			assert.equal(afterRec?.speculative_base_sha, null);

			// 6. POST /api/projects/:name/promote handles missing release/integration branch cleanly (no 500).
			const singleBranchRepo = join(root, "single-branch");
			mkdirSync(singleBranchRepo, { recursive: true });
			git(singleBranchRepo, ["init", "-q", "-b", "main"]);
			writeFileSync(join(singleBranchRepo, "README.md"), "only main\n");
			git(singleBranchRepo, ["add", "."]);
			git(singleBranchRepo, ["commit", "-qm", "init"]);
			await pulse.registerProject({ name: "solo", repoPath: singleBranchRepo, defaultBranch: "main" });

			const promoMissingRes = await fetch(`${srv.url}/api/projects/solo/promote`, { method: "POST", body: "{}" });
			assert.equal(promoMissingRes.status, 200);
			const promoMissingBody = (await promoMissingRes.json()) as { ok: boolean; result: { status: string } };
			assert.equal(promoMissingBody.ok, false);
			assert.equal(promoMissingBody.result.status, "missing_branch");

			// 7. DELETE /api/projects/:name refuses with 409 while runs are active, succeeds with ?force=1,
			// and cleans up merge_queue rows and mirror symlink.
			await pulse.registerProject({ name: "demo", repoPath: repo, defaultBranch: "dev" });
			await pool.query(
				`INSERT INTO "${schema}".runs (run_id, idempotency_key, project, seat_id, status, manifest_hash, manifest)
				 VALUES ('active-run-1', 'idem-active-1', 'demo', 'codex-primary', 'running', 'h', '{}'::jsonb)`,
			);
			const prevHome = process.env.VASCULAR_HOME;
			process.env.VASCULAR_HOME = join(root, "home");
			mkdirSync(join(root, "home", "mirrors"), { recursive: true });
			const mirrorPath = join(root, "home", "mirrors", "demo");
			symlinkSync(repo, mirrorPath);
			try {
				const blockedDel = await fetch(`${srv.url}/api/projects/demo`, { method: "DELETE" });
				assert.equal(blockedDel.status, 409);

				const forcedDel = await fetch(`${srv.url}/api/projects/demo?force=1`, { method: "DELETE" });
				assert.equal(forcedDel.status, 200);
				assert.equal(existsSync(mirrorPath), false);
				assert.equal((await pulse.listMergeQueue("demo")).length, 0);
			} finally {
				if (prevHome === undefined) delete process.env.VASCULAR_HOME;
				else process.env.VASCULAR_HOME = prevHome;
			}

			// 8. mergeOrAsk respects merge_queue pause and lands cleanly once resumed.
			await new PreferencesService(pool, schema).ensureSchema();
			await new CardService(pool, schema).ensureSchema();
			await mq.setPaused("pause-proj", true, "hold landings");
			const pauseSha = makeBranchCommit(repo, "dev", "vascular/pause-1", { "paused.txt": "ok\n" }, "pause-1\n\nVascular-Run: pause-1");
			const pendingLand = mergeOrAsk(
				{ pool, pulse, pulseSchema: schema, workdir: repo, cardPollMs: 30, routing: parseFactoryRoutingConfig("") },
				{ project: "pause-proj", goalId: "gp", runId: "pause-1", title: "pause-1", spec: "test pause", branch: "vascular/pause-1", sha: pauseSha, checks: [] },
				"local",
				"dev",
				"local",
			);
			await new Promise((r) => setTimeout(r, 120));
			// Still held while paused!
			assert.throws(() => git(repo, ["show", "dev:paused.txt"]));
			await mq.setPaused("pause-proj", false);
			const landedAfterResume = await pendingLand;
			assert.ok("landed" in landedAfterResume);
			assert.equal(git(repo, ["show", "dev:paused.txt"]), "ok");
		} finally {
			await srv.close();
		}
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close().catch(() => {});
		await pool.end().catch(() => {});
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	}
});
