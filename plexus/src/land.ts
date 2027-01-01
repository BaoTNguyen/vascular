import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type pg from "pg";
import { DEFAULT_LANDER_TOKEN } from "./forge.ts";
import type { PulseClient } from "./pulse.ts";
import { closeTaskSession } from "./rex.ts";
import {
	ensureMergeWorktree,
	listWorktrees,
	removeWorktree,
	resolveRef,
} from "./worktree.ts";

export type PublishMode = "local" | "push" | "pr";

export interface CircuitBreakerInput {
	/** Elapsed minutes since last progress event on a running task. */
	minutesSinceLastProgress: number;
	/** Consecutive verification failures on this run. */
	consecutiveVerificationFailures: number;
	/** Stall threshold in minutes (default 15). */
	stallThresholdMinutes?: number;
	/** Failure threshold (default 2). */
	maxVerificationFailures?: number;
}

export type CircuitBreakerResult =
	| { tripped: false }
	| { tripped: true; kind: "stalled" | "verification_failed"; reason: string };

/**
 * Factory Attention circuit breaker:
 * Escalates to a human Attention card when EITHER condition trips:
 * - Run stalled > 15 minutes without progress, OR
 * - Verification failed 2 consecutive times.
 */
export function evaluateCircuitBreaker(input: CircuitBreakerInput): CircuitBreakerResult {
	const stallLimit = input.stallThresholdMinutes ?? 15;
	const failLimit = input.maxVerificationFailures ?? 2;
	if (input.consecutiveVerificationFailures >= failLimit) {
		return {
			tripped: true,
			kind: "verification_failed",
			reason: `Verification failed ${input.consecutiveVerificationFailures} consecutive times`,
		};
	}
	if (input.minutesSinceLastProgress >= stallLimit) {
		return {
			tripped: true,
			kind: "stalled",
			reason: `Run stalled for ${Math.round(input.minutesSinceLastProgress)}m with no progress`,
		};
	}
	return { tripped: false };
}

export interface LandRequest {
	project: string;
	runId: string;
	/** Local host repository directory (preferred: zero remote clones, works 100% offline). */
	repoDir?: string;
	/** Optional remote URL/name (used when `publish` is `"push"` / `"pr"`, or in bare-remote fallback). */
	remoteUrl?: string;
	/** Target base branch (default `"main"`). */
	baseBranch?: string;
	/** Candidate task branch (e.g. `vascular/<task-id>`). */
	branch: string;
	/** Decoupled publish policy: `"local"` (default with `repoDir`), `"push"`, or `"pr"`. */
	publish?: PublishMode;
	/** The exact commit that was classified or approved. Landing refuses if the branch has moved since. */
	expectedSha?: string;
	landerToken?: string;
	vascularCommit?: string;
	/** Optional PR metadata when `publish === "pr"`. */
	prTitle?: string;
	prBody?: string;
	/** Optional pre-land check hook (runs on the rebased candidate tree before updating target branch). */
	preLandCheck?: (workDir: string, candidateSha: string) => Promise<{ ok: boolean; reason?: string }>;
}

export type LandResult =
	| { status: "landed"; commitSha: string; alreadyLanded: false; publish: PublishMode; prUrl?: string }
	| { status: "already_landed"; commitSha: string; alreadyLanded: true }
	| { status: "conflict"; conflictingFiles: string[] }
	| { status: "held_by_lease"; heldFiles: string[]; holderRunId: string; holderOwner: string }
	| { status: "workdir_dirty"; dirtyFiles: string[]; reason: string }
	| { status: "check_failed"; reason: string };

function gitExec(cwd: string, args: string[], envExtra?: Record<string, string>): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: envExtra ? { ...process.env, ...envExtra } : process.env,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function findAlreadyLandedCommit(workDir: string, targetRef: string, runId: string): string | null {
	try {
		const sha = gitExec(workDir, [
			"log",
			targetRef,
			`--grep=^Vascular-Run: ${runId}$`,
			"--format=%H",
			"-n",
			"1",
		]);
		return sha.length === 40 ? sha : null;
	} catch {
		return null;
	}
}

