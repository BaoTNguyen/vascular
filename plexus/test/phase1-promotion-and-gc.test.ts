import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
	commitPatchToTaskBranch,
	evaluatePromotionLag,
	filterChecksByPhase,
	landBranch,
	materializeTaskWorktree,
	parseChecksFromProjectToml,
	parsePublishPolicyFromProjectToml,
	promoteIntegrationBranch,
	pruneOrphanedWorktrees,
	PulseClient,
	taskBranchName,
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

test("Phase 1: publish policy and check phase parsing (pre_land vs post_land)", () => {
	const toml = `
version = 1
project = "vascular"

[publish]
mode = "push"
integration_branch = "dev"
release_branch = "main"

[env]
test = ["./ci", "fast"]

[checks.web]
command = ["npm", "run", "build"]
paths = ["web/"]
phase = "pre_land"

[checks.e2e]
command = ["npm", "run", "e2e"]
phase = "post_land"
`;
	const policy = parsePublishPolicyFromProjectToml(toml);
	assert.equal(policy.mode, "push");
	assert.equal(policy.integrationBranch, "dev");
	assert.equal(policy.releaseBranch, "main");

	const checks = parseChecksFromProjectToml(toml);
	assert.deepEqual(
		filterChecksByPhase(checks, "pre_land").map((c) => c.name),
		["test", "web"],
	);
	assert.deepEqual(
		filterChecksByPhase(checks, "post_land").map((c) => c.name),
		["e2e"],
	);

	// Fallback: if no check has explicit phase = "post_land", post_land runs all checks.
	const singlePhaseChecks = parseChecksFromProjectToml('[env]\ntest = ["./ci"]\n');
	assert.deepEqual(
		filterChecksByPhase(singlePhaseChecks, "post_land").map((c) => c.name),
		["test"],
	);
});

