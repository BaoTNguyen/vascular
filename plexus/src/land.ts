import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { DEFAULT_LANDER_TOKEN } from "./forge.ts";
import type { PulseClient } from "./pulse.ts";

export type MergeGateTrigger =
	| "taste_ux"
	| "external_or_irreversible"
	| "unresolved_tradeoff"
	| "human_obligation";

export interface MergeGateInput {
	touchedFiles: string[];
	ciPassed: boolean;
	crossFamilyReviewPassed: boolean;
	hasBreakingContractChange?: boolean;
	hasDestructiveMigration?: boolean;
	deviatedFromPlan?: boolean;
	hasUnresolvedReviewFinding?: boolean;
	humanObligations?: string[];
}

export type MergeGateDecision =
	| { action: "auto_merge"; reason: string }
	| { action: "ask_before_merge"; triggers: MergeGateTrigger[]; reason: string }
	| { action: "hold_verification"; reason: string };

const UI_TASTE_PATTERN = /(^|\/)(web\/|ui\/|theme\.|.*\.(svelte|tsx|jsx|css|scss|html)$)/i;
const SENSITIVE_BOUNDARY_PATTERN =
	/(^|\/)(contracts\/|migrations\/|auth|passkey|policy|security|sandbox)/i;

/**
 * Enforces the factory's Auto-Merge vs. Ask-Before-Merge boundary:
 * - Auto-merges machine-verifiable internal changes once CI + cross-family review pass.
 * - Asks before merge only for: UX/taste surfaces, external/irreversible boundaries,
 *   unresolved trade-offs/review findings, or human-only obligations.
 */
export function evaluateMergeGate(input: MergeGateInput): MergeGateDecision {
	if (!input.ciPassed) {
		return { action: "hold_verification", reason: "CI checks have not passed yet" };
	}
	if (!input.crossFamilyReviewPassed) {
		return { action: "hold_verification", reason: "Cross-family review has not passed yet" };
	}

	const triggers: MergeGateTrigger[] = [];

	if (input.touchedFiles.some((f) => UI_TASTE_PATTERN.test(f))) {
		triggers.push("taste_ux");
	}
	if (
		input.hasBreakingContractChange ||
		input.hasDestructiveMigration ||
		input.touchedFiles.some((f) => SENSITIVE_BOUNDARY_PATTERN.test(f))
	) {
		triggers.push("external_or_irreversible");
	}
	if (input.deviatedFromPlan || input.hasUnresolvedReviewFinding) {
		triggers.push("unresolved_tradeoff");
	}
	if ((input.humanObligations?.length ?? 0) > 0) {
		triggers.push("human_obligation");
	}

	if (triggers.length === 0) {
		return {
			action: "auto_merge",
			reason: "Machine-verifiable change with green CI and cross-family review; safe to auto-land",
		};
	}

	return {
		action: "ask_before_merge",
		triggers,
		reason: `Requires manager sign-off (${triggers.join(", ")})`,
	};
}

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
	remoteUrl: string;
	branch: string;
	landerToken?: string;
	vascularCommit?: string;
	/** Optional pre-land check hook (runs on the rebased candidate tree before pushing main). */
	preLandCheck?: (workDir: string, candidateSha: string) => Promise<{ ok: boolean; reason?: string }>;
}

export type LandResult =
	| { status: "landed"; commitSha: string; alreadyLanded: false }
	| { status: "already_landed"; commitSha: string; alreadyLanded: true }
	| { status: "conflict"; conflictingFiles: string[] }
	| { status: "held_by_lease"; heldFiles: string[]; holderRunId: string; holderOwner: string }
	| { status: "check_failed"; reason: string };

function gitExec(cwd: string, args: string[], envExtra?: Record<string, string>): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: envExtra ? { ...process.env, ...envExtra } : process.env,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function findAlreadyLandedCommit(workDir: string, runId: string): string | null {
	const sha = gitExec(workDir, [
		"log",
		"origin/main",
		`--grep=^Vascular-Run: ${runId}$`,
		"--format=%H",
		"-n",
		"1",
	]);
	return sha.length === 40 ? sha : null;
}

/**
 * Serial per-repo `land()` onto protected `main`:
 * - Serialized per repository via a Postgres session advisory lock (`pg_advisory_lock`).
 * - Crash-idempotent via ancestry check on the `Vascular-Run: <runId>` trailer.
 * - Linear history via rebase onto `origin/main` + fast-forward push with lander token.
 * - Cleanly reports rebase conflicts so `plexus` can spawn a fix run.
 */
export async function landBranch(
	pool: pg.Pool,
	pulse: PulseClient,
	req: LandRequest,
): Promise<LandResult> {
	const client = await pool.connect();
	const lockKey = `vascular:land:${req.remoteUrl}`;
	const vascularCommit = req.vascularCommit ?? "0000000000000000000000000000000000000000";
	const scratch = mkdtempSync(join(tmpdir(), "plexus-land-"));

	try {
		await client.query("SELECT pg_advisory_lock(hashtext($1))", [lockKey]);

		const workDir = join(scratch, "repo");
		execFileSync("git", ["clone", "-q", req.remoteUrl, workDir], { stdio: "pipe" });
		gitExec(workDir, ["fetch", "-q", "origin", "main", req.branch]);

		// Crash-idempotency check: if a commit carrying `Vascular-Run: <runId>` is already on main, do nothing.
		const existing = findAlreadyLandedCommit(workDir, req.runId);
		if (existing) {
			return { status: "already_landed", commitSha: existing, alreadyLanded: true };
		}

		gitExec(workDir, ["config", "user.name", "vascular-lander"]);
		gitExec(workDir, ["config", "user.email", "lander@vascular.invalid"]);
		gitExec(workDir, ["checkout", "-q", "-B", "landing", `origin/${req.branch}`]);

		// Soft File-Scope Lease Hold: pause landing if an engineer actively holds an Editor/Rex lease on any touched file.
		let touchedFiles: string[] = [];
		try {
			touchedFiles = gitExec(workDir, ["diff", "--name-only", "origin/main...HEAD"])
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
			gitExec(workDir, ["rebase", "-q", "origin/main"]);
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

		gitExec(workDir, ["push", "-q", "origin", "HEAD:refs/heads/main"], {
			VASCULAR_LANDER_TOKEN: req.landerToken ?? DEFAULT_LANDER_TOKEN,
		});
		await pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "land.completed",
			project: req.project,
			run_id: req.runId,
			vascular_commit: vascularCommit,
			payload: { branch: req.branch, commit_sha: candidateSha },
		});
		return { status: "landed", commitSha: candidateSha, alreadyLanded: false };
	} finally {
		await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lockKey]).catch(() => {});
		client.release();
		rmSync(scratch, { recursive: true, force: true });
	}
}

/**
 * Stage 4.6 autofix on `land()`:
 * Attempts serial `landBranch`; if a rebase conflict occurs, invokes `autofix` to
 * produce a resolved branch commit (retaining the `Vascular-Run` trailer) and retries once.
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
