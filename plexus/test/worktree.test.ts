import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { classifyFailure, decideNextAction } from "../src/convergence.ts";
import { landBranch } from "../src/land.ts";
import { isTranscriptInfraFailure, parsePublishModeFromProjectToml } from "../src/lymph.ts";
import { PulseClient } from "../src/pulse.ts";
import { buildRexTakeoverArgs, launchRexTakeover } from "../src/rex.ts";
import {
	commitPatchToTaskBranch,
	ensureMergeWorktree,
	inspectWorktreeChanges,
	listWorktrees,
	materializeTaskWorktree,
	removeWorktree,
	taskBranchName,
} from "../src/worktree.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function initHostRepo(baseDir: string): string {
	const repoDir = join(baseDir, "vascular");
	execFileSync("git", ["init", "-q", "-b", "main", repoDir], { stdio: "pipe" });
	git(repoDir, ["config", "user.name", "test-user"]);
	git(repoDir, ["config", "user.email", "test@vascular.invalid"]);
	writeFileSync(join(repoDir, "README.md"), "hello\n");
	git(repoDir, ["add", "."]);
	git(repoDir, ["commit", "-q", "-m", "initial"]);
	return repoDir;
}

test("worktree: commitPatchToTaskBranch, materializeTaskWorktree, inspectWorktreeChanges, and removeWorktree", () => {
	const root = mkdtempSync(join(tmpdir(), "vsc-wt-test-"));
	try {
		const repoDir = initHostRepo(root);
		const baseCommit = git(repoDir, ["rev-parse", "HEAD"]);
		const branch = taskBranchName("goal-42-m1");
		assert.equal(branch, "vascular/goal-42-m1");

		const patch = Buffer.from(
			[
				"diff --git a/README.md b/README.md",
				"--- a/README.md",
				"+++ b/README.md",
				"@@ -1 +1,2 @@",
				" hello",
				"+world",
				"",
			].join("\n"),
			"utf8",
		);

		const sha1 = commitPatchToTaskBranch({
			repoDir,
			baseCommit,
			branchName: branch,
			runId: "goal-42-m1",
			patchBytes: patch,
		});
		assert.equal(sha1.length, 40);
		assert.notEqual(sha1, baseCommit);

		// Crash-idempotent: calling again returns the exact same commit SHA.
		const sha2 = commitPatchToTaskBranch({
			repoDir,
			baseCommit,
			branchName: branch,
			runId: "goal-42-m1",
			patchBytes: patch,
		});
		assert.equal(sha2, sha1);

		// Materialize host takeover worktree at ../vascular.worktrees/<slug>.
		const wt = materializeTaskWorktree(repoDir, branch);
		assert.ok(existsSync(wt.worktreePath));
		assert.equal(wt.branch, branch);
		assert.equal(wt.headSha, sha1);
		assert.equal(readFileSync(join(wt.worktreePath, "README.md"), "utf8"), "hello\nworld\n");

		// Before human edits: no changes detected.
		const clean = inspectWorktreeChanges(wt.worktreePath, branch, sha1);
		assert.equal(clean.hasChanges, false);
		assert.equal(clean.newCommits, 0);
		assert.deepEqual(clean.dirtyFiles, []);

		// Human makes a commit + an uncommitted edit inside the takeover worktree.
		writeFileSync(join(wt.worktreePath, "notes.txt"), "human fix\n");
		git(wt.worktreePath, ["add", "notes.txt"]);
		git(wt.worktreePath, ["commit", "-q", "-m", "human commit"]);
		writeFileSync(join(wt.worktreePath, "scratch.txt"), "wip\n");

		const changed = inspectWorktreeChanges(wt.worktreePath, branch, sha1);
		assert.equal(changed.hasChanges, true);
		assert.equal(changed.newCommits, 1);
		assert.ok(changed.dirtyFiles.includes("scratch.txt"));

		// Reusable _merge worktree stays detached and clean.
		const mergeDir = ensureMergeWorktree(repoDir, "main");
		assert.ok(existsSync(mergeDir));
		assert.equal(git(mergeDir, ["rev-parse", "HEAD"]), baseCommit);

		removeWorktree(repoDir, wt.worktreePath);
		assert.equal(existsSync(wt.worktreePath), false);
		assert.ok(!listWorktrees(repoDir).some((w) => w.branch === branch));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("landBranch local worktree mode: offline fast-forward, workdir_dirty guard, and worktree cleanup", async () => {
	const root = mkdtempSync(join(tmpdir(), "vsc-local-land-"));
	const schema = `p_landwt_${Date.now().toString(36)}`;
	const pool = new pg.Pool({ host: "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test" });
	const pulse = new PulseClient({ pool, schema, home: root });
	await pulse.ensureSchema();

	try {
		const repoDir = initHostRepo(root);
		writeFileSync(join(repoDir, "other.txt"), "base");
		git(repoDir, ["add", "other.txt"]);
		git(repoDir, ["commit", "-qm", "unrelated file"]);
		const baseCommit = git(repoDir, ["rev-parse", "HEAD"]);
		const branch = taskBranchName("offline-task-1");

		const patch = Buffer.from(
			[
				"diff --git a/README.md b/README.md",
				"--- a/README.md",
				"+++ b/README.md",
				"@@ -1 +1,2 @@",
				" hello",
				"+offline land",
				"diff --git a/new.txt b/new.txt",
				"new file mode 100644",
				"--- /dev/null",
				"+++ b/new.txt",
				"@@ -0,0 +1 @@",
				"+new",
				"",
			].join("\n"),
			"utf8",
		);
		const candSha = commitPatchToTaskBranch({
			repoDir,
			baseCommit,
			branchName: branch,
			runId: "offline-task-1",
			patchBytes: patch,
		});
		const wt = materializeTaskWorktree(repoDir, branch);
		assert.ok(existsSync(wt.worktreePath));

		writeFileSync(join(repoDir, "other.txt"), "local edit");
		writeFileSync(join(repoDir, "uncommitted.txt"), "do not clobber");
		for (const path of ["README.md", "new.txt"]) {
			writeFileSync(join(repoDir, path), "my work");
			const dirty = await landBranch(pool, pulse, {
				project: "vascular", runId: "offline-task-1", repoDir, branch, expectedSha: candSha,
			});
			assert.equal(dirty.status, "workdir_dirty");
			assert.deepEqual(dirty.dirtyFiles, [path]);
			assert.equal(git(repoDir, ["rev-parse", "main"]), baseCommit);
			assert.equal(readFileSync(join(repoDir, path), "utf8"), "my work");
			if (path === "README.md") writeFileSync(join(repoDir, path), "hello\n");
			else rmSync(join(repoDir, path));
		}

		const landed = await landBranch(pool, pulse, {
			project: "vascular",
			runId: "offline-task-1",
			repoDir,
			branch,
			publish: "local",
			expectedSha: candSha,
		});
		assert.equal(landed.status, "landed");
		assert.equal(landed.publish, "local");
		assert.equal(readFileSync(join(repoDir, "other.txt"), "utf8"), "local edit");
		assert.equal(readFileSync(join(repoDir, "uncommitted.txt"), "utf8"), "do not clobber");
		assert.equal(git(repoDir, ["rev-parse", "main"]), landed.commitSha);
		assert.equal(readFileSync(join(repoDir, "README.md"), "utf8"), "hello\noffline land\n");
		assert.equal(existsSync(wt.worktreePath), false);

		// Crash-idempotent repeat returns already_landed.
		const again = await landBranch(pool, pulse, {
			project: "vascular",
			runId: "offline-task-1",
			repoDir,
			branch,
			publish: "local",
		});
		assert.equal(again.status, "already_landed");
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close().catch(() => {});
		rmSync(root, { recursive: true, force: true });
	}
});

test("rex takeover: builds worktree-scoped interactive shell args with OSC 7501 and EXIT release trap", async () => {
	const { label, args } = buildRexTakeoverArgs({
		runId: "goal-99-m1",
		cwd: "/tmp/vascular.worktrees/vascular-goal-99-m1",
		branch: "vascular/goal-99-m1",
		headSha: "1234567890abcdef1234567890abcdef12345678",
		command: ["/bin/bash", "-l"],
	});
	assert.equal(label, "vascular-goal-99-m1");
	assert.ok(args.includes("--cwd"));
	assert.ok(args.includes("/tmp/vascular.worktrees/vascular-goal-99-m1"));
	assert.ok(args.some((a) => a.includes("7501;state=working")));
	assert.ok(args.some((a) => a.includes("trap cleanup EXIT")));

	let capturedArgs: string[] = [];
	const res = await launchRexTakeover(
		{
			runId: "goal-99-m1",
			cwd: "/tmp/vascular.worktrees/vascular-goal-99-m1",
			branch: "vascular/goal-99-m1",
			headSha: "1234567890abcdef",
			command: ["sh"],
		},
		async (_bin, a) => {
			capturedArgs = a;
			return { stdout: JSON.stringify({ id: "rex-sess-42" }), stderr: "" };
		},
	);
	assert.equal(res.rexSessionId, "rex-sess-42");
	assert.equal(res.branch, "vascular/goal-99-m1");
	assert.ok(capturedArgs.includes("VASCULAR_TAKEOVER_BRANCH=vascular/goal-99-m1"));
});

test("lymph & convergence: publish policy parsing, rustc OOM infra detection, and immediate stop on sandbox_infra", () => {
	assert.equal(parsePublishModeFromProjectToml('[publish]\nmode = "local"\n'), "local");
	assert.equal(parsePublishModeFromProjectToml('[publish]\nmode = "push"\n'), "push");
	assert.equal(parsePublishModeFromProjectToml('[publish]\nmode = "pr"\n'), "pr");
	assert.equal(parsePublishModeFromProjectToml('[env]\ntest = ["./ci"]\n'), "local");

	assert.equal(
		isTranscriptInfraFailure("error: could not compile `reqwest`\nprocess didn't exit successfully: `/home/node/.rustup/.../rustc`"),
		true,
	);
	assert.equal(isTranscriptInfraFailure("Read-only file system (os error 30)"), true);
	assert.equal(isTranscriptInfraFailure("error: assertion failed: expected 1 to equal 2"), false);

	assert.equal(classifyFailure("sandbox infra failure (test: exit=101)"), "sandbox_infra");
	assert.equal(classifyFailure("process didn't exit successfully: `/home/node/.rustup/.../rustc`"), "sandbox_infra");

	// Seat-independent sandbox_infra MUST stop immediately even when alternate seats and higher tiers exist.
	const decision = decideNextAction({
		history: [],
		latest: {
			iteration: 1,
			seatId: "codex-high",
			tier: "mid",
			failureClass: "sandbox_infra",
			signature: "abc123def456",
			errorSummary: "sandbox infra failure (test: exit=101)",
		},
		maxIterations: 3,
		hasHigherTier: true,
		hasAlternateSeatInTier: true,
	});
	assert.equal(decision.action, "stop");
});
