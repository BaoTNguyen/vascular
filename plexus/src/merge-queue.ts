import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type pg from "pg";
import { DEFAULT_LANDER_TOKEN } from "./forge.ts";
import { fastForwardLocalBranch, type PublishMode } from "./land.ts";
import { filterChecksByPhase, loadChecksFromMain, type LymphCheckSpec } from "./lymph.ts";
import type { MergeQueueRow, PulseClient } from "./pulse.ts";
import { reconcileCandidate, type ReconcileAgentFn } from "./reconciler.ts";
import { resolveRef } from "./worktree.ts";

const SERIAL_CRITICAL_RE =
	/(^|\/)(migrations?|alembic|contracts|proto)\/|\.sql$|(^|\/)(schema\.prisma|factory\.toml|vascular\.toml|Cargo\.lock|package-lock\.json)$/;

export function classifyMergeLane(
	repoDir: string,
	baseBranch: string,
	candidateSha: string,
	checks?: LymphCheckSpec[],
): string {
	const absRepo = resolve(repoDir);
	let changedFiles: string[] = [];
	try {
		const raw = execFileSync(
			"git",
			["-C", absRepo, "diff", "--name-only", "-z", `refs/heads/${baseBranch}..${candidateSha}`],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);
		changedFiles = raw.split("\0").filter(Boolean);
	} catch {
		return "default";
	}
	if (changedFiles.length === 0) return "default";
	if (changedFiles.some((f) => SERIAL_CRITICAL_RE.test(f))) {
		return "serial_critical";
	}

	const resolvedChecks =
		checks ?? filterChecksByPhase(loadChecksFromMain(absRepo, `refs/heads/${baseBranch}`), "pre_land");
	const scoped = resolvedChecks.filter((c) => c.paths && c.paths.length > 0);
	const matches = (file: string, prefixes: string[]) =>
		prefixes.some((p) => file === p || file.startsWith(p.endsWith("/") ? p : `${p}/`));

	const matchingScopes = scoped.filter((c) => changedFiles.every((f) => matches(f, c.paths!)));
	if (matchingScopes.length === 1) {
		return `scope:${matchingScopes[0]!.name}`;
	}
	return "default";
}

export interface BinaryTreeBatchResult<T> {
	passed: T[];
	failed: T[];
	verificationsRun: number;
}

/**
 * O(log N) binary-tree batching/bisection for high queue depths (> 6 commits):
 * Tests the full batch first; if green, all items pass in 1 run.
 * If red, splits in half recursively to isolate only the failing item(s).
 */
export async function binaryTreeBatch<T>(
	items: T[],
	verifyBatch: (batch: T[]) => Promise<boolean>,
): Promise<BinaryTreeBatchResult<T>> {
	if (items.length === 0) return { passed: [], failed: [], verificationsRun: 0 };
	let verificationsRun = 0;
	const passed: T[] = [];
	const failed: T[] = [];

	const solve = async (slice: T[]): Promise<void> => {
		verificationsRun += 1;
		const ok = await verifyBatch(slice);
		if (ok) {
			passed.push(...slice);
			return;
		}
		if (slice.length === 1) {
			failed.push(slice[0]!);
			return;
		}
		const mid = Math.ceil(slice.length / 2);
		await solve(slice.slice(0, mid));
		await solve(slice.slice(mid));
	};

	await solve(items);
	return { passed, failed, verificationsRun };
}

export interface MergeQueueVerifyFn {
	(input: {
		entry: MergeQueueRow;
		speculativeSha: string;
		baseBranch: string;
		repoDir: string;
	}): Promise<{ ok: boolean; reason?: string }>;
}

export interface ProcessLaneOptions {
	repoDir: string;
	baseBranch?: string;
	publish?: PublishMode;
	remoteUrl?: string;
	isPrivate?: boolean;
	landerToken?: string;
	maxSpeculativeDepth?: number;
	alwaysReview?: string[];
	structuralMergeBin?: string | null;
	reconcileAgent?: ReconcileAgentFn;
	verifyCandidate: MergeQueueVerifyFn;
}

export interface LaneProcessReport {
	lane: string;
	landed: Array<{ entryId: string; commitSha: string }>;
	evicted: Array<{ entryId: string; reason: string }>;
	waitingApproval: Array<{ entryId: string; reconciledSha: string; reason: string }>;
	speculativeWaves: number;
}