test("Phase 1: dev -> main promotion, local+origin sync, private isolation, lag circuit breaker, and merged branch pruning", async () => {
	const schema = `p1_promote_${process.pid}_${Date.now().toString(36)}`;
	const root = mkdtempSync(join(tmpdir(), "vascular-p1-promote-"));
	const repo = join(root, "repo");
	const remote = join(root, "origin.git");
	mkdirSync(repo, { recursive: true });

	const pool = new pg.Pool(pgConfig());
	const pulse = new PulseClient({ pool, schema, home: join(root, "home") });

	try {
		await pulse.ensureSchema();
		execFileSync("git", ["init", "--bare", "-q", "-b", "main", remote]);
		git(repo, ["init", "-q", "-b", "main"]);
		writeFileSync(
			join(repo, "vascular.toml"),
			[
				"version = 1",
				'project = "demo"',
				"[publish]",
				'mode = "push"',
				'integration_branch = "dev"',
				'release_branch = "main"',
				"[checks.full_e2e]",
				'command = ["echo", "e2e"]',
				'phase = "post_land"',
				"",
			].join("\n"),
		);
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "init"]);
		git(repo, ["remote", "add", "origin", remote]);
		git(repo, ["push", "-q", "origin", "main"]);
		// Create dev integration branch and switch human checkout to a personal branch so dev/main update atomically.
		git(repo, ["branch", "dev", "main"]);
		git(repo, ["push", "-q", "origin", "dev"]);
		git(repo, ["checkout", "-q", "-b", "bao/edit"]);
		// Dirty file in human checkout on personal branch must NEVER block dev or main.
		writeFileSync(join(repo, "README.md"), "my personal scratch edit\n");

		const baseSha = git(repo, ["rev-parse", "main"]);

		// Land commit 1 onto dev.
		const br1 = taskBranchName("p1-task-1");
		const patch1 = Buffer.from(
			"diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n base\n+feature 1\n",
			"utf8",
		);
		const sha1 = commitPatchToTaskBranch({
			repoDir: repo,
			baseCommit: baseSha,
			branchName: br1,
			runId: "p1-task-1",
			patchBytes: patch1,
		});
		const land1 = await landBranch(pool, pulse, {
			project: "demo",
			runId: "p1-task-1",
			repoDir: repo,
			remoteUrl: remote,
			baseBranch: "dev",
			branch: br1,
			publish: "push",
			expectedSha: sha1,
		});
		assert.equal(land1.status, "landed");
		// Merged ephemeral vascular/* branch was pruned automatically.
		assert.throws(() => git(repo, ["rev-parse", "--verify", `refs/heads/${br1}`]));
		// main is STILL untouched at baseSha; dev moved forward both locally and on origin.
		assert.equal(git(repo, ["rev-parse", "main"]), baseSha);
		assert.equal(git(repo, ["rev-parse", "dev"]), land1.commitSha);
		assert.equal(git(remote, ["rev-parse", "refs/heads/dev"]), land1.commitSha);
		assert.equal(git(remote, ["rev-parse", "refs/heads/main"]), baseSha);

		// Land commit 2 onto dev.
		const br2 = taskBranchName("p1-task-2");
		const patch2 = Buffer.from(
			"diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1,2 +1,3 @@\n base\n feature 1\n+feature 2\n",
			"utf8",
		);
		const sha2 = commitPatchToTaskBranch({
			repoDir: repo,
			baseCommit: land1.commitSha,
			branchName: br2,
			runId: "p1-task-2",
			patchBytes: patch2,
		});
		const land2 = await landBranch(pool, pulse, {
			project: "demo",
			runId: "p1-task-2",
			repoDir: repo,
			remoteUrl: remote,
			baseBranch: "dev",
			branch: br2,
			publish: "push",
			expectedSha: sha2,
		});
		assert.equal(land2.status, "landed");

		// Lag check: dev is 2 commits ahead of main.
		const lag = evaluatePromotionLag(repo, "dev", "main", 2);
		assert.equal(lag.lagCommits, 2);
		assert.equal(lag.exceedsLimit, true);

		// Gate 1 failure leaves main untouched and trips Promotion Lag Circuit Breaker (pauseAutoMerge=true).
		const failedPromo = await promoteIntegrationBranch(pool, pulse, {
			project: "demo",
			repoDir: repo,
			integrationBranch: "dev",
			releaseBranch: "main",
			remoteUrl: remote,
			push: true,
			maxLagCommits: 2,
			runGate1Check: async (_wd, _sha, checks) => {
				assert.deepEqual(
					checks.map((c) => c.name),
					["full_e2e"],
				);
				return { ok: false, reason: "playwright smoke failed" };
			},
		});
		assert.equal(failedPromo.status, "gate1_failed");
		assert.equal(failedPromo.pauseAutoMerge, true);
		assert.equal(git(repo, ["rev-parse", "main"]), baseSha);

		// Private project promotes local main cleanly and NEVER pushes to origin.
		const privatePromo = await promoteIntegrationBranch(pool, pulse, {
			project: "demo",
			repoDir: repo,
			integrationBranch: "dev",
			releaseBranch: "main",
			remoteUrl: remote,
			push: true,
			isPrivate: true,
			runGate1Check: async () => ({ ok: true }),
		});
		assert.equal(privatePromo.status, "promoted");
		assert.equal(privatePromo.pushed, false);
		assert.equal(privatePromo.commitsPromoted, 2);
		assert.equal(git(repo, ["rev-parse", "main"]), land2.commitSha);
		assert.equal(git(remote, ["rev-parse", "refs/heads/main"]), baseSha);

		// Reset local main back to baseSha to test non-private push promotion syncing both local + origin.
		git(repo, ["update-ref", "refs/heads/main", baseSha]);
		const publicPromo = await promoteIntegrationBranch(pool, pulse, {
			project: "demo",
			repoDir: repo,
			integrationBranch: "dev",
			releaseBranch: "main",
			remoteUrl: remote,
			push: true,
			isPrivate: false,
			runGate1Check: async () => ({ ok: true }),
		});
		assert.equal(publicPromo.status, "promoted");
		assert.equal(publicPromo.pushed, true);
		assert.equal(git(repo, ["rev-parse", "main"]), land2.commitSha);
		assert.equal(git(remote, ["rev-parse", "refs/heads/main"]), land2.commitSha);
		// Human's personal scratch edit on bao/edit is 100% untouched.
		assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "my personal scratch edit\n");

		// Repeat promotion returns up_to_date.
		const upToDate = await promoteIntegrationBranch(pool, pulse, {
			project: "demo",
			repoDir: repo,
			integrationBranch: "dev",
			releaseBranch: "main",
		});
		assert.equal(upToDate.status, "up_to_date");
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close().catch(() => {});
		rmSync(root, { recursive: true, force: true });
	}
});

