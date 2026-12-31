import { randomUUID } from "node:crypto";
import type { ReadyTaskRow, TaskGraphStore } from "./task-graph.ts";

export interface QuotaRoomErrorOptions {
	provider: string;
	retryAt?: string | null;
	reason?: string;
	details?: Record<string, unknown>;
}

export class QuotaRoomError extends Error {
	readonly provider: string;
	readonly retryAt: string | null;
	readonly reason: string;
	readonly details?: Record<string, unknown>;

	constructor(message: string, opts: QuotaRoomErrorOptions) {
		super(message);
		this.name = "QuotaRoomError";
		this.provider = opts.provider;
		this.retryAt = opts.retryAt ?? null;
		this.reason = opts.reason ?? message;
		this.details = opts.details;
	}
}

export interface TaskDispatchContext {
	standingDirections: string | null;
}

export interface TaskSweeperOptions {
	graph: TaskGraphStore;
	maxConcurrency: number;
	onDispatchTask: (task: ReadyTaskRow, ctx: TaskDispatchContext) => Promise<void>;
	loadStandingDirections?: (
		project: string,
		task: ReadyTaskRow,
	) => Promise<string | null> | string | null;
	onRoomBlocked?: (task: ReadyTaskRow, err: QuotaRoomError) => Promise<void> | void;
	project?: string;
	intervalMs?: number;
	runIdFactory?: (task: ReadyTaskRow) => string;
}

export interface SweepResult {
	dispatched: string[];
	completed: string[];
	failed: string[];
	roomBlocked: string[];
	skippedDueToConcurrency: number;
}

function isRoomWaitActive(roomWait: Record<string, unknown> | null, nowMs: number): boolean {
	if (!roomWait) return false;
	const retryAt = roomWait.retryAt;
	if (typeof retryAt === "string" && retryAt.length > 0) {
		const parsed = Date.parse(retryAt);
		if (Number.isFinite(parsed) && parsed <= nowMs) {
			return false;
		}
	}
	return true;
}

export class TaskSweeper {
	readonly #graph: TaskGraphStore;
	readonly #maxConcurrency: number;
	readonly #onDispatchTask: TaskSweeperOptions["onDispatchTask"];
	readonly #loadStandingDirections?: TaskSweeperOptions["loadStandingDirections"];
	readonly #onRoomBlocked?: TaskSweeperOptions["onRoomBlocked"];
	readonly #project?: string;
	readonly #intervalMs: number;
	readonly #runIdFactory: (task: ReadyTaskRow) => string;

	readonly #inFlight = new Set<string>();
	#timer: NodeJS.Timeout | null = null;
	#running = false;
	#activeSweep: Promise<SweepResult> | null = null;
	#pendingSweep = false;
	#pendingPromise: Promise<SweepResult> | null = null;
	#resolvePending: ((res: SweepResult) => void) | null = null;
	#rejectPending: ((err: unknown) => void) | null = null;

	constructor(opts: TaskSweeperOptions) {
		this.#graph = opts.graph;
		this.#maxConcurrency = Math.max(1, Math.floor(opts.maxConcurrency));
		this.#onDispatchTask = opts.onDispatchTask;
		this.#loadStandingDirections = opts.loadStandingDirections;
		this.#onRoomBlocked = opts.onRoomBlocked;
		this.#project = opts.project;
		this.#intervalMs = opts.intervalMs ?? 5000;
		this.#runIdFactory =
			opts.runIdFactory ?? ((task) => `run_${task.task_id}_${randomUUID().slice(0, 8)}`);
	}

	get inFlightCount(): number {
		return this.#inFlight.size;
	}

	get isRunning(): boolean {
		return this.#running;
	}

