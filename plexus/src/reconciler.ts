import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { classifyChange, countChange, type BlastRadius, type DecisionModel, type DirectionText } from "./blast-radius.ts";

export interface ReconcileAgentInput {
	workDir: string;
	baseSha: string;
	oursSha: string;
	theirsSha: string;
	conflictingFiles: string[];
	oursSpec: string;
	theirsSpec: string;
	/** True when project is private: reconciler MUST stay local-only with no network. */
	isPrivate: boolean;
}

export type ReconcileAgentFn = (
	input: ReconcileAgentInput,
) => Promise<{ ok: boolean; reason?: string }>;

export interface ReconcileOptions {
	repoDir: string;
	project: string;
	runId: string;
	/** Base commit that both ours and theirs diverged from (or merge-base). */
	baseSha: string;
	/** Current trunk/speculative tip (`ours`). */
	oursSha: string;
	/** Incoming candidate commit (`theirs`). */
	theirsSha: string;
	oursSpec?: string;
	theirsSpec?: string;
	isPrivate?: boolean;
	alwaysReview?: string[];
	directions?: DirectionText[];
	decisionModel?: DecisionModel;
	/** Optional structural/AST merge binary (defaults to auto-detecting `mergiraf` on PATH). */
	structuralMergeBin?: string | null;
	/** Stage 2b sandboxed reconciler callback (max 1 attempt, timeout enforced). */
	reconcileAgent?: ReconcileAgentFn;
	/** Hard timeout for Stage 2b reconciler agent (default 120_000ms). */
	timeoutMs?: number;
}

export type ReconcileResult =
	| {
			status: "reconciled";
			method: "git" | "structural" | "agent";
			reconciledSha: string;
			radius: BlastRadius;
	  }
	| {
			status: "needs_approval";
			method: "structural" | "agent";
			reconciledSha: string;
			outOfScopeFiles: string[];
			radius: BlastRadius;
			reason: string;
	  }
	| {
			status: "conflict";
			conflictingFiles: string[];
			reason: string;
	  };

