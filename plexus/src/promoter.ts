import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type pg from "pg";
import { DEFAULT_LANDER_TOKEN } from "./forge.ts";
import { fastForwardLocalBranch } from "./land.ts";
import { filterChecksByPhase, loadChecksFromMain, type LymphCheckSpec } from "./lymph.ts";
import type { PulseClient } from "./pulse.ts";
import { TiaCheckCache } from "./tia-cache.ts";
import { ensureMergeWorktree, refExists, resolveRef } from "./worktree.ts";

export interface PromotionOptions {
	project: string;
	repoDir: string;
	/** Fast factory integration branch (default `"dev"`). */
	integrationBranch?: string;
	/** Protected Last Known Good branch (default `"main"`). */
	releaseBranch?: string;
	/** Optional remote name/URL to push promoted `releaseBranch` to. */
	remoteUrl?: string;
	/** Push `releaseBranch` to remote after local fast-forward (ignored when `isPrivate` is true). */
	push?: boolean;
	/** Private projects never push to any remote. */
	isPrivate?: boolean;
	landerToken?: string;
	/** Promotion lag circuit breaker threshold in commits (default 10). */
	maxLagCommits?: number;
	/**
	 * Gate 1 verification runner executed against a detached checkout of `integrationSha`.
	 * Receives the resolved `post_land` checks loaded strictly from trusted `releaseBranch:vascular.toml`.
	 */
	runGate1Check?: (
		workDir: string,
		integrationSha: string,
		checks: LymphCheckSpec[],
	) => Promise<{ ok: boolean; reason?: string }>;
}

export type PromotionResult =
	| { status: "up_to_date"; releaseSha: string }
	| {
			status: "promoted";
			fromSha: string;
			toSha: string;
			commitsPromoted: number;
			pushed: boolean;
	  }
	| {
			status: "gate1_failed";
			integrationSha: string;
			releaseSha: string;
			lagCommits: number;
			pauseAutoMerge: boolean;
			reason: string;
	  }
	| { status: "workdir_dirty"; dirtyFiles: string[]; reason: string }
	| { status: "missing_branch"; branch: string; reason: string }
	| { status: "diverged"; reason: string };

function gitExec(cwd: string, args: string[], envExtra?: Record<string, string>): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: envExtra ? { ...process.env, ...envExtra } : process.env,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

export interface PromotionLagInfo {
	integrationBranch: string;
	releaseBranch: string;
	integrationSha: string;
	releaseSha: string;
	lagCommits: number;
	exceedsLimit: boolean;
}

/**
 * Inspects how many commits `integrationBranch` (`dev`) is ahead of `releaseBranch` (`main`),
 * used by the Promotion Lag Circuit Breaker to pause new auto-merges into `dev` if Gate 1 is stuck red.
 */
export function evaluatePromotionLag(
	repoDir: string,
	integrationBranch = "dev",
	releaseBranch = "main",
	maxLagCommits = 10,
): PromotionLagInfo {
	const absRepo = resolve(repoDir);
	const integrationSha = resolveRef(absRepo, `refs/heads/${integrationBranch}`);
	const releaseSha = resolveRef(absRepo, `refs/heads/${releaseBranch}`);
	const lagCommits = Number(
		gitExec(absRepo, ["rev-list", "--count", `${releaseSha}..${integrationSha}`]) || "0",
	);
	return {
		integrationBranch,
		releaseBranch,
		integrationSha,
		releaseSha,
		lagCommits,
		exceedsLimit: lagCommits >= maxLagCommits,
	};
}

/**
 * Promotes verified commits from `integrationBranch` (`dev`) to `releaseBranch` (`main`)
 * after full Gate 1 checks pass. Keeps local and `origin` in sync atomically for non-private repos,
 * and never pushes for `private = true` repos.
 */
