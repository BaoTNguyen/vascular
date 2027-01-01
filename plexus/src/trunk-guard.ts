import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type pg from "pg";
import { DEFAULT_LANDER_TOKEN } from "./forge.ts";
import { fastForwardLocalBranch } from "./land.ts";
import type { PulseClient, TestFlakeRow } from "./pulse.ts";
import { resolveRef } from "./worktree.ts";

const MIGRATION_FILE_RE = /(^|\/)(migrations?|alembic)\/|\.sql$|(^|\/)schema\.prisma$/i;

function git(cwd: string, args: string[], envExtra?: Record<string, string>): string {
	return execFileSync(
		"git",
		["-C", cwd, "-c", "user.name=Vascular Trunk Guard", "-c", "user.email=trunk-guard@vascular.local", ...args],
		{
			encoding: "utf8",
			env: envExtra ? { ...process.env, ...envExtra } : process.env,
			stdio: ["ignore", "pipe", "pipe"],
		},
	).trim();
}

export class FlakeTracker {
	readonly #pulse: PulseClient;

	constructor(pulse: PulseClient) {
		this.#pulse = pulse;
	}

	/**
	 * Verifies whether a failing test is a flake by re-running it once on the same commit.
	 * If it passes on immediate re-run, records and quarantines it in `pulse.test_flakes`
	 * so it stops poisoning speculative Gate 0 stacks (PM-3).
	 */
	async checkAndQuarantineFlake(opts: {
		project: string;
		testName: string;
		commitSha: string;
		reason?: string;
		rerunTest: () => Promise<boolean>;
	}): Promise<{ flaky: boolean; row?: TestFlakeRow }> {
		const passedOnRerun = await opts.rerunTest();
		if (!passedOnRerun) {
			return { flaky: false };
		}
		const row = await this.#pulse.recordTestFlake({
			project: opts.project,
			testName: opts.testName,
			commitSha: opts.commitSha,
			reason: opts.reason ?? "Failed once then passed on immediate clean re-run",
			quarantine: true,
		});
		await this.#pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "test.quarantined",
			project: opts.project,
			payload: {
				test_name: opts.testName,
				commit_sha: opts.commitSha,
				flake_count: row.flake_count,
				reason: row.last_reason,
			},
		});
		return { flaky: true, row };
	}

	async listQuarantined(project: string): Promise<TestFlakeRow[]> {
		return this.#pulse.listQuarantinedTests(project);
	}

	async unquarantine(project: string, testName: string): Promise<boolean> {
		return this.#pulse.unquarantineTest(project, testName);
	}
}

export interface BisectResult {
	culpritSha: string | null;
	commitsInspected: number;
	totalRangeCommits: number;
}

/**
 * Automated O(log N) binary-search culprit bisector over `(lastGreenSha..headSha]`:
 * Finds the exact first commit in the first-parent range that fails `verifyCommit(sha)`.
 */
export async function bisectCulpritCommit(
	repoDir: string,
	lastGreenSha: string,
	headSha: string,
	verifyCommit: (sha: string) => Promise<boolean>,
): Promise<BisectResult> {
	const absRepo = resolve(repoDir);
	const raw = git(absRepo, ["rev-list", "--reverse", "--first-parent", `${lastGreenSha}..${headSha}`]);
	const commits = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
	if (commits.length === 0) {
		return { culpritSha: null, commitsInspected: 0, totalRangeCommits: 0 };
	}
	if (commits.length === 1) {
		const ok = await verifyCommit(commits[0]!);
		return { culpritSha: ok ? null : commits[0]!, commitsInspected: 1, totalRangeCommits: 1 };
	}

	let lo = 0;
	let hi = commits.length - 1;
	let commitsInspected = 0;
	let firstBad: string | null = null;

	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const sha = commits[mid]!;
		commitsInspected += 1;
		const ok = await verifyCommit(sha);
		if (ok) {
			lo = mid + 1;
		} else {
			firstBad = sha;
			hi = mid - 1;
		}
	}

	return {
		culpritSha: firstBad,
		commitsInspected,
		totalRangeCommits: commits.length,
	};
}

export interface RevertCulpritOptions {
	project: string;
	repoDir: string;
	culpritSha: string;
	/** Integration branch to revert on (default `"dev"`). NEVER reverts `main` directly. */
	integrationBranch?: string;
	remoteUrl?: string;
	push?: boolean;
	isPrivate?: boolean;
	landerToken?: string;
	/** PM-7 Revert Storm Circuit Breaker: max auto-reverts allowed in `windowMs` (default 2 in 30m). */
	maxRevertsInWindow?: number;
	windowMs?: number;
	reason: string;
}

export type RevertCulpritResult =
	| {
			status: "reverted";
			culpritSha: string;
			revertSha: string;
			originRunId: string | null;
			pushed: boolean;
	  }
	| {
			status: "blocked_migration";
			culpritSha: string;
			migrationFiles: string[];
			reason: string;
	  }
	| {
			status: "circuit_breaker_tripped";
			culpritSha: string;
			recentReverts: number;
			reason: string;
	  }
	| {
			status: "revert_conflict";
			culpritSha: string;
			reason: string;
	  }
	| {
			status: "workdir_dirty";
			dirtyFiles: string[];
			reason: string;
	  };

function parseVascularRunTrailer(commitMessage: string): string | null {
	const m = /^Vascular-Run:\s*(\S+)\s*$/m.exec(commitMessage);
	return m ? m[1]! : null;
}