export class MergeQueueService {
	readonly #pool: pg.Pool;
	readonly #pulse: PulseClient;

	constructor(pool: pg.Pool, pulse: PulseClient) {
		this.#pool = pool;
		this.#pulse = pulse;
	}

	async enqueue(input: {
		project: string;
		goalId: string;
		runId: string;
		branch: string;
		candidateSha: string;
		repoDir: string;
		baseBranch?: string;
		lane?: string;
	}): Promise<MergeQueueRow> {
		const baseBranch = input.baseBranch ?? "main";
		const lane = input.lane ?? classifyMergeLane(input.repoDir, baseBranch, input.candidateSha);
		const entryId = `mq_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const row = await this.#pulse.enqueueMergeEntry({
			entryId,
			project: input.project,
			goalId: input.goalId,
			runId: input.runId,
			branch: input.branch,
			candidateSha: input.candidateSha,
			baseBranch,
			lane,
		});
		await this.#pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "merge_queue.enqueued",
			project: input.project,
			run_id: input.runId,
			payload: { entry_id: row.entry_id, branch: row.branch, candidate_sha: row.candidate_sha, lane: row.lane },
		});
		return row;
	}

	async evict(entryId: string, reason: string): Promise<MergeQueueRow | null> {
		const updated = await this.#pulse.updateMergeQueueEntry(entryId, { status: "evicted", reason });
		if (updated) {
			await this.#pulse.emit({
				ts: new Date().toISOString(),
				source: "plexus",
				kind: "merge_queue.evicted",
				project: updated.project,
				run_id: updated.run_id,
				payload: { entry_id: entryId, lane: updated.lane, reason },
			});
		}
		return updated;
	}

	async forceSerial(entryId: string): Promise<MergeQueueRow | null> {
		const updated = await this.#pulse.updateMergeQueueEntry(entryId, {
			lane: "serial_critical",
			status: "queued",
			speculativeBaseSha: null,
			reason: "Forced into serial_critical lane by operator",
		});
		if (updated) {
			await this.#pulse.emit({
				ts: new Date().toISOString(),
				source: "plexus",
				kind: "merge_queue.forced_serial",
				project: updated.project,
				run_id: updated.run_id,
				payload: { entry_id: entryId },
			});
		}
		return updated;
	}

	async setPaused(project: string, paused: boolean, reason?: string): Promise<void> {
		await this.#pulse.setMergeQueuePaused(project, paused, reason);
		await this.#pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: paused ? "merge_queue.paused" : "merge_queue.resumed",
			project,
			payload: { paused, reason: reason ?? null },
		});
	}

	async recoverStaleInFlight(project?: string): Promise<number> {
		return this.#pulse.recoverStaleMergeQueueEntries(project);
	}

	async processLane(project: string, lane: string, opts: ProcessLaneOptions): Promise<LaneProcessReport> {
		const report: LaneProcessReport = {
			lane,
			landed: [],
			evicted: [],
			waitingApproval: [],
			speculativeWaves: 0,
		};
		const state = await this.#pulse.getMergeQueueState(project);
		if (state.paused) return report;

		const absRepo = resolve(opts.repoDir);
		const baseBranch = opts.baseBranch ?? "main";
		const maxDepth = lane === "serial_critical" ? 1 : Math.max(1, Math.min(4, opts.maxSpeculativeDepth ?? 4));
		const publish = opts.publish ?? "local";

		for (;;) {
			const currentState = await this.#pulse.getMergeQueueState(project);
			if (currentState.paused) break;

			const queued = (await this.#pulse.listMergeQueue(project, { statuses: ["queued"] })).filter(
				(e) => e.lane === lane,
			);
			if (queued.length === 0) break;

			const batch = queued.slice(0, maxDepth);
			report.speculativeWaves += 1;

			// Build speculative stack on top of current baseBranch tip.
			let rollingBase = resolveRef(absRepo, `refs/heads/${baseBranch}`);
			const prepared: Array<{
				entry: MergeQueueRow;
				speculativeBaseSha: string;
				speculativeSha: string;
			}> = [];
			let blockedAtIndex = -1;

			for (let i = 0; i < batch.length; i += 1) {
				const entry = batch[i]!;
				await this.#pulse.updateMergeQueueEntry(entry.entry_id, {
					status: "reconciling",
					speculativeBaseSha: rollingBase,
				});

				// Find merge-base between rollingBase and candidate for accurate allowed-files scope.
				let mergeBase = rollingBase;
				try {
					mergeBase = execFileSync("git", ["-C", absRepo, "merge-base", rollingBase, entry.candidate_sha], {
						encoding: "utf8",
						stdio: ["ignore", "pipe", "pipe"],
					}).trim();
				} catch {
					mergeBase = rollingBase;
				}

				const rec = await reconcileCandidate({
					repoDir: absRepo,
					project,
					runId: entry.run_id,
					baseSha: mergeBase,
					oursSha: rollingBase,
					theirsSha: entry.candidate_sha,
					isPrivate: opts.isPrivate,
					alwaysReview: opts.alwaysReview,
					structuralMergeBin: opts.structuralMergeBin,
					reconcileAgent: opts.reconcileAgent,
				});

				if (rec.status === "conflict") {
					await this.evict(entry.entry_id, rec.reason);
					report.evicted.push({ entryId: entry.entry_id, reason: rec.reason });
					blockedAtIndex = i;
					break;
				}

				if (rec.status === "needs_approval") {
					await this.#pulse.updateMergeQueueEntry(entry.entry_id, {
						status: "waiting_approval",
						reconciledSha: rec.reconciledSha,
						reason: rec.reason,
					});
					report.waitingApproval.push({
						entryId: entry.entry_id,
						reconciledSha: rec.reconciledSha,
						reason: rec.reason,
					});
					blockedAtIndex = i;
					break;
				}

				await this.#pulse.updateMergeQueueEntry(entry.entry_id, {
					status: "verifying_gate0",
					speculativeBaseSha: rollingBase,
					reconciledSha: rec.reconciledSha,
				});
				prepared.push({
					entry,
					speculativeBaseSha: rollingBase,
					speculativeSha: rec.reconciledSha,
				});
				rollingBase = rec.reconciledSha;
			}

			// Verify all prepared speculative commits in parallel.
			const verdicts = await Promise.all(
				prepared.map((p) =>
					opts.verifyCandidate({
						entry: p.entry,
						speculativeSha: p.speculativeSha,
						baseBranch,
						repoDir: absRepo,
					}),
				),
			);

			// Commit passing prefix atomically under Postgres advisory lock for baseBranch.
			const lockKey = `vascular_land:${project}:${baseBranch}`;
			let firstFailedIdx = -1;
			for (let i = 0; i < prepared.length; i += 1) {
				const p = prepared[i]!;
				const v = verdicts[i]!;
				if (!v.ok) {
					const reason = v.reason ?? "Gate 0 verification failed";
					await this.evict(p.entry.entry_id, reason);
					report.evicted.push({ entryId: p.entry.entry_id, reason });
					firstFailedIdx = i;
					break;
				}

				const client = await this.#pool.connect();
				try {
					await client.query("SELECT pg_advisory_lock(hashtext($1))", [lockKey]);
					const liveTip = resolveRef(absRepo, `refs/heads/${baseBranch}`);
					let landSha = p.speculativeSha;
					if (liveTip !== p.speculativeBaseSha) {
						// Another lane advanced baseBranch concurrently.
						// Only fast-path re-reconcile if the intervening trunk changes are strictly disjoint
						// from our candidate's files and touched no serial_critical paths; otherwise re-verify.
						const readDiff = (a: string, b: string) =>
							execFileSync("git", ["-C", absRepo, "diff", "--name-only", "-z", `${a}..${b}`], {
								encoding: "utf8",
								stdio: ["ignore", "pipe", "pipe"],
							})
								.split("\0")
								.filter(Boolean);
						const trunkChanged = readDiff(p.speculativeBaseSha, liveTip);
						const candChanged = new Set(readDiff(p.speculativeBaseSha, p.speculativeSha));
						const unsafeOverlap =
							trunkChanged.some((f) => candChanged.has(f) || SERIAL_CRITICAL_RE.test(f));
						if (unsafeOverlap) {
							await this.#pulse.updateMergeQueueEntry(p.entry.entry_id, {
								status: "queued",
								speculativeBaseSha: null,
								attempt: p.entry.attempt + 1,
							});
							firstFailedIdx = i;
							break;
						}

						let mb = liveTip;
						try {
							mb = execFileSync("git", ["-C", absRepo, "merge-base", liveTip, p.speculativeSha], {
								encoding: "utf8",
								stdio: ["ignore", "pipe", "pipe"],
							}).trim();
						} catch {
							mb = liveTip;
						}
						const rebased = await reconcileCandidate({
							repoDir: absRepo,
							project,
							runId: p.entry.run_id,
							baseSha: mb,
							oursSha: liveTip,
							theirsSha: p.speculativeSha,
							isPrivate: opts.isPrivate,
							alwaysReview: opts.alwaysReview,
							structuralMergeBin: opts.structuralMergeBin,
							reconcileAgent: opts.reconcileAgent,
						});
						if (rebased.status !== "reconciled") {
							// Put back in queue for clean next-wave verification.
							await this.#pulse.updateMergeQueueEntry(p.entry.entry_id, {
								status: "queued",
								speculativeBaseSha: null,
								attempt: p.entry.attempt + 1,
							});
							firstFailedIdx = i;
							break;
						}
						landSha = rebased.reconciledSha;
					}

					const ff = fastForwardLocalBranch(absRepo, baseBranch, landSha);
					if (!ff.ok) {
						await this.#pulse.updateMergeQueueEntry(p.entry.entry_id, {
							status: "paused",
							reason: ff.reason,
						});
						firstFailedIdx = i;
						break;
					}
					if (publish === "push" && !opts.isPrivate) {
						const remote = opts.remoteUrl ?? "origin";
						execFileSync(
							"git",
							["-C", absRepo, "push", "-q", remote, `refs/heads/${baseBranch}:refs/heads/${baseBranch}`],
							{
								env: { ...process.env, VASCULAR_LANDER_TOKEN: opts.landerToken ?? DEFAULT_LANDER_TOKEN },
								stdio: ["ignore", "pipe", "pipe"],
							},
						);
					}
					await this.#pulse.updateMergeQueueEntry(p.entry.entry_id, {
						status: "landed",
						reconciledSha: landSha,
						reason: null,
					});
					await this.#pulse.emit({
						ts: new Date().toISOString(),
						source: "plexus",
						kind: "merge_queue.landed",
						project,
						run_id: p.entry.run_id,
						payload: { entry_id: p.entry.entry_id, lane, commit_sha: landSha, base_branch: baseBranch },
					});
					report.landed.push({ entryId: p.entry.entry_id, commitSha: landSha });
				} finally {
					await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lockKey]).catch(() => {});
					client.release();
				}
			}

			// Any speculative entries after the failed one are reset to `queued` so the next wave re-speculates on the clean tip!
			if (firstFailedIdx >= 0) {
				for (let j = firstFailedIdx + 1; j < prepared.length; j += 1) {
					const downstream = prepared[j]!;
					await this.#pulse.updateMergeQueueEntry(downstream.entry.entry_id, {
						status: "queued",
						speculativeBaseSha: null,
						attempt: downstream.entry.attempt + 1,
					});
				}
			}

			// Avoid infinite loop if nothing made progress (e.g. paused due to workdir_dirty).
			if (
				firstFailedIdx === 0 &&
				blockedAtIndex < 0 &&
				report.evicted.length === 0 &&
				report.landed.length === 0
			) {
				break;
			}
		}

		return report;
	}

	/**
	 * Processes all active lanes for `project`:
	 * - Disjoint `scope:*` lanes run concurrently via `Promise.all`.
	 * - `serial_critical` runs strictly 1-by-1 after/separately from parallel lanes.
	 */
	async processProject(project: string, opts: ProcessLaneOptions): Promise<LaneProcessReport[]> {
		const queued = await this.#pulse.listMergeQueue(project, { statuses: ["queued"] });
		const lanes = Array.from(new Set(queued.map((e) => e.lane)));
		const parallelLanes = lanes.filter((l) => l !== "serial_critical");
		const hasSerial = lanes.includes("serial_critical");

		const reports = await Promise.all(parallelLanes.map((lane) => this.processLane(project, lane, opts)));
		if (hasSerial) {
			reports.push(await this.processLane(project, "serial_critical", opts));
		}
		return reports;
	}
}