test("Phase 1: pruneOrphanedWorktrees cleans old clean worktrees and merged vascular/* branches while preserving dirty/active ones", () => {
	const root = mkdtempSync(join(tmpdir(), "vascular-p1-gc-"));
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	try {
		git(repo, ["init", "-q", "-b", "main"]);
		writeFileSync(join(repo, "a.txt"), "hello\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "init"]);

		// 1. Old clean orphaned worktree -> should be pruned.
		const oldClean = materializeTaskWorktree(repo, "vascular/old-clean", "main");
		const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
		utimesSync(oldClean.worktreePath, oldTime, oldTime);

		// 2. Old dirty worktree -> must be preserved.
		const oldDirty = materializeTaskWorktree(repo, "vascular/old-dirty", "main");
		writeFileSync(join(oldDirty.worktreePath, "uncommitted.txt"), "keep me\n");
		utimesSync(oldDirty.worktreePath, oldTime, oldTime);

		// 3. Fresh clean worktree -> must be preserved.
		const freshClean = materializeTaskWorktree(repo, "vascular/fresh-clean", "main");

		// 4. Merged vascular/* branch (not checked out) -> should be pruned.
		git(repo, ["branch", "vascular/merged-orphan", "main"]);

		// 5. Unmerged vascular/* branch -> must be preserved.
		git(repo, ["checkout", "-q", "-b", "vascular/unmerged-work"]);
		writeFileSync(join(repo, "b.txt"), "wip\n");
		git(repo, ["add", "b.txt"]);
		git(repo, ["commit", "-qm", "wip"]);
		git(repo, ["checkout", "-q", "main"]);

		const res = pruneOrphanedWorktrees(repo, { maxAgeMs: 24 * 60 * 60 * 1000, baseBranch: "main" });
		assert.deepEqual(res.prunedWorktrees, [resolve(oldClean.worktreePath)]);
		assert.ok(res.prunedBranches.includes("vascular/old-clean"));
		assert.ok(res.prunedBranches.includes("vascular/merged-orphan"));
		assert.equal(existsSync(oldClean.worktreePath), false);
		assert.equal(existsSync(oldDirty.worktreePath), true);
		assert.equal(existsSync(freshClean.worktreePath), true);
		assert.ok(git(repo, ["rev-parse", "--verify", "refs/heads/vascular/unmerged-work"]));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Phase 1: supervise-plexus.sh records last_good_sha on healthy boot and auto-rolls back on crash after exit 42", async () => {
	const root = mkdtempSync(join(tmpdir(), "vascular-p1-sup-"));
	const repo = join(root, "repo");
	const stateDir = join(root, "state");
	mkdirSync(repo, { recursive: true });
	mkdirSync(stateDir, { recursive: true });

	let goodSha: string;
	const srv = createServer((_req, res) => {
		// Boot 1 checks out badSha before exiting 42, so boot 2 is unhealthy even before it starts.
		if (git(repo, ["rev-parse", "HEAD"]) === goodSha) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end('{"ok":true}');
		} else {
			res.writeHead(503);
			res.end("unhealthy");
		}
	});
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
	const port = (srv.address() as { port: number }).port;

	try {
		git(repo, ["init", "-q", "-b", "main"]);
		writeFileSync(join(repo, "version.txt"), "good\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "good"]);
		goodSha = git(repo, ["rev-parse", "HEAD"]);

		writeFileSync(join(repo, "version.txt"), "bad\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "bad"]);
		const badSha = git(repo, ["rev-parse", "HEAD"]);

		// Start on goodSha (branch main pointing to goodSha, with badSha on a branch).
		git(repo, ["branch", "bad-release", badSha]);
		git(repo, ["reset", "--hard", "-q", goodSha]);

		const counterFile = join(stateDir, "boot_count");
		const fakeDaemon = join(root, "fake-daemon.sh");
		writeFileSync(
			fakeDaemon,
			[
				"#!/usr/bin/env bash",
				"set -euo pipefail",
				`COUNT=$(($(cat "${counterFile}" 2>/dev/null || echo 0) + 1))`,
				`echo "$COUNT" > "${counterFile}"`,
				'if [[ "$COUNT" == "1" ]]; then',
				"  # Healthy boot 1 on goodSha: wait for supervisor healthcheck to record last_good_sha, then move to badSha and exit 42.",
				`  for _ in $(seq 1 40); do [[ -f "${stateDir}/last_good_sha" ]] && break; sleep 0.1; done`,
				`  git -C "${repo}" checkout -q "${badSha}"`,
				"  exit 42",
				'elif [[ "$COUNT" == "2" ]]; then',
				"  # Crash immediately on badSha before becoming healthy.",
				"  exit 1",
				"else",
				"  # Boot 3 should be rolled back to goodSha; exit 0 cleanly.",
				"  exit 0",
				"fi",
				"",
			].join("\n"),
			{ mode: 0o755 },
		);

		const supScript = fileURLToPath(new URL("../../scripts/supervise-plexus.sh", import.meta.url));
		const code = await new Promise<number>((resolveExit, reject) => {
			const child = spawn("bash", [supScript, fakeDaemon], {
				env: {
					...process.env,
					VASCULAR_REPO_DIR: repo,
					VASCULAR_SUPERVISOR_STATE_DIR: stateDir,
					VASCULAR_HEALTH_URL: `http://127.0.0.1:${port}/api/pulse/stats`,
					VASCULAR_HEALTH_TIMEOUT_S: "5",
					VASCULAR_ROLLBACK_ON_CRASH: "1",
					VASCULAR_SUPERVISOR_MAX_LOOPS: "5",
				},
				stdio: "pipe",
			});
			let stderr = "";
			child.stderr.on("data", (d) => (stderr += d.toString()));
			child.on("error", reject);
			child.on("exit", (c) => {
				if (c !== 0) reject(new Error(`supervisor exited ${c}: ${stderr}`));
				else resolveExit(c ?? 0);
			});
		});

		assert.equal(code, 0);
		assert.equal(readFileSync(join(stateDir, "last_good_sha"), "utf8").trim(), goodSha);
		assert.equal(git(repo, ["rev-parse", "HEAD"]), goodSha);
		const rollback = JSON.parse(readFileSync(join(stateDir, "last_rollback.json"), "utf8")) as {
			from: string;
			to: string;
			exit_code: number;
		};
		assert.equal(rollback.from, badSha);
		assert.equal(rollback.to, goodSha);
		assert.equal(rollback.exit_code, 1);
	} finally {
		srv.close();
		rmSync(root, { recursive: true, force: true });
	}
});