/**
 * Safely reverts a bisected culprit commit on `integrationBranch` (`dev`) in an isolated
 * detached worktree while enforcing:
 * - PM-6: Never auto-reverts DB migrations / SQL schema files (pauses queue + alerts operator).
 * - PM-7: Circuit breaker pauses `merge_queue` after 2 auto-reverts within 30 minutes.
 * - Never touches `main` (release branch stays Last Known Good).
 */
export async function revertCulpritOnIntegrationBranch(
	pool: pg.Pool,
	pulse: PulseClient,
	opts: RevertCulpritOptions,
): Promise<RevertCulpritResult> {
	const absRepo = resolve(opts.repoDir);
	const integrationBranch = opts.integrationBranch ?? "dev";
	const maxReverts = opts.maxRevertsInWindow ?? 2;
	const windowMs = opts.windowMs ?? 30 * 60 * 1000;
	const lockKey = `vascular_land:${opts.project}:${integrationBranch}`;

	// PM-6: Refuse auto-reverting commits that touched DB migrations or schema files.
	const touchedRaw = execFileSync(
		"git",
		["-C", absRepo, "diff-tree", "--no-commit-id", "--name-only", "-r", "-z", opts.culpritSha],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	const touchedFiles = touchedRaw.split("\0").filter(Boolean);
	const migrationFiles = touchedFiles.filter((f) => MIGRATION_FILE_RE.test(f));
	if (migrationFiles.length > 0) {
		const reason = `Refusing to auto-revert ${opts.culpritSha.slice(0, 8)} because it touches database migrations (${migrationFiles.join(", ")}); paused merge queue for manual review.`;
		await pulse.setMergeQueuePaused(opts.project, true, reason);
		await pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "trunk.revert_blocked_migration",
			project: opts.project,
			payload: { culprit_sha: opts.culpritSha, migration_files: migrationFiles, reason },
		});
		return { status: "blocked_migration", culpritSha: opts.culpritSha, migrationFiles, reason };
	}

	// PM-7: Revert storm circuit breaker.
	const recentReverts = await pulse.countRecentEventsByKind(opts.project, "dev.reverted", windowMs);
	if (recentReverts >= maxReverts) {
		const reason = `Revert storm circuit breaker tripped (${recentReverts} auto-reverts in window); paused merge queue for ${opts.project}.`;
		await pulse.setMergeQueuePaused(opts.project, true, reason);
		await pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "trunk.revert_circuit_breaker",
			project: opts.project,
			payload: { culprit_sha: opts.culpritSha, recent_reverts: recentReverts, reason },
		});
		return { status: "circuit_breaker_tripped", culpritSha: opts.culpritSha, recentReverts, reason };
	}

	const culpritMsg = git(absRepo, ["log", "-1", "--format=%B", opts.culpritSha]);
	const originRunId = parseVascularRunTrailer(culpritMsg);

	const client = await pool.connect();
	const tmpRoot = mkdtempSync(join(tmpdir(), "vascular-revert-"));
	const wtDir = join(tmpRoot, "wt");
	try {
		await client.query("SELECT pg_advisory_lock(hashtext($1))", [lockKey]);
		const tipSha = resolveRef(absRepo, `refs/heads/${integrationBranch}`);
		git(absRepo, ["worktree", "add", "--detach", "-q", wtDir, tipSha]);

		try {
			const parentLine = git(absRepo, ["rev-list", "--parents", "-n", "1", opts.culpritSha]);
			const parentCount = Math.max(0, parentLine.split(/\s+/).filter(Boolean).length - 1);
			const revertArgs =
				parentCount > 1
					? ["revert", "--no-edit", "-m", "1", opts.culpritSha]
					: ["revert", "--no-edit", opts.culpritSha];
			git(wtDir, revertArgs);
		} catch (err) {
			try {
				git(wtDir, ["revert", "--abort"]);
			} catch {
				// Best-effort abort.
			}
			const reason = `git revert ${opts.culpritSha.slice(0, 8)} conflicted on ${integrationBranch}: ${err instanceof Error ? err.message : String(err)}`;
			await pulse.setMergeQueuePaused(opts.project, true, reason);
			return { status: "revert_conflict", culpritSha: opts.culpritSha, reason };
		}

		const revertSha = git(wtDir, ["rev-parse", "HEAD"]);
		const ff = fastForwardLocalBranch(absRepo, integrationBranch, revertSha);
		if (!ff.ok) {
			return { status: "workdir_dirty", dirtyFiles: ff.dirtyFiles, reason: ff.reason };
		}

		let pushed = false;
		if (opts.push && !opts.isPrivate) {
			const remote = opts.remoteUrl ?? "origin";
			git(absRepo, ["push", "-q", remote, `refs/heads/${integrationBranch}:refs/heads/${integrationBranch}`], {
				VASCULAR_LANDER_TOKEN: opts.landerToken ?? DEFAULT_LANDER_TOKEN,
			});
			pushed = true;
		}

		await pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "dev.reverted",
			project: opts.project,
			...(originRunId ? { run_id: originRunId } : {}),
			payload: {
				integration_branch: integrationBranch,
				culprit_sha: opts.culpritSha,
				revert_sha: revertSha,
				origin_run_id: originRunId,
				pushed,
				reason: opts.reason,
			},
		});

		return {
			status: "reverted",
			culpritSha: opts.culpritSha,
			revertSha,
			originRunId,
			pushed,
		};
	} finally {
		await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lockKey]).catch(() => {});
		client.release();
		try {
			if (existsSync(wtDir)) {
				execFileSync("git", ["-C", absRepo, "worktree", "remove", "--force", wtDir], {
					stdio: ["ignore", "ignore", "ignore"],
				});
			}
		} catch {
			// Best-effort cleanup.
		}
		rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
	}
}
