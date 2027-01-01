import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { classifyFailure, decideNextAction } from "../src/convergence.ts";
import { landBranch } from "../src/land.ts";
import { isTranscriptInfraFailure, parsePublishModeFromProjectToml } from "../src/lymph.ts";
import { PulseClient } from "../src/pulse.ts";
import {
	buildRexTakeoverArgs,
	closeTaskSession,
	ensureTaskSession,
	focusTaskSession,
	launchRexTakeover,
	waitTaskBlock,
} from "../src/rex.ts";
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
		writeFileSync(join(repoDir, "notes.txt"), "initial note\n");
		git(repoDir, ["add", "notes.txt"]);
		git(repoDir, ["commit", "-qm", "add notes"]);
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
				"diff --git a/crates/vascular/src/cli.rs b/crates/vascular/src/cli.rs",
				"new file mode 100644",
				"--- /dev/null",
				"+++ b/crates/vascular/src/cli.rs",
				"@@ -0,0 +1 @@",
				"+fn main() {}",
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

		// Overlapping modified file blocks with exact full path, leaving main and the user's file untouched.
		writeFileSync(join(repoDir, "README.md"), "local edit\n");
		const modDirty = await landBranch(pool, pulse, {
			project: "vascular",
			runId: "offline-task-1",
			repoDir,
			branch,
			publish: "local",
			expectedSha: candSha,
		});
		assert.equal(modDirty.status, "workdir_dirty");
		assert.deepEqual(modDirty.dirtyFiles, ["README.md"]);
		assert.equal(git(repoDir, ["rev-parse", "main"]), baseCommit);
		assert.equal(readFileSync(join(repoDir, "README.md"), "utf8"), "local edit\n");
		git(repoDir, ["checkout", "--", "README.md"]);

		// Overlapping untracked file (including nested path) blocks with exact full path, leaving main and the file untouched.
		mkdirSync(join(repoDir, "crates/vascular/src"), { recursive: true });
		writeFileSync(join(repoDir, "crates/vascular/src/cli.rs"), "// user untracked\n");
		const untrackedDirty = await landBranch(pool, pulse, {
			project: "vascular",
			runId: "offline-task-1",
			repoDir,
			branch,
			publish: "local",
			expectedSha: candSha,
		});
		assert.equal(untrackedDirty.status, "workdir_dirty");
		assert.deepEqual(untrackedDirty.dirtyFiles, ["crates/vascular/src/cli.rs"]);
		assert.equal(git(repoDir, ["rev-parse", "main"]), baseCommit);
		assert.equal(readFileSync(join(repoDir, "crates/vascular/src/cli.rs"), "utf8"), "// user untracked\n");
		rmSync(join(repoDir, "crates/vascular/src/cli.rs"));

		// Unrelated modified file AND unrelated untracked file both allow landing and keep their exact contents.
		writeFileSync(join(repoDir, "notes.txt"), "user modified note\n");
		writeFileSync(join(repoDir, "uncommitted.txt"), "do not clobber\n");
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
		assert.equal(git(repoDir, ["rev-parse", "main"]), landed.commitSha);
		assert.equal(readFileSync(join(repoDir, "README.md"), "utf8"), "hello\noffline land\n");
		assert.equal(readFileSync(join(repoDir, "crates/vascular/src/cli.rs"), "utf8"), "fn main() {}\n");
		assert.equal(readFileSync(join(repoDir, "notes.txt"), "utf8"), "user modified note\n");
		assert.equal(readFileSync(join(repoDir, "uncommitted.txt"), "utf8"), "do not clobber\n");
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

test("TaskTerminal 1:1 lifecycle: idempotent reuse, --keep-open --shell=none, waitTaskBlock JSON, focus, and close", async () => {
	const calls: string[][] = [];
	const mockLauncher = async (_bin: string, args: string[]) => {
		calls.push(args);
		if (args[0] === "ls") {
			// First call: not found; second call: already exists!
			const lsCount = calls.filter((c) => c[0] === "ls").length;
			return {
				stdout: JSON.stringify({
					sessions:
						lsCount === 1
							? []
							: [{ session_id: "session:existing-1", label: "vascular-goal-100" }],
				}),
				stderr: lsCount === 1 ? "No sessions. Run 'rex new' to create one." : "",
			};
		}
		if (args[0] === "new") {
			return {
				stdout: JSON.stringify({
					session_id: "session:existing-1",
					initial_windows: [{ window_id: "window:w1", block_ids: ["block:b1"] }],
				}),
				stderr: "",
			};
		}
		if (args[0] === "wait") {
			return { stdout: JSON.stringify({ exit_status: 0, block_id: "block:b1" }), stderr: "" };
		}
		return { stdout: "", stderr: "" };
	};

	const created = await ensureTaskSession(
		{
			runId: "goal-100",
			cwd: "/tmp/vascular.worktrees/vascular-goal-100",
			branch: "vascular/goal-100",
			command: ["sh"],
			reuseExisting: true,
			withContextPane: true,
			contextSummary: "status=running",
		},
		mockLauncher,
	);
	assert.equal(created.reused, false);
	assert.equal(created.rexSessionId, "session:existing-1");
	assert.equal(created.blockId, "block:b1");
	assert.ok(created.args.includes("--keep-open"));
	assert.ok(created.args.includes("--shell=none"));
	assert.ok(calls.some((c) => c[0] === "split" && c.includes("--focus=false")));

	// Calling ensureTaskSession again reuses the existing session without calling `rex new`.
	const reused = await ensureTaskSession(
		{
			runId: "goal-100",
			cwd: "/tmp/vascular.worktrees/vascular-goal-100",
			reuseExisting: true,
		},
		mockLauncher,
	);
	assert.equal(reused.reused, true);
	assert.equal(reused.rexSessionId, "session:existing-1");
	assert.equal(calls.filter((c) => c[0] === "new").length, 1);

	const waited = await waitTaskBlock("block:b1", {}, mockLauncher);
	assert.equal(waited.ended, true);
	assert.equal(waited.exitCode, 0);

	assert.equal(await focusTaskSession("vascular-goal-100", {}, mockLauncher), true);
	assert.equal(await closeTaskSession("goal-100", {}, mockLauncher), true);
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
