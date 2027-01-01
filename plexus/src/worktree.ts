import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface WorktreeInfo {
	worktreePath: string;
	branch: string;
	headSha: string;
}

export interface WorktreeReturnInspection {
	worktreePath: string;
	branch: string;
	originalSha: string;
	headSha: string;
	newCommits: number;
	dirtyFiles: string[];
	hasChanges: boolean;
}

function git(cwd: string, args: string[], envExtra?: Record<string, string>): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: envExtra ? { ...process.env, ...envExtra } : process.env,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

/**
 * Returns the sibling worktree root directory for a host repository:
 * `/path/to/vascular` -> `/path/to/vascular.worktrees`
 * Compatible with Worktrunk (`wt list` / `wt switch`) without depending on `wt`.
 */
export function worktreeRootFor(repoDir: string): string {
	const abs = resolve(repoDir);
	return join(dirname(abs), `${basename(abs)}.worktrees`);
}

/**
 * Canonical task branch name: `vascular/<sanitized-task-id>`.
 */
export function taskBranchName(taskId: string): string {
	const trimmed = taskId.trim();
	if (trimmed.startsWith("vascular/")) return trimmed;
	const safe = trimmed.replace(/[^a-zA-Z0-9._/-]+/g, "-").replace(/^\/+|\/+$/g, "");
	return `vascular/${safe || "task"}`;
}

/**
 * Filesystem-safe directory slug for a branch name under `<repo>.worktrees/`.
 */
export function branchDirSlug(branchName: string): string {
	return branchName
		.replace(/^refs\/heads\//, "")
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 96);
}

/**
 * Returns true if `ref` resolves to a valid commit in `repoDir`.
 */