function listWorkingTreeDirtyPaths(worktreeDir: string): Set<string> {
	const raw = execFileSync(
		"git",
		["-C", worktreeDir, "status", "--porcelain", "-z", "--untracked-files=all"],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	const tokens = raw.split("\0");
	const paths = new Set<string>();
	for (let i = 0; i < tokens.length; i += 1) {
		const entry = tokens[i];
		if (!entry || entry.length < 4) continue;
		const x = entry[0]!;
		const y = entry[1]!;
		const path = entry.slice(3);
		if (path) paths.add(path);
		if (x === "R" || x === "C" || y === "R" || y === "C") {
			const orig = tokens[i + 1];
			if (orig) paths.add(orig);
			i += 1;
		}
	}
	return paths;
}

function listChangedPathsBetween(repoDir: string, baseBranch: string, candidateSha: string): string[] {
	const raw = execFileSync(
		"git",
		["-C", repoDir, "diff", "--name-only", "-z", `${baseBranch}..${candidateSha}`],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	return raw.split("\0").filter(Boolean);
}

function isGitOverwriteRefusal(err: unknown): boolean {
	const parts: string[] = [];
	if (err instanceof Error) parts.push(err.message);
	const e = err as { stderr?: unknown; stdout?: unknown };
	if (typeof e?.stderr === "string") parts.push(e.stderr);
	else if (Buffer.isBuffer(e?.stderr)) parts.push(e.stderr.toString("utf8"));
	if (typeof e?.stdout === "string") parts.push(e.stdout);
	else if (Buffer.isBuffer(e?.stdout)) parts.push(e.stdout.toString("utf8"));
	const text = parts.join("\n");
	return /would be overwritten by merge|untracked working tree files would be overwritten|local changes to the following files would be overwritten/i.test(
		text,
	);
}

export function fastForwardLocalBranch(
	repoDir: string,
	baseBranch: string,
	candidateSha: string,
): { ok: true } | { ok: false; dirtyFiles: string[]; reason: string } {
	const absRepo = resolve(repoDir);
	const checkedOut = listWorktrees(absRepo).find((w) => w.branch === baseBranch);

	if (checkedOut) {
		try {
			gitExec(checkedOut.path, ["merge", "--ff-only", "-q", candidateSha]);
			return { ok: true };
		} catch (err) {
			if (isGitOverwriteRefusal(err)) {
				const dirtySet = listWorkingTreeDirtyPaths(checkedOut.path);
				const changed = listChangedPathsBetween(absRepo, baseBranch, candidateSha);
				const overlapping = changed.filter((p) => dirtySet.has(p));
				if (overlapping.length > 0) {
					return {
						ok: false,
						dirtyFiles: overlapping,
						reason: `cannot fast-forward checked-out ${baseBranch} in ${checkedOut.path}: uncommitted changes overlap with candidate (${overlapping.slice(0, 5).join(", ")})`,
					};
				}
			}
			throw err;
		}
	}

	// Branch is not checked out in any worktree: safe to fast-forward ref directly.
	gitExec(absRepo, ["update-ref", `refs/heads/${baseBranch}`, candidateSha]);
	return { ok: true };
}

function publishViaPr(opts: {
	repoDir: string;
	remote: string;
	candidateSha: string;
	branch: string;
	baseBranch: string;
	title: string;
	body: string;
}): string {
	gitExec(opts.repoDir, ["push", "-q", "--force-with-lease", opts.remote, `${opts.candidateSha}:refs/heads/${opts.branch}`]);
	// Reuse existing PR if open; otherwise create one.
	try {
		const existing = execFileSync(
			"gh",
			["pr", "view", opts.branch, "--json", "url", "--jq", ".url"],
			{ cwd: opts.repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		).trim();
		if (existing) return existing;
	} catch {
		// No open PR yet.
	}
	return execFileSync(
		"gh",
		[
			"pr",
			"create",
			"--head",
			opts.branch,
			"--base",
			opts.baseBranch,
			"--title",
			opts.title,
			"--body",
			opts.body,
		],
		{ cwd: opts.repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

/**
 * Serial per-repo `landBranch()`:
 * - Serialized per repository via a Postgres session advisory lock (`pg_advisory_lock`).
 * - Crash-idempotent via ancestry check on the `Vascular-Run: <runId>` trailer.
 * - **Local worktree mode** (`repoDir` set): reuses a single `_merge` worktree (no `git clone origin`!),
 *   rebases `branch` onto `baseBranch`, runs `preLandCheck`, fast-forwards local `baseBranch`
 *   (refusing cleanly if checked-out working tree is dirty), removes the task worktree, and executes
 *   the decoupled `publish` policy (`"local"` | `"push"` | `"pr"`).
 * - **Bare-remote fallback** (`repoDir` omitted, `remoteUrl` set): preserves compatibility for
 *   bare-remote test harnesses.
 */
export async function landBranch(
	pool: pg.Pool,
	pulse: PulseClient,
	req: LandRequest,
): Promise<LandResult> {
	const client = await pool.connect();
	const baseBranch = req.baseBranch ?? "main";
	const publish: PublishMode = req.publish ?? (req.repoDir ? "local" : "push");
	const lockTarget = req.repoDir ? resolve(req.repoDir) : (req.remoteUrl ?? req.project);
	const lockKey = `vascular:land:${lockTarget}`;
	const vascularCommit = req.vascularCommit ?? "0000000000000000000000000000000000000000";

	let scratch: string | null = null;

	try {
		await client.query("SELECT pg_advisory_lock(hashtext($1))", [lockKey]);

		let workDir: string;
		let targetRef: string;
		let offeredRef: string;

		if (req.repoDir) {
			const absRepo = resolve(req.repoDir);
			workDir = ensureMergeWorktree(absRepo, baseBranch);
			targetRef = `refs/heads/${baseBranch}`;
			offeredRef = `refs/heads/${req.branch}`;
		} else {
			if (!req.remoteUrl) {
				return { status: "check_failed", reason: "landBranch requires either repoDir or remoteUrl" };
			}
			scratch = mkdtempSync(join(tmpdir(), "plexus-land-"));
			workDir = join(scratch, "repo");
			execFileSync("git", ["clone", "-q", req.remoteUrl, workDir], { stdio: "pipe" });
			gitExec(workDir, ["fetch", "-q", "origin", baseBranch, req.branch]);
			targetRef = `origin/${baseBranch}`;
			offeredRef = `origin/${req.branch}`;
		}

		// Crash-idempotency check: if a commit carrying `Vascular-Run: <runId>` is already on targetRef, do nothing.
		const existing = findAlreadyLandedCommit(workDir, targetRef, req.runId);
		if (existing) {
			return { status: "already_landed", commitSha: existing, alreadyLanded: true };
		}

		const offered = gitExec(workDir, ["rev-parse", offeredRef]);
		if (req.expectedSha && offered !== req.expectedSha) {
			return {
				status: "check_failed",
				reason: `${req.branch} changed after it was checked (${req.expectedSha.slice(0, 8)} is now ${offered.slice(0, 8)})`,
			};
		}

		gitExec(workDir, ["config", "user.name", "vascular-lander"]);
		gitExec(workDir, ["config", "user.email", "lander@vascular.invalid"]);
		gitExec(workDir, ["checkout", "--detach", "-f", "-q", offered]);

		// Soft File-Scope Lease Hold: pause landing if an engineer actively holds an Editor/Rex lease on any touched file.
		let touchedFiles: string[] = [];
		try {
			touchedFiles = gitExec(workDir, ["diff", "--name-only", `${targetRef}...HEAD`])
				.split("\n")
				.map((s) => s.trim())
				.filter(Boolean);
		} catch {
			touchedFiles = [];
		}
		const leaseCheck = await pulse.checkFileLeaseConflict(req.project, req.runId, touchedFiles);
		if (leaseCheck.conflict && leaseCheck.holder) {
			await pulse.emit({
				ts: new Date().toISOString(),
				source: "plexus",
				kind: "land.held_by_lease",
				project: req.project,
				run_id: req.runId,
				vascular_commit: vascularCommit,
				payload: {
					branch: req.branch,
					held_files: leaseCheck.heldFiles,
					holder_run_id: leaseCheck.holder.run_id,
					holder_owner: leaseCheck.holder.owner,
					holder_mode: leaseCheck.holder.mode,
				},
			});
			return {
				status: "held_by_lease",
				heldFiles: leaseCheck.heldFiles,
				holderRunId: leaseCheck.holder.run_id,
				holderOwner: leaseCheck.holder.owner,
			};
		}

		const rebaseStartNs = process.hrtime.bigint();
		try {
			gitExec(workDir, ["rebase", "-q", targetRef]);
		} catch {
			let conflicts: string[] = [];
			try {
				const out = gitExec(workDir, ["diff", "--name-only", "--diff-filter=U"]);
				conflicts = out.split("\n").map((s) => s.trim()).filter(Boolean);
			} catch {
				conflicts = [];
			}
			try {
				gitExec(workDir, ["rebase", "--abort"]);
			} catch {
				// Best-effort abort.
			}
			await pulse.emit({
				ts: new Date().toISOString(),
				source: "plexus",
				kind: "land.conflict",
				project: req.project,
				run_id: req.runId,
				vascular_commit: vascularCommit,
				payload: { branch: req.branch, conflicting_files: conflicts },
			});
			return { status: "conflict", conflictingFiles: conflicts };
		}

		const rebaseDurationUs = Math.max(1, Number((process.hrtime.bigint() - rebaseStartNs) / 1000n));
		await pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "land.rebase",
			project: req.project,
			run_id: req.runId,
			vascular_commit: vascularCommit,
			duration_ms: Math.round((rebaseDurationUs / 1000) * 1000) / 1000,
			payload: { branch: req.branch, duration_us: rebaseDurationUs },
		});

		const candidateSha = gitExec(workDir, ["rev-parse", "HEAD"]);
		if (req.preLandCheck) {
			const chk = await req.preLandCheck(workDir, candidateSha);
			if (!chk.ok) {
				await pulse.emit({
					ts: new Date().toISOString(),
					source: "plexus",
					kind: "land.rejected",
					project: req.project,
					run_id: req.runId,
					vascular_commit: vascularCommit,
					payload: { branch: req.branch, candidate_sha: candidateSha, reason: chk.reason ?? "check failed" },
				});
				return { status: "check_failed", reason: chk.reason ?? "pre-land check failed" };
			}
		}

		let prUrl: string | undefined;

		if (req.repoDir) {
			const absRepo = resolve(req.repoDir);

			if (publish === "pr") {
				const remote = req.remoteUrl ?? "origin";
				prUrl = publishViaPr({
					repoDir: absRepo,
					remote,
					candidateSha,
					branch: req.branch,
					baseBranch,
					title: req.prTitle ?? `vascular: ${req.runId}`,
					body: req.prBody ?? `Automated change from Vascular run \`${req.runId}\` (\`${candidateSha.slice(0, 8)}\`).`,
				});
			} else {
				const ff = fastForwardLocalBranch(absRepo, baseBranch, candidateSha);
				if (!ff.ok) {
					return { status: "workdir_dirty", dirtyFiles: ff.dirtyFiles, reason: ff.reason };
				}
				if (publish === "push") {
					const remote = req.remoteUrl ?? "origin";
					gitExec(
						absRepo,
						["push", "-q", remote, `refs/heads/${baseBranch}:refs/heads/${baseBranch}`],
						{ VASCULAR_LANDER_TOKEN: req.landerToken ?? DEFAULT_LANDER_TOKEN },
					);
				}
				// Clean up any materialized takeover worktree & canonical Rex session for this landed task.
				const taskWt = listWorktrees(absRepo).find((w) => w.branch === req.branch);
				if (taskWt && resolve(taskWt.path) !== absRepo) {
					removeWorktree(absRepo, taskWt.path);
				}
				await closeTaskSession(req.runId).catch(() => {});
				// Prune merged ephemeral vascular/* task branch refs so refs never accumulate over time.
				if (!listWorktrees(absRepo).some((w) => w.branch === req.branch)) {
					if (req.branch.startsWith("vascular/")) {
						try {
							gitExec(absRepo, ["update-ref", "-d", `refs/heads/${req.branch}`]);
						} catch {
							gitExec(absRepo, ["update-ref", `refs/heads/${req.branch}`, candidateSha]);
						}
					} else {
						gitExec(absRepo, ["update-ref", `refs/heads/${req.branch}`, candidateSha]);
					}
				}
				// Keep _merge worktree cleanly detached at the new baseBranch tip.
				const newTip = resolveRef(absRepo, `refs/heads/${baseBranch}`);
				gitExec(workDir, ["checkout", "--detach", "-f", "-q", newTip]);
			}
		} else {
			gitExec(workDir, ["push", "-q", "origin", `HEAD:refs/heads/${baseBranch}`], {
				VASCULAR_LANDER_TOKEN: req.landerToken ?? DEFAULT_LANDER_TOKEN,
			});
		}

		await pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "land.completed",
			project: req.project,
			run_id: req.runId,
			vascular_commit: vascularCommit,
			payload: {
				branch: req.branch,
				commit_sha: candidateSha,
				publish,
				...(prUrl ? { pr_url: prUrl } : {}),
			},
		});
		return { status: "landed", commitSha: candidateSha, alreadyLanded: false, publish, ...(prUrl ? { prUrl } : {}) };
	} finally {
		await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lockKey]).catch(() => {});
		client.release();
		if (scratch) rmSync(scratch, { recursive: true, force: true });
	}
}

/**
 * Autofix wrapper on `landBranch`:
 * If a rebase conflict occurs, invokes `autofix` to produce a resolved branch commit
 * (retaining the `Vascular-Run` trailer) and retries once.
 */
export async function landWithAutofix(
	pool: pg.Pool,
	pulse: PulseClient,
	req: LandRequest,
	autofix: (conflictingFiles: string[]) => Promise<boolean>,
): Promise<LandResult> {
	const first = await landBranch(pool, pulse, req);
	if (first.status !== "conflict") return first;
	const fixed = await autofix(first.conflictingFiles);
	if (!fixed) return first;
	return landBranch(pool, pulse, req);
}
