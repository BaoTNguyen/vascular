import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { DEFAULT_LANDER_TOKEN } from "./forge.ts";
import type { PulseClient } from "./pulse.ts";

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
