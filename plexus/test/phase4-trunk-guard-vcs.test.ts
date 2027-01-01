import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import {
	bisectCulpritCommit,
	detectVcsBackend,
	FlakeTracker,
	GitTreeObjectBackend,
	PulseClient,
	revertCulpritOnIntegrationBranch,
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

test("Phase 4: FlakeTracker quarantines flaky tests and leaves deterministic failures unquarantined", async () => {
	const schema = `p4_flake_${process.pid}_${Date.now().toString(36)}`;
	const root = mkdtempSync(join(tmpdir(), "vascular-p4-flake-"));
	const pool = new pg.Pool(pgConfig());
	const pulse = new PulseClient({ pool, schema, home: join(root, "home") });

	try {
		await pulse.ensureSchema();
		const tracker = new FlakeTracker(pulse);

		// Deterministic failure (still fails on rerun) -> NOT quarantined.
		const det = await tracker.checkAndQuarantineFlake({
			project: "demo",
			testName: "tests/real_bug.test.ts",
			commitSha: "aaaa1111",
			rerunTest: async () => false,
		});
		assert.equal(det.flaky, false);
		assert.equal((await tracker.listQuarantined("demo")).length, 0);

		// Flaky test (passes on immediate rerun) -> quarantined and emits test.quarantined.
		const flk = await tracker.checkAndQuarantineFlake({
			project: "demo",
			testName: "tests/timing_flake.test.ts",
			commitSha: "aaaa1111",
			rerunTest: async () => true,
		});
		assert.equal(flk.flaky, true);
		assert.equal(flk.row?.flake_count, 1);
		assert.equal(flk.row?.quarantined, true);
		assert.equal((await tracker.listQuarantined("demo")).length, 1);

		// Unquarantine clears it cleanly.
		assert.equal(await tracker.unquarantine("demo", "tests/timing_flake.test.ts"), true);
		assert.equal((await tracker.listQuarantined("demo")).length, 0);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close().catch(() => {});
		await pool.end().catch(() => {});
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	}
});

test("Phase 4: bisectCulpritCommit pinpoints exact regression in O(log N) and revertCulpritOnIntegrationBranch enforces PM-6 migration guard & PM-7 circuit breaker", async () => {
	const schema = `p4_guard_${process.pid}_${Date.now().toString(36)}`;
	const root = mkdtempSync(join(tmpdir(), "vascular-p4-guard-"));
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	const pool = new pg.Pool(pgConfig());
	const pulse = new PulseClient({ pool, schema, home: join(root, "home") });

	try {
		await pulse.ensureSchema();
		git(repo, ["init", "-q", "-b", "main"]);
		writeFileSync(join(repo, "status.txt"), "ok\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "base"]);
		const mainSha = git(repo, ["rev-parse", "main"]);
		git(repo, ["checkout", "-q", "-b", "dev"]);

		// Build 8 commits on dev; commit #5 introduces `BROKEN` in status.txt.
		let culpritExpected = "";
		for (let i = 1; i <= 8; i += 1) {
			if (i === 5) {
				writeFileSync(join(repo, "status.txt"), "BROKEN\n");
			} else {
				writeFileSync(join(repo, `file_${i}.txt`), `v${i}\n`);
			}
			git(repo, ["add", "."]);
			git(repo, ["commit", "-qm", `commit ${i}\n\nVascular-Run: run-${i}`]);
			if (i === 5) culpritExpected = git(repo, ["rev-parse", "HEAD"]);
		}
		const devHead = git(repo, ["rev-parse", "dev"]);
		// Move checkout off dev so dev updates via atomic update-ref.
		git(repo, ["checkout", "-q", "-b", "human/dev", mainSha]);

		// 1. O(log N) bisector isolates exact commit #5 in <= 4 checks.
		const bisect = await bisectCulpritCommit(repo, mainSha, devHead, async (sha) => {
			const content = git(repo, ["show", `${sha}:status.txt`]);
			return content === "ok";
		});
		assert.equal(bisect.culpritSha, culpritExpected);
		assert.equal(bisect.totalRangeCommits, 8);
		assert.ok(bisect.commitsInspected <= 4, `expected <= 4 checks, got ${bisect.commitsInspected}`);

		// 2. Revert culprit on dev: restores status.txt == "ok", leaves main untouched, extracts originRunId.
		const rev1 = await revertCulpritOnIntegrationBranch(pool, pulse, {
			project: "demo",
			repoDir: repo,
			culpritSha: culpritExpected,
			integrationBranch: "dev",
			reason: "Gate 1 failed on status.txt",
		});
		assert.equal(rev1.status, "reverted");
		assert.equal(rev1.originRunId, "run-5");
		assert.equal(git(repo, ["show", "dev:status.txt"]), "ok");
		assert.equal(git(repo, ["rev-parse", "main"]), mainSha);

		// 3. PM-6 Migration Guard: commit touching migrations/*.sql is NEVER auto-reverted and pauses queue.
		git(repo, ["checkout", "-q", "dev"]);
		mkdirSync(join(repo, "migrations"), { recursive: true });
		writeFileSync(join(repo, "migrations/0099_add_col.sql"), "ALTER TABLE t ADD COLUMN x INT;\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "add migration\n\nVascular-Run: run-mig"]);
		const migSha = git(repo, ["rev-parse", "HEAD"]);
		git(repo, ["checkout", "-q", "human/dev"]);

		const migRes = await revertCulpritOnIntegrationBranch(pool, pulse, {
			project: "demo",
			repoDir: repo,
			culpritSha: migSha,
			integrationBranch: "dev",
			reason: "migration failed",
		});
		assert.equal(migRes.status, "blocked_migration");
		assert.deepEqual(migRes.migrationFiles, ["migrations/0099_add_col.sql"]);
		assert.equal((await pulse.getMergeQueueState("demo")).paused, true);

		// 4. PM-7 Revert Storm Circuit Breaker: after 2 reverts in 30m, 3rd attempt trips breaker & pauses queue.
		await pulse.setMergeQueuePaused("demo", false);
		git(repo, ["checkout", "-q", "dev"]);
		writeFileSync(join(repo, "extra1.txt"), "bad1\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "bad1"]);
		const bad1 = git(repo, ["rev-parse", "HEAD"]);
		writeFileSync(join(repo, "extra2.txt"), "bad2\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "bad2"]);
		const bad2 = git(repo, ["rev-parse", "HEAD"]);
		git(repo, ["checkout", "-q", "human/dev"]);

		const rev2 = await revertCulpritOnIntegrationBranch(pool, pulse, {
			project: "demo",
			repoDir: repo,
			culpritSha: bad1,
			integrationBranch: "dev",
			maxRevertsInWindow: 2,
			reason: "second regression",
		});
		assert.equal(rev2.status, "reverted");

		const rev3 = await revertCulpritOnIntegrationBranch(pool, pulse, {
			project: "demo",
			repoDir: repo,
			culpritSha: bad2,
			integrationBranch: "dev",
			maxRevertsInWindow: 2,
			reason: "third regression",
		});
		assert.equal(rev3.status, "circuit_breaker_tripped");
		assert.equal((await pulse.getMergeQueueState("demo")).paused, true);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close().catch(() => {});
		await pool.end().catch(() => {});
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	}
});

test("Phase 4: GitTreeObjectBackend performs zero-working-tree 3-way merges and detects conflicts cleanly", () => {
	const root = mkdtempSync(join(tmpdir(), "vascular-p4-vcs-"));
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	try {
		git(repo, ["init", "-q", "-b", "main"]);
		writeFileSync(join(repo, "shared.txt"), "base\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "base"]);
		const baseSha = git(repo, ["rev-parse", "HEAD"]);

		// Branch A adds a.txt
		git(repo, ["checkout", "-q", "-b", "br-a", baseSha]);
		writeFileSync(join(repo, "a.txt"), "from A\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "A"]);
		const shaA = git(repo, ["rev-parse", "HEAD"]);

		// Branch B adds b.txt (disjoint from A)
		git(repo, ["checkout", "-q", "-b", "br-b", baseSha]);
		writeFileSync(join(repo, "b.txt"), "from B\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "B"]);
		const shaB = git(repo, ["rev-parse", "HEAD"]);

		// Branch C edits shared.txt; Branch D edits shared.txt differently (conflict)
		git(repo, ["checkout", "-q", "-b", "br-c", baseSha]);
		writeFileSync(join(repo, "shared.txt"), "from C\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "C"]);
		const shaC = git(repo, ["rev-parse", "HEAD"]);

		git(repo, ["checkout", "-q", "-b", "br-d", baseSha]);
		writeFileSync(join(repo, "shared.txt"), "from D\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "D"]);
		const shaD = git(repo, ["rev-parse", "HEAD"]);

		const vcs = new GitTreeObjectBackend();
		assert.equal(detectVcsBackend(false).name, "git-tree");

		// Clean zero-I/O tree merge of A + B.
		const cleanMerge = vcs.mergeTree(repo, baseSha, shaA, shaB);
		assert.equal(cleanMerge.ok, true);
		const mergedCommit = vcs.commitTree(repo, cleanMerge.treeSha, shaA, "merge A+B");
		assert.equal(git(repo, ["show", `${mergedCommit}:a.txt`]), "from A");
		assert.equal(git(repo, ["show", `${mergedCommit}:b.txt`]), "from B");

		// Conflicting tree merge of C + D reports exact conflicting file without touching working tree.
		const conflictMerge = vcs.mergeTree(repo, baseSha, shaC, shaD);
		assert.equal(conflictMerge.ok, false);
		assert.deepEqual(conflictMerge.conflictingFiles, ["shared.txt"]);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	}
});