	async sweepOnce(): Promise<SweepResult> {
		const result: SweepResult = {
			dispatched: [],
			completed: [],
			failed: [],
			roomBlocked: [],
			skippedDueToConcurrency: 0,
		};

		const available = Math.max(0, this.#maxConcurrency - this.#inFlight.size);
		if (available === 0) {
			const ready = await this.#graph.listReady(
				this.#project ? { project: this.#project } : undefined,
			);
			const nowMs = Date.now();
			result.skippedDueToConcurrency = ready.filter(
				(t) => !this.#inFlight.has(t.task_id) && !isRoomWaitActive(t.room_wait_json, nowMs),
			).length;
			return result;
		}

		const ready = await this.#graph.listReady(
			this.#project ? { project: this.#project } : undefined,
		);
		const nowMs = Date.now();
		const eligible = ready.filter(
			(t) => !this.#inFlight.has(t.task_id) && !isRoomWaitActive(t.room_wait_json, nowMs),
		);

		const toClaim = eligible.slice(0, available);
		result.skippedDueToConcurrency = Math.max(0, eligible.length - toClaim.length);

		const claimedTasks: ReadyTaskRow[] = [];
		for (const candidate of toClaim) {
			const runId = this.#runIdFactory(candidate);
			const claimed = await this.#graph.claimTask(candidate.task_id, runId);
			if (!claimed) continue;
			const merged: ReadyTaskRow = {
				...claimed,
				builtOnTaskId: candidate.builtOnTaskId,
			};
			this.#inFlight.add(merged.task_id);
			result.dispatched.push(merged.task_id);
			claimedTasks.push(merged);
		}

		if (claimedTasks.length === 0) {
			return result;
		}

		// Dispatch all claimed tasks concurrently without fail-fast.
		await Promise.allSettled(
			claimedTasks.map(async (task) => {
				try {
					const standingDirections = this.#loadStandingDirections
						? await this.#loadStandingDirections(task.project, task)
						: null;
					await this.#onDispatchTask(task, { standingDirections });
					result.completed.push(task.task_id);
				} catch (err) {
					if (err instanceof QuotaRoomError) {
						const roomWait: Record<string, unknown> = {
							provider: err.provider,
							reason: err.reason,
							retryAt: err.retryAt,
							blockedAt: new Date().toISOString(),
							...(err.details ? { details: err.details } : {}),
						};
						await this.#graph.setTaskStatus(task.task_id, "open", {
							roomWait,
							activeRunId: null,
						});
						result.roomBlocked.push(task.task_id);
						if (this.#onRoomBlocked) {
							await this.#onRoomBlocked(task, err);
						}
					} else {
						await this.#graph.setTaskStatus(task.task_id, "failed", {
							activeRunId: null,
						});
						result.failed.push(task.task_id);
					}
				} finally {
					this.#inFlight.delete(task.task_id);
				}
			}),
		);

		return result;
	}

	async retryRoomWaits(provider?: string): Promise<SweepResult> {
		await this.#graph.clearRoomWaits(provider, this.#project);
		return this.triggerSweep();
	}

	triggerSweep(): Promise<SweepResult> {
		if (!this.#activeSweep) {
			const run = this.sweepOnce().finally(() => {
				this.#activeSweep = null;
				if (this.#pendingSweep) {
					this.#pendingSweep = false;
					const resolve = this.#resolvePending;
					const reject = this.#rejectPending;
					this.#pendingPromise = null;
					this.#resolvePending = null;
					this.#rejectPending = null;
					this.triggerSweep().then(
						(res) => resolve?.(res),
						(err) => reject?.(err),
					);
				}
			});
			this.#activeSweep = run;
			return run;
		}

		this.#pendingSweep = true;
		if (!this.#pendingPromise) {
			this.#pendingPromise = new Promise<SweepResult>((resolve, reject) => {
				this.#resolvePending = resolve;
				this.#rejectPending = reject;
			});
		}
		return this.#pendingPromise;
	}

	start(): void {
		if (this.#running) return;
		this.#running = true;
		this.#timer = setInterval(() => {
			void this.triggerSweep().catch(() => {});
		}, this.#intervalMs);
		this.#timer.unref();
	}

	stop(): void {
		this.#running = false;
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = null;
		}
	}
}

export function createTaskSweeper(opts: TaskSweeperOptions): TaskSweeper {
	return new TaskSweeper(opts);
}