function git(cwd: string, args: string[]): string {
	return execFileSync(
		"git",
		["-C", cwd, "-c", "user.name=Vascular Reconciler", "-c", "user.email=reconciler@vascular.local", ...args],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

function diffFiles(repoDir: string, fromSha: string, toSha: string): string[] {
	try {
		const raw = execFileSync("git", ["-C", repoDir, "diff", "--name-only", "-z", `${fromSha}..${toSha}`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return raw.split("\0").filter(Boolean);
	} catch {
		return [];
	}
}

function listUnmerged(workDir: string): string[] {
	try {
		const raw = execFileSync("git", ["-C", workDir, "diff", "--name-only", "--diff-filter=U", "-z"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return raw.split("\0").filter(Boolean);
	} catch {
		return [];
	}
}

function hasBinaryOnPath(bin: string): boolean {
	try {
		execFileSync("which", [bin], { stdio: ["ignore", "ignore", "ignore"] });
		return true;
	} catch {
		return false;
	}
}

function attemptStructuralMerge(workDir: string, conflictingFiles: string[], bin: string): boolean {
	let allResolved = true;
	for (const relPath of conflictingFiles) {
		try {
			execFileSync(bin, ["solve", join(workDir, relPath)], {
				cwd: workDir,
				stdio: ["ignore", "pipe", "pipe"],
				timeout: 15_000,
			});
			git(workDir, ["add", "--", relPath]);
		} catch {
			allResolved = false;
		}
	}
	return allResolved && listUnmerged(workDir).length === 0;
}

/**
 * 2-Stage Conflict Resolution Engine (Phase 2, Layer 2):
 * 1. Attempts clean git cherry-pick/merge in an isolated ephemeral worktree.
 * 2. Stage 2a: If conflicted and a structural/AST merger (`mergiraf`) is available, attempts deterministic structural solve.
 * 3. Stage 2b: If still conflicted and a `reconcileAgent` is provided, runs a single bounded attempt (default 120s).
 * 4. Mandatory PM-4 Safety Gate: ALWAYS re-runs `blast-radius.ts` on the reconciled commit `A ⊕ B`, and escalates to
 *    `needs_approval` if any file outside `files(A) ∪ files(B)` was modified or risk escalated to `"ask"`.
 */
export async function reconcileCandidate(opts: ReconcileOptions): Promise<ReconcileResult> {
	const absRepo = resolve(opts.repoDir);
	const tmpRoot = mkdtempSync(join(tmpdir(), "vascular-reconcile-"));
	const wtDir = join(tmpRoot, "wt");

	const allowedFiles = new Set<string>([
		...diffFiles(absRepo, opts.baseSha, opts.oursSha),
		...diffFiles(absRepo, opts.baseSha, opts.theirsSha),
	]);

	try {
		git(absRepo, ["worktree", "add", "--detach", "-q", wtDir, opts.oursSha]);

		let method: "git" | "structural" | "agent" = "git";
		let clean = false;
		try {
			git(wtDir, ["merge", "--no-commit", "--no-ff", opts.theirsSha]);
			clean = true;
		} catch {
			clean = false;
		}

		if (!clean) {
			let conflicts = listUnmerged(wtDir);
			// Stage 2a: Deterministic structural/AST merge.
			const structuralBin =
				opts.structuralMergeBin === null
					? null
					: opts.structuralMergeBin ?? (hasBinaryOnPath("mergiraf") ? "mergiraf" : null);
			if (structuralBin && conflicts.length > 0) {
				if (attemptStructuralMerge(wtDir, conflicts, structuralBin)) {
					method = "structural";
					clean = true;
				} else {
					conflicts = listUnmerged(wtDir);
				}
			}

			// Stage 2b: Sandboxed Reconciler Agent (max 1 attempt, bounded timeout).
			if (!clean && opts.reconcileAgent && conflicts.length > 0) {
				const timeoutMs = opts.timeoutMs ?? 120_000;
				let timer: ReturnType<typeof setTimeout> | undefined;
				const agentOutcome = await Promise.race([
					opts.reconcileAgent({
						workDir: wtDir,
						baseSha: opts.baseSha,
						oursSha: opts.oursSha,
						theirsSha: opts.theirsSha,
						conflictingFiles: conflicts,
						oursSpec: opts.oursSpec ?? "",
						theirsSpec: opts.theirsSpec ?? "",
						isPrivate: Boolean(opts.isPrivate),
					}),
					new Promise<{ ok: false; reason: string }>((resolveTimeout) => {
						timer = setTimeout(
							() => resolveTimeout({ ok: false, reason: `reconciler timed out after ${timeoutMs}ms` }),
							timeoutMs,
						);
						timer.unref?.();
					}),
				]).finally(() => {
					if (timer) clearTimeout(timer);
				});

				if (!agentOutcome.ok) {
					return {
						status: "conflict",
						conflictingFiles: listUnmerged(wtDir).length > 0 ? listUnmerged(wtDir) : conflicts,
						reason: agentOutcome.reason ?? "reconciler agent could not resolve conflict",
					};
				}

				git(wtDir, ["add", "-A"]);
				const remaining = listUnmerged(wtDir);
				if (remaining.length > 0) {
					return {
						status: "conflict",
						conflictingFiles: remaining,
						reason: `reconciler left unmerged files: ${remaining.join(", ")}`,
					};
				}
				method = "agent";
				clean = true;
			}

			if (!clean) {
				return {
					status: "conflict",
					conflictingFiles: conflicts,
					reason: `merge conflict in ${conflicts.join(", ")}`,
				};
			}
		}

		// Create a clean single-parent commit on top of oursSha carrying the Vascular-Run trailer.
		// If the merged tree is identical to oursSha (already merged / empty no-op), reuse oursSha cleanly.
		const treeSha = git(wtDir, ["write-tree"]);
		const oursTreeSha = git(absRepo, ["rev-parse", `${opts.oursSha}^{tree}`]);
		if (treeSha === oursTreeSha) {
			const radius = await classifyChange({
				facts: countChange(absRepo, opts.oursSha, opts.oursSha),
				task: `noop ${opts.runId}`,
				alwaysReview: opts.alwaysReview,
				directions: opts.directions ?? [],
				model: opts.decisionModel,
			});
			return { status: "reconciled", method: "git", reconciledSha: opts.oursSha, radius };
		}
		const commitMsg = `vascular: reconcile ${opts.runId} (${method})\n\nVascular-Run: ${opts.runId}`;
		const reconciledSha = execFileSync(
			"git",
			[
				"-C",
				wtDir,
				"-c",
				"user.name=Vascular Reconciler",
				"-c",
				"user.email=reconciler@vascular.local",
				"commit-tree",
				treeSha,
				"-p",
				opts.oursSha,
				"-m",
				commitMsg,
			],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		).trim();

		// Mandatory PM-4 Safety Gate: check scope creep & re-classify blast radius on reconciledSha.
		const reconciledFiles = diffFiles(absRepo, opts.oursSha, reconciledSha);
		const outOfScopeFiles = reconciledFiles.filter((f) => !allowedFiles.has(f));
		const radius = await classifyChange({
			facts: countChange(absRepo, opts.oursSha, reconciledSha),
			task: `${opts.oursSpec ?? ""}\n${opts.theirsSpec ?? ""}`.trim() || `reconcile ${opts.runId}`,
			alwaysReview: opts.alwaysReview,
			directions: opts.directions ?? [],
			model: opts.decisionModel,
		});

		if (method !== "git" && (outOfScopeFiles.length > 0 || radius.action === "ask")) {
			const reasons: string[] = [];
			if (outOfScopeFiles.length > 0) {
				reasons.push(`reconciler modified out-of-scope files: ${outOfScopeFiles.join(", ")}`);
			}
			if (radius.action === "ask") {
				reasons.push(...radius.reasons);
			}
			return {
				status: "needs_approval",
				method,
				reconciledSha,
				outOfScopeFiles,
				radius,
				reason: reasons.join("; ") || "reconciled commit requires human approval",
			};
		}

		return {
			status: "reconciled",
			method,
			reconciledSha,
			radius,
		};
	} finally {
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