export function refExists(repoDir: string, ref: string): boolean {
	try {
		const sha = git(repoDir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
		return sha.length === 40;
	} catch {
		return false;
	}
}

/**
 * Resolves a git ref to its 40-char commit SHA.
 */
export function resolveRef(repoDir: string, ref: string): string {
	return git(repoDir, ["rev-parse", "--verify", `${ref}^{commit}`]);
}

/**
 * Lists all registered worktrees for `repoDir` via `git worktree list --porcelain`.
 */
export function listWorktrees(repoDir: string): Array<{ path: string; head: string; branch: string | null }> {
	const raw = git(repoDir, ["worktree", "list", "--porcelain"]);
	const out: Array<{ path: string; head: string; branch: string | null }> = [];
	let cur: { path: string; head: string; branch: string | null } | null = null;
	for (const line of raw.split(/\r?\n/)) {
		if (line.startsWith("worktree ")) {
			if (cur) out.push(cur);
			cur = { path: resolve(line.slice("worktree ".length).trim()), head: "", branch: null };
		} else if (cur && line.startsWith("HEAD ")) {
			cur.head = line.slice("HEAD ".length).trim();
		} else if (cur && line.startsWith("branch ")) {
			const b = line.slice("branch ".length).trim();
			cur.branch = b.replace(/^refs\/heads\//, "");
		}
	}
	if (cur) out.push(cur);
	return out;
}

/**
 * Prunes stale worktree bookkeeping records.
 */
export function pruneWorktrees(repoDir: string): void {
	try {
		git(repoDir, ["worktree", "prune"]);
	} catch {
		// Best-effort cleanup.
	}
}

/**
 * Safely removes a worktree directory and prunes git bookkeeping.
 * Never removes the main repository checkout itself.
 */
export function removeWorktree(repoDir: string, worktreePath: string): void {
	const absRepo = resolve(repoDir);
	const absWt = resolve(worktreePath);
	if (absWt === absRepo) return;
	try {
		git(absRepo, ["worktree", "remove", "--force", absWt]);
	} catch {
		if (existsSync(absWt)) {
			rmSync(absWt, { recursive: true, force: true });
		}
	}
	pruneWorktrees(absRepo);
}

/**
 * Commits a builder's `diff.patch` directly onto canonical branch `branchName`
 * using a short-lived native git worktree (no `git clone --local` + `git push`).
 *
 * Crash-idempotent: if `branchName` already exists in `repoDir`, returns its HEAD SHA.
 * Strictly host-side; never mounted into untrusted containers.
 */
export function commitPatchToTaskBranch(opts: {
	repoDir: string;
	baseCommit: string;
	branchName: string;
	runId: string;
	patchBytes: Buffer;
}): string {
	const { repoDir, baseCommit, branchName, runId, patchBytes } = opts;
	if (refExists(repoDir, `refs/heads/${branchName}`)) {
		return resolveRef(repoDir, `refs/heads/${branchName}`);
	}

	const scratch = mkdtempSync(join(tmpdir(), "vascular-wt-apply-"));
	const wtPath = join(scratch, "wt");
	const patchPath = join(scratch, "builder.patch");

	try {
		writeFileSync(patchPath, patchBytes);
		// Detach at baseCommit, apply patch, commit, and point branchName at the new commit.
		git(repoDir, ["worktree", "add", "--detach", "-q", wtPath, baseCommit]);
		git(wtPath, ["apply", "--index", patchPath]);
		git(
			wtPath,
			[
				"-c",
				"user.name=vascular-plexus",
				"-c",
				"user.email=plexus@vascular.invalid",
				"commit",
				"-q",
				"-m",
				`vascular: ${runId}\n\nVascular-Run: ${runId}`,
			],
		);
		const commitSha = git(wtPath, ["rev-parse", "HEAD"]);
		git(repoDir, ["branch", "-f", branchName, commitSha]);
		return commitSha;
	} finally {
		removeWorktree(repoDir, wtPath);
		rmSync(scratch, { recursive: true, force: true });
	}
}

/**
 * Materializes (or reuses) a persistent host worktree for `branchName` at
 * `<repo>.worktrees/<branch-slug>` for human takeover (Rex / Editor / CLI).
 *
 * Fail-closed:
 * - If `branchName` is already checked out in a worktree, returns that exact worktree.
 * - If `branchName` doesn't exist yet and `baseRef` is given, creates it from `baseRef`.
 */
export function materializeTaskWorktree(
	repoDir: string,
	branchName: string,
	baseRef = "main",
): WorktreeInfo {
	const absRepo = resolve(repoDir);
	pruneWorktrees(absRepo);

	const existing = listWorktrees(absRepo).find((w) => w.branch === branchName);
	if (existing && existsSync(existing.path)) {
		return {
			worktreePath: existing.path,
			branch: branchName,
			headSha: git(existing.path, ["rev-parse", "HEAD"]),
		};
	}

	const root = worktreeRootFor(absRepo);
	mkdirSync(root, { recursive: true });
	const wtPath = join(root, branchDirSlug(branchName));

	if (existsSync(wtPath)) {
		removeWorktree(absRepo, wtPath);
	}

	if (refExists(absRepo, `refs/heads/${branchName}`)) {
		git(absRepo, ["worktree", "add", "-q", wtPath, branchName]);
	} else {
		const startSha = resolveRef(absRepo, baseRef);
		git(absRepo, ["worktree", "add", "-q", "-b", branchName, wtPath, startSha]);
	}

	return {
		worktreePath: wtPath,
		branch: branchName,
		headSha: git(wtPath, ["rev-parse", "HEAD"]),
	};
}

/**
 * Ensures the single reusable detached `_merge` worktree exists at
 * `<repo>.worktrees/_merge` for serialized local merge queue operations.
 * Always resets it cleanly to a detached HEAD at `baseRef` so it never holds `main` locked.
 */
export function ensureMergeWorktree(repoDir: string, baseRef = "main"): string {
	const absRepo = resolve(repoDir);
	pruneWorktrees(absRepo);

	const root = worktreeRootFor(absRepo);
	mkdirSync(root, { recursive: true });
	const mergePath = join(root, "_merge");
	const baseSha = resolveRef(absRepo, baseRef);

	const registered = listWorktrees(absRepo).find((w) => w.path === resolve(mergePath));
	if (registered && existsSync(mergePath)) {
		try {
			git(mergePath, ["rebase", "--abort"]);
		} catch {
			// No rebase in progress.
		}
		try {
			git(mergePath, ["merge", "--abort"]);
		} catch {
			// No merge in progress.
		}
		git(mergePath, ["checkout", "--detach", "-f", "-q", baseSha]);
		git(mergePath, ["reset", "--hard", "-q", baseSha]);
		git(mergePath, ["clean", "-fdq"]);
		return mergePath;
	}

	if (existsSync(mergePath)) {
		rmSync(mergePath, { recursive: true, force: true });
	}
	git(absRepo, ["worktree", "add", "--detach", "-q", mergePath, baseSha]);
	return mergePath;
}

/**
 * Inspects a takeover worktree after a human exits Rex / Editor to detect
 * new commits or uncommitted edits for the Return & Re-verify / Resume flow.
 */
export function inspectWorktreeChanges(
	worktreePath: string,
	branch: string,
	originalSha: string,
): WorktreeReturnInspection {
	const headSha = git(worktreePath, ["rev-parse", "HEAD"]);
	let newCommits = 0;
	if (headSha !== originalSha) {
		try {
			const countStr = git(worktreePath, ["rev-list", "--count", `${originalSha}..${headSha}`]);
			newCommits = Number.parseInt(countStr, 10) || 0;
		} catch {
			newCommits = 1;
		}
	}
	const porcelain = git(worktreePath, ["status", "--porcelain"]);
	const dirtyFiles = porcelain
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean)
		.map((l) => l.slice(3).trim());

	return {
		worktreePath: resolve(worktreePath),
		branch,
		originalSha,
		headSha,
		newCommits,
		dirtyFiles,
		hasChanges: headSha !== originalSha || dirtyFiles.length > 0,
	};
}

export interface RunDiffFile {
	path: string;
	added: number;
	removed: number;
	symbols: string[];
	hunkDiff: string;
	fullContextDiff: string;
}

function extractSymbolsFromDiff(diffText: string): string[] {
	const out = new Set<string>();
	for (const line of diffText.split("\n")) {
		const m = /^@@[^@]+@@\s*(.+)$/.exec(line);
		if (m && m[1]?.trim()) {
			out.add(m[1].trim().slice(0, 72));
		}
	}
	return [...out];
}

/**
 * Loads structured full-context diffs (`-U8 --function-context` plus expandable full file context)
 * for a task's git worktree so the Diff Preview gives real surrounding function context.
 */
export function loadWorktreeGitDiff(worktreePath: string, baseRef = "HEAD"): RunDiffFile[] {
	if (!existsSync(worktreePath)) return [];
	const runGitRaw = (args: string[]) =>
		execFileSync("git", ["-C", worktreePath, ...args], {
			encoding: "utf8",
			maxBuffer: 8 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});

	let numstatRaw = "";
	try {
		numstatRaw = runGitRaw(["diff", "--numstat", baseRef]).trim();
		if (!numstatRaw) {
			numstatRaw = runGitRaw(["diff", "--numstat", `${baseRef}~1`, baseRef]).trim();
			baseRef = `${baseRef}~1`;
		}
	} catch {
		return [];
	}
	if (!numstatRaw) return [];

	const files: RunDiffFile[] = [];
	for (const line of numstatRaw.split("\n")) {
		const parts = line.split("\t");
		if (parts.length < 3) continue;
		const added = Number.parseInt(parts[0]!, 10) || 0;
		const removed = Number.parseInt(parts[1]!, 10) || 0;
		const filePath = parts.slice(2).join("\t").trim();
		if (!filePath) continue;

		let hunkDiff = "";
		let fullContextDiff = "";
		try {
			hunkDiff = runGitRaw(["diff", "-U8", "--function-context", baseRef, "--", filePath]);
		} catch {
			hunkDiff = "";
		}
		try {
			fullContextDiff = runGitRaw(["diff", "-U200", baseRef, "--", filePath]);
		} catch {
			fullContextDiff = hunkDiff;
		}
		files.push({
			path: filePath,
			added,
			removed,
			symbols: extractSymbolsFromDiff(hunkDiff),
			hunkDiff,
			fullContextDiff,
		});
	}
	return files;
}

export interface PruneWorktreesResult {
	prunedWorktrees: string[];
	prunedBranches: string[];
}

/**
 * Periodic GC for host repositories:
 * - Removes orphaned worktrees under `<repo>.worktrees/` older than `maxAgeMs` (default 24h)
 *   that are NOT `_merge`, NOT in `activeBranches`, and have NO uncommitted edits.
 * - Deletes merged `vascular/*` branches already reachable from `baseBranch` and not checked out.
 */
export function pruneOrphanedWorktrees(
	repoDir: string,
	opts?: {
		maxAgeMs?: number;
		nowMs?: number;
		baseBranch?: string;
		activeBranches?: Set<string>;
	},
): PruneWorktreesResult {
	const absRepo = resolve(repoDir);
	const root = worktreeRootFor(absRepo);
	const maxAgeMs = opts?.maxAgeMs ?? 24 * 60 * 60 * 1000;
	const nowMs = opts?.nowMs ?? Date.now();
	const baseBranch = opts?.baseBranch ?? "main";
	const active = opts?.activeBranches ?? new Set<string>();
	const prunedWorktrees: string[] = [];
	const prunedBranches: string[] = [];

	const worktrees = listWorktrees(absRepo);
	for (const wt of worktrees) {
		const wtAbs = resolve(wt.path);
		if (wtAbs === absRepo) continue;
		if (!wtAbs.startsWith(`${root}/`)) continue;
		if (basename(wtAbs) === "_merge") continue;
		if (wt.branch && active.has(wt.branch)) continue;
		if (!existsSync(wtAbs)) continue;

		try {
			const st = statSync(wtAbs);
			if (nowMs - st.mtimeMs < maxAgeMs) continue;
			const dirty = git(wtAbs, ["status", "--porcelain"]);
			if (dirty.length > 0) continue; // Never delete a worktree with uncommitted edits.
			removeWorktree(absRepo, wtAbs);
			prunedWorktrees.push(wtAbs);
		} catch {
			// Skip worktrees that cannot be inspected or removed safely.
		}
	}

	// Prune merged ephemeral vascular/* branches not checked out in any remaining worktree.
	const remainingCheckedOut = new Set(listWorktrees(absRepo).map((w) => w.branch).filter(Boolean));
	if (refExists(absRepo, `refs/heads/${baseBranch}`)) {
		try {
			const mergedOut = git(absRepo, [
				"branch",
				"--merged",
				`refs/heads/${baseBranch}`,
				"--format=%(refname:short)",
			]);
			for (const br of mergedOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
				if (!br.startsWith("vascular/")) continue;
				if (active.has(br) || remainingCheckedOut.has(br)) continue;
				try {
					git(absRepo, ["branch", "-d", br]);
					prunedBranches.push(br);
				} catch {
					// Keep branch if git refuses safe delete.
				}
			}
		} catch {
			// Best-effort branch cleanup.
		}
	}

	return { prunedWorktrees, prunedBranches };
}