export async function promoteIntegrationBranch(
	pool: pg.Pool,
	pulse: PulseClient,
	opts: PromotionOptions,
): Promise<PromotionResult> {
	const absRepo = resolve(opts.repoDir);
	const integrationBranch = opts.integrationBranch ?? "dev";
	const releaseBranch = opts.releaseBranch ?? "main";
	const maxLagCommits = opts.maxLagCommits ?? 10;
	const lockKey = `vascular_promote:${opts.project}:${releaseBranch}`;

	const client = await pool.connect();
	try {
		await client.query("SELECT pg_advisory_lock(hashtext($1))", [lockKey]);

		if (!refExists(absRepo, `refs/heads/${releaseBranch}`)) {
			return {
				status: "missing_branch",
				branch: releaseBranch,
				reason: `release branch "${releaseBranch}" does not exist in ${absRepo}`,
			};
		}
		if (!refExists(absRepo, `refs/heads/${integrationBranch}`)) {
			return {
				status: "missing_branch",
				branch: integrationBranch,
				reason: `integration branch "${integrationBranch}" does not exist in ${absRepo}; create it first to enable ${integrationBranch} -> ${releaseBranch} promotion`,
			};
		}

		const lag = evaluatePromotionLag(absRepo, integrationBranch, releaseBranch, maxLagCommits);
		if (lag.lagCommits === 0 && lag.integrationSha === lag.releaseSha) {
			return { status: "up_to_date", releaseSha: lag.releaseSha };
		}

		// Ensure releaseBranch is an ancestor of integrationBranch (strict fast-forward promotion).
		try {
			execFileSync("git", ["-C", absRepo, "merge-base", "--is-ancestor", lag.releaseSha, lag.integrationSha], {
				stdio: ["ignore", "ignore", "ignore"],
			});
		} catch {
			return {
				status: "diverged",
				reason: `${releaseBranch} (${lag.releaseSha.slice(0, 8)}) is not an ancestor of ${integrationBranch} (${lag.integrationSha.slice(0, 8)}); rebase ${integrationBranch} onto ${releaseBranch} first`,
			};
		}

		// Load Gate 1 checks strictly from trusted releaseBranch:vascular.toml.
		const gate1Checks = filterChecksByPhase(
			loadChecksFromMain(absRepo, `refs/heads/${releaseBranch}`),
			"post_land",
		);

		const workDir = ensureMergeWorktree(absRepo, `refs/heads/${integrationBranch}`);
		gitExec(workDir, ["checkout", "--detach", "-f", "-q", lag.integrationSha]);

		if (opts.runGate1Check) {
			const chk = await opts.runGate1Check(workDir, lag.integrationSha, gate1Checks);
			if (!chk.ok) {
				const reason = chk.reason ?? "Gate 1 verification failed";
				// PM-5 Cache Integrity Audit: flush project cache if Gate 0 had a cached pass for this commit.
				await new TiaCheckCache(pulse).auditGate1Failure(opts.project, lag.integrationSha, reason).catch(() => {});
				await pulse.emit({
					ts: new Date().toISOString(),
					source: "plexus",
					kind: "trunk.promotion_failed",
					project: opts.project,
					payload: {
						integration_branch: integrationBranch,
						release_branch: releaseBranch,
						integration_sha: lag.integrationSha,
						release_sha: lag.releaseSha,
						lag_commits: lag.lagCommits,
						pause_auto_merge: lag.exceedsLimit,
						reason,
					},
				});
				return {
					status: "gate1_failed",
					integrationSha: lag.integrationSha,
					releaseSha: lag.releaseSha,
					lagCommits: lag.lagCommits,
					pauseAutoMerge: lag.exceedsLimit,
					reason,
				};
			}
		}

		const ff = fastForwardLocalBranch(absRepo, releaseBranch, lag.integrationSha);
		if (!ff.ok) {
			return { status: "workdir_dirty", dirtyFiles: ff.dirtyFiles, reason: ff.reason };
		}

		let pushed = false;
		if (opts.push && !opts.isPrivate) {
			const remote = opts.remoteUrl ?? "origin";
			gitExec(
				absRepo,
				["push", "-q", remote, `refs/heads/${releaseBranch}:refs/heads/${releaseBranch}`],
				{ VASCULAR_LANDER_TOKEN: opts.landerToken ?? DEFAULT_LANDER_TOKEN },
			);
			pushed = true;
		}

		await pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "trunk.promoted",
			project: opts.project,
			payload: {
				integration_branch: integrationBranch,
				release_branch: releaseBranch,
				from_sha: lag.releaseSha,
				to_sha: lag.integrationSha,
				commits_promoted: lag.lagCommits,
				pushed,
			},
		});

		return {
			status: "promoted",
			fromSha: lag.releaseSha,
			toSha: lag.integrationSha,
			commitsPromoted: lag.lagCommits,
			pushed,
		};
	} finally {
		await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lockKey]).catch(() => {});
		client.release();
	}
}
