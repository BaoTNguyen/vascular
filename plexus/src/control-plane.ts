import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { HeartdRpc } from "@vascular/contracts";
import type { HeartdClient } from "./heartd-client.ts";
import type { LedgerClient, LedgerEntryRow } from "./ledger.ts";
import {
	classifyPlanMilestones,
	editPlanDecision,
	isPlanFullyApproved,
	type MilestoneClassifier,
	type MilestoneNode,
	type MilestoneResult,
	type PlanCard,
	type PlanDecision,
} from "./planner.ts";
import { assertSchemaName, type PulseClient, type PulseRunRow, type PulseSeatRow } from "./pulse.ts";
import { loadFactoryRoutingConfig } from "./dispatcher.ts";
import { canSee, canSeeSql, chiefThreadFor, type ProjectView } from "./project-view.ts";
import { logScopeForRole, openSandboxLogForRun, recallForPrompt } from "./pulse-search.ts";
import {
	closeTaskSession,
	ensureTaskSession,
	focusTaskSession,
	type RexLauncher,
} from "./rex.ts";
import {
	inspectWorktreeChanges,
	materializeTaskWorktree,
	taskBranchName,
	type WorktreeReturnInspection,
} from "./worktree.ts";

export interface QueuedTurnRow {
	id: number;
	run_id: string;
	position: number;
	message: string;
	status: "pending" | "paused" | "dispatched" | "cancelled";
	pause_reason: string | null;
	created_at: string;
}

export interface GoalRow {
	goal_id: string;
	project: string;
	spec: string;
	status: "planning" | "awaiting_approval" | "approved" | "running" | "completed" | "failed" | "dismissed";
	plan_card: PlanCard;
	milestones: MilestoneNode[];
	approved_by: string | null;
	last_error?: string | null;
	created_at: string;
	updated_at: string;
}

export interface ChiefMessageRow {
	id: number;
	thread_id: string;
	role: "user" | "chief" | "system";
	content: string;
	actions: Record<string, unknown>[];
	created_at: string;
}

export interface MorningBriefing {
	generatedAt: string;
	counts: {
		active: number;
		completed: number;
		failed: number;
		stalled: number;
		awaitingApproval: number;
		proposedLedgerRules: number;
	};
	needsAttention: {
		kind: "approval" | "stalled_run" | "failed_run" | "ledger_proposal";
		id: string;
		project: string;
		summary: string;
	}[];
	seats: PulseSeatRow[];
	usageToday: {
		seat_id: string;
		runs_today: number;
		tokens_in_today: number;
		tokens_out_today: number;
		cost_usd_today: number;
	}[];
}

export interface ReflectionProposal {
	scope: string;
	title: string;
	rationale: string;
}

export type ReflectionSynthesizer = (input: {
	run: PulseRunRow;
	reportMd: string;
	verdicts: { check_name: string; status: string; blocking: boolean }[];
}) => Promise<ReflectionProposal[]>;

export interface ChiefAction {
	tool: "create_goal" | "steer_run" | "handoff_rex" | "briefing" | "none";
	params?: Record<string, unknown>;
}

export type ChiefExecutor = (input: {
	threadId: string;
	userMessage: string;
	briefing: MorningBriefing;
	decisionsMd: string;
	history: ChiefMessageRow[];
	/** Past factory events matching the message, looked up for the model so it needs no tools. */
	logMatches: string;
}) => Promise<{ reply: string; actions?: ChiefAction[] }>;

export interface GoalDispatchOutcome {
	ok: boolean;
	milestoneResults: MilestoneResult[];
	reason?: string;
}

export type GoalDispatcher = (goal: GoalRow) => Promise<GoalDispatchOutcome>;

export interface ControlPlaneOptions {
	pool: pg.Pool;
	pulse: PulseClient;
	ledger: LedgerClient;
	heartd?: HeartdClient;
	schema?: string;
	workdir?: string;
	classifier?: MilestoneClassifier;
	goalDispatcher?: GoalDispatcher;
	onGoalFailed?: (goal: GoalRow, reason: string) => void;
	rexLauncher?: RexLauncher;
	rexBin?: string;
	vascularBin?: string;
	reflectionSynthesizer?: ReflectionSynthesizer;
	chiefExecutor?: ChiefExecutor;
	localLlmUrl?: string;
	localLlmModel?: string;
	stallThresholdMs?: number;
}

/**
 * Local C++ OpenAI-compatible synthesizer (`llama-swap` on `127.0.0.1:8001/v1`)
 * with zero Python dependency; gracefully falls back to deterministic extraction
 * when unreachable or offline.
 */
export function createLocalLlmReflectionSynthesizer(opts: {
	endpoint: string;
	model?: string;
	timeoutMs?: number;
}): ReflectionSynthesizer {
	const model = opts.model ?? "qwen4-35b-a3b";
	const timeoutMs = opts.timeoutMs ?? 6_000;

	return async ({ run, reportMd, verdicts }) => {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), timeoutMs);
		try {
			const res = await fetch(`${opts.endpoint.replace(/\/$/, "")}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model,
					temperature: 0.2,
					response_format: { type: "json_object" },
					messages: [
						{
							role: "system",
							content:
								'Extract up to 3 concise engineering rules learned from this run. Reply ONLY JSON: {"proposals":[{"scope":"project","title":"...","rationale":"..."}]}',
						},
						{
							role: "user",
							content: JSON.stringify({
								project: run.project,
								status: run.status,
								verdicts,
								report: reportMd.slice(0, 3000),
							}),
						},
					],
				}),
				signal: ctrl.signal,
			});
			if (!res.ok) return deterministicReflect({ run, reportMd, verdicts });
			const body = (await res.json()) as {
				choices?: { message?: { content?: string } }[];
			};
			const raw = body.choices?.[0]?.message?.content ?? "";
			const parsed = JSON.parse(raw) as { proposals?: ReflectionProposal[] };
			if (!Array.isArray(parsed.proposals) || parsed.proposals.length === 0) {
				return deterministicReflect({ run, reportMd, verdicts });
			}
			return parsed.proposals.slice(0, 3);
		} catch {
			return deterministicReflect({ run, reportMd, verdicts });
		} finally {
			clearTimeout(timer);
		}
	};
}

function deterministicReflect(input: {
	run: PulseRunRow;
	reportMd: string;
	verdicts: { check_name: string; status: string; blocking: boolean }[];
}): ReflectionProposal[] {
	const out: ReflectionProposal[] = [];
	const failed = input.verdicts.filter((v) => v.status !== "pass");
	if (failed.length > 0) {
		const names = failed.map((f) => f.check_name).join(", ");
		out.push({
			scope: input.run.project,
			title: `Verify ${names} locally before ending builder turn`,
			rationale: `Run ${input.run.run_id} failed lymph checks (${names}); run these checks prior to handoff.`,
		});
	}
	if (input.reportMd.trim().length > 0) {
		const firstBullet = input.reportMd
			.split("\n")
			.map((l) => l.trim())
			.find((l) => l.startsWith("- ") || l.startsWith("* "));
		if (firstBullet) {
			out.push({
				scope: input.run.project,
				title: firstBullet.replace(/^[-*]\s+/, "").slice(0, 96),
				rationale: `Captured from run ${input.run.run_id} report.md for operator review.`,
			});
		}
	}
	if (out.length === 0) {
		out.push({
			scope: input.run.project,
			title: `Preserve verified workflow pattern from ${input.run.run_id}`,
			rationale: `Run ${input.run.run_id} finished with status=${input.run.status}.`,
		});
	}
	return out.slice(0, 3);
}

function defaultChiefExecutor(): ChiefExecutor {
	return async ({ userMessage, briefing }) => {
		const lower = userMessage.toLowerCase().trim();
		if (lower.startsWith("build ") || lower.startsWith("goal:") || lower.startsWith("plan ")) {
			const spec = userMessage.replace(/^(build|goal:|plan)\s+/i, "").trim();
			return {
				reply: `Created a plan card for "${spec}" with System-1 milestone tiering. Review D1 and click Approve when ready.`,
				actions: [{ tool: "create_goal", params: { spec } }],
			};
		}
		if (lower.includes("brief") || lower.includes("status")) {
			return {
				reply: `Factory status: ${briefing.counts.active} active, ${briefing.counts.awaitingApproval} awaiting approval, ${briefing.counts.stalled} stalled, ${briefing.counts.completed} completed.`,
				actions: [{ tool: "briefing" }],
			};
		}
		return {
			reply: `Noted ("${userMessage.slice(0, 120)}"). Currently ${briefing.counts.active} active runs and ${briefing.counts.awaitingApproval} pending plan approvals. Ask me to "plan <spec>" or "briefing".`,
			actions: [],
		};
	};
}

export class ControlPlane {
	readonly #pool: pg.Pool;
	readonly #pulse: PulseClient;
	readonly #ledger: LedgerClient;
	readonly #heartd: HeartdClient | undefined;
	readonly #schema: string;
	readonly #workdir: string;
	readonly #classifier: MilestoneClassifier | undefined;
	readonly #goalDispatcher: GoalDispatcher | undefined;
	readonly #onGoalFailed: ControlPlaneOptions["onGoalFailed"];
	readonly #activeGoalDispatches = new Map<string, Promise<GoalDispatchOutcome>>();
	readonly #rexLauncher: RexLauncher | undefined;
	readonly #rexBin: string | undefined;
	readonly #vascularBin: string | undefined;
	readonly #rexTakeovers = new Map<string, { worktreePath: string; branch: string; headSha: string }>();
	readonly #reflector: ReflectionSynthesizer;
	readonly #chief: ChiefExecutor;
	readonly #stallMs: number;

	constructor(opts: ControlPlaneOptions) {
		this.#pool = opts.pool;
		this.#pulse = opts.pulse;
		this.#ledger = opts.ledger;
		this.#heartd = opts.heartd;
		this.#schema = assertSchemaName(opts.schema ?? opts.pulse.schema);
		this.#workdir = opts.workdir ?? process.cwd();
		this.#classifier = opts.classifier;
		this.#goalDispatcher = opts.goalDispatcher;
		this.#rexLauncher = opts.rexLauncher;
		this.#rexBin = opts.rexBin;
		this.#vascularBin = opts.vascularBin;
		this.#stallMs = opts.stallThresholdMs ?? 300_000;
		this.#reflector =
			opts.reflectionSynthesizer ??
			(opts.localLlmUrl
				? createLocalLlmReflectionSynthesizer({
						endpoint: opts.localLlmUrl,
						model: opts.localLlmModel,
					})
				: async (inp) => deterministicReflect(inp));
		this.#chief = opts.chiefExecutor ?? defaultChiefExecutor();
	}

	async ensureSchema(): Promise<void> {
		const s = this.#schema;
		await this.#pulse.ensureSchema();
		await this.#ledger.ensureSchema();
		await this.#pool.query(`
			CREATE TABLE IF NOT EXISTS "${s}".run_queue (
				id BIGSERIAL PRIMARY KEY,
				run_id TEXT NOT NULL,
				position INTEGER NOT NULL,
				message TEXT NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('pending', 'paused', 'dispatched', 'cancelled')),
				pause_reason TEXT,
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			);
			CREATE INDEX IF NOT EXISTS run_queue_run_pos_idx ON "${s}".run_queue (run_id, position, id);

			CREATE TABLE IF NOT EXISTS "${s}".goals (
				goal_id TEXT PRIMARY KEY,
				project TEXT NOT NULL,
				spec TEXT NOT NULL,
				status TEXT NOT NULL,
				plan_card JSONB NOT NULL,
				milestones JSONB NOT NULL,
				approved_by TEXT,
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
				updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			);

			CREATE TABLE IF NOT EXISTS "${s}".chief_messages (
				id BIGSERIAL PRIMARY KEY,
				thread_id TEXT NOT NULL,
				role TEXT NOT NULL CHECK (role IN ('user', 'chief', 'system')),
				content TEXT NOT NULL,
				actions JSONB NOT NULL DEFAULT '[]'::jsonb,
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			);
			CREATE INDEX IF NOT EXISTS chief_messages_thread_idx ON "${s}".chief_messages (thread_id, id);
		`);
	}

	// ---- Goals & Plan Cards ----

	async createGoal(input: {
		project: string;
		spec: string;
		decisions?: PlanDecision[];
		milestones?: MilestoneNode[];
		preferredSeatId?: string;
		readOnly?: boolean;
		verifyCmd?: string;
		autoApprove?: boolean;
	}): Promise<GoalRow> {
		const goalId = `goal-${randomUUID().slice(0, 8)}`;
		const rawDecisions: PlanDecision[] =
			input.decisions && input.decisions.length > 0
				? input.decisions
				: [
						{
							id: "D1",
							title: "Execution scope",
							choice: input.spec.slice(0, 120),
							rationale: "Primary goal requested by operator",
							dependsOn: [],
							alternatives: [],
							status: "unread",
						},
					];
		const rawMilestones: MilestoneNode[] =
			input.milestones && input.milestones.length > 0
				? input.milestones
				: [{ id: "m1", title: input.spec.slice(0, 80), spec: input.spec, dependsOn: [] }];

		const { nodes: classified, classifications } = await classifyPlanMilestones(
			rawMilestones,
			this.#classifier,
		);
		const planCard: PlanCard = {
			planId: `plan-${goalId}`,
			decisions: rawDecisions,
			...(input.preferredSeatId ? { preferredSeatId: input.preferredSeatId } : {}),
			...(input.readOnly ? { readOnly: true } : {}),
			...(input.verifyCmd?.trim() ? { verifyCmd: input.verifyCmd.trim() } : {}),
		};

		const res = await this.#pool.query<GoalRow>(
			`INSERT INTO "${this.#schema}".goals (goal_id, project, spec, status, plan_card, milestones)
			 VALUES ($1, $2, $3, 'awaiting_approval', $4::jsonb, $5::jsonb)
			 RETURNING goal_id, project, spec, status, plan_card, milestones, approved_by, created_at::text, updated_at::text`,
			[goalId, input.project, input.spec, JSON.stringify(planCard), JSON.stringify(classified)],
		);
		await this.#pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "goal.created",
			project: input.project,
			run_id: goalId,
			payload: {
				goal_id: goalId,
				classifications,
				preferred_seat_id: input.preferredSeatId ?? null,
				read_only: Boolean(input.readOnly),
			},
		});
		const created = res.rows[0]!;
		if (input.autoApprove) {
			return this.approveGoal(created.goal_id, "operator");
		}
		return created;
	}

	async reconcileOrphanedChildRuns(goalId?: string, targetStatus: "superseded" | "dismissed" = "superseded"): Promise<number> {
		if (goalId) {
			const res = await this.#pool.query(
				`UPDATE "${this.#schema}".runs
				 SET status = CASE WHEN status IN ('failed', 'error', 'crashed', 'needs_review', 'awaiting_review', 'stalled', 'blocked') THEN $2 ELSE status END,
				     writer_owner = NULL,
				     writer_since = NULL
				 WHERE run_id LIKE $1`,
				[`%${goalId}%`, targetStatus],
			);
			return res.rowCount ?? 0;
		}
		const res = await this.#pool.query(
			`UPDATE "${this.#schema}".runs r
			 SET status = CASE
			       WHEN r.status IN ('failed', 'error', 'crashed', 'needs_review', 'awaiting_review', 'stalled', 'blocked')
			       THEN CASE WHEN g.status = 'dismissed' THEN 'dismissed' ELSE 'superseded' END
			       ELSE r.status
			     END,
			     writer_owner = NULL,
			     writer_since = NULL
			 FROM "${this.#schema}".goals g
			 WHERE g.status IN ('completed', 'dismissed')
			   AND r.run_id LIKE '%' || g.goal_id || '%'
			   AND (
			     r.status IN ('failed', 'error', 'crashed', 'needs_review', 'awaiting_review', 'stalled', 'blocked')
			     OR r.writer_owner IS NOT NULL
			   )`,
		);
		return res.rowCount ?? 0;
	}

	async dismissGoal(goalId: string, reason?: string): Promise<GoalRow> {
		const goal = await this.getGoal(goalId);
		if (!goal) throw new Error(`unknown goal: ${goalId}`);
		const res = await this.#pool.query<GoalRow>(
			`UPDATE "${this.#schema}".goals
			 SET status = 'dismissed', updated_at = NOW()
			 WHERE goal_id = $1
			 RETURNING goal_id, project, spec, status, plan_card, milestones, approved_by, created_at::text, updated_at::text`,
			[goalId],
		);
		await this.reconcileOrphanedChildRuns(goalId, "dismissed");
		await this.#pulse.emit({
			ts: new Date().toISOString(),
			source: "manager",
			kind: "goal.dismissed",
			project: goal.project,
			run_id: goalId,
			payload: { goal_id: goalId, reason: reason ?? null },
		});
		return res.rows[0]!;
	}

	async listGoals(limit = 30, view?: ProjectView): Promise<GoalRow[]> {
		const values: unknown[] = [limit];
		const where = view ? `WHERE ${canSeeSql(view, values)}` : "";
		const res = await this.#pool.query<GoalRow>(
			`SELECT g.goal_id, g.project, g.spec, g.status, g.plan_card, g.milestones, g.approved_by,
			        CASE WHEN g.status = 'failed' THEN fe.reason ELSE NULL END AS last_error,
			        g.created_at::text, g.updated_at::text
			 FROM "${this.#schema}".goals g
			 LEFT JOIN LATERAL (
			   SELECT envelope->'payload'->>'reason' AS reason
			   FROM "${this.#schema}".events
			   WHERE run_id = g.goal_id AND kind = 'goal.failed'
			   ORDER BY id DESC
			   LIMIT 1
			 ) fe ON TRUE
			 ${where} ORDER BY g.created_at DESC LIMIT $1`,
			values,
		);
		return res.rows;
	}

	async getGoal(goalId: string): Promise<GoalRow | null> {
		const res = await this.#pool.query<GoalRow>(
			`SELECT goal_id, project, spec, status, plan_card, milestones, approved_by, created_at::text, updated_at::text
			 FROM "${this.#schema}".goals WHERE goal_id = $1`,
			[goalId],
		);
		return res.rows[0] ?? null;
	}

	async editGoalDecision(goalId: string, decisionId: string, newChoice: string): Promise<GoalRow> {
		const goal = await this.getGoal(goalId);
		if (!goal) throw new Error(`unknown goal: ${goalId}`);
		const revised = editPlanDecision(goal.plan_card, decisionId, newChoice);
		const res = await this.#pool.query<GoalRow>(
			`UPDATE "${this.#schema}".goals
			 SET plan_card = $2::jsonb, status = 'awaiting_approval', updated_at = NOW()
			 WHERE goal_id = $1
			 RETURNING goal_id, project, spec, status, plan_card, milestones, approved_by, created_at::text, updated_at::text`,
			[goalId, JSON.stringify(revised)],
		);
		return res.rows[0]!;
	}

	async approveGoal(goalId: string, approvedBy: string): Promise<GoalRow> {
		const goal = await this.getGoal(goalId);
		if (!goal) throw new Error(`unknown goal: ${goalId}`);
		const acceptedCard: PlanCard = {
			planId: goal.plan_card.planId,
			decisions: goal.plan_card.decisions.map((d) => ({
				...d,
				status: d.status === "edited" ? "edited" : "accepted",
			})),
		};
		if (!isPlanFullyApproved(acceptedCard)) {
			throw new Error("plan card could not be approved");
		}
		const res = await this.#pool.query<GoalRow>(
			`UPDATE "${this.#schema}".goals
			 SET plan_card = $2::jsonb, status = 'approved', approved_by = $3, updated_at = NOW()
			 WHERE goal_id = $1
			 RETURNING goal_id, project, spec, status, plan_card, milestones, approved_by, created_at::text, updated_at::text`,
			[goalId, JSON.stringify(acceptedCard), approvedBy],
		);
		const approvedGoal = res.rows[0]!;
		await this.#pulse.emit({
			ts: new Date().toISOString(),
			source: "manager",
			kind: "goal.approved",
			project: goal.project,
			run_id: goalId,
			payload: { goal_id: goalId, approved_by: approvedBy },
		});
		if (this.#goalDispatcher) {
			void this.dispatchGoal(goalId);
		}
		return approvedGoal;
	}

	/**
	 * Executes an approved goal through the configured `goalDispatcher`, transitioning
	 * `approved -> running -> completed | failed` and streaming lifecycle events over Pulse/SSE.
	 * Idempotent while a dispatch for `goalId` is already in flight.
	 */
	async dispatchGoal(goalId: string, resuming = false): Promise<GoalDispatchOutcome> {
		const existing = this.#activeGoalDispatches.get(goalId);
		if (existing) return existing;

		if (!this.#goalDispatcher) {
			return { ok: false, milestoneResults: [], reason: "no goalDispatcher configured" };
		}

		const dispatcher = this.#goalDispatcher;
		const runPromise = (async (): Promise<GoalDispatchOutcome> => {
			const goal = await this.getGoal(goalId);
			if (!goal) throw new Error(`unknown goal: ${goalId}`);
			if (goal.status !== "approved" && goal.status !== "failed" && !(resuming && goal.status === "running")) {
				return {
					ok: goal.status === "completed",
					milestoneResults: [],
					reason: `goal ${goalId} is in status ${goal.status}`,
				};
			}

			await this.#pool.query(
				`UPDATE "${this.#schema}".goals SET status = 'running', updated_at = NOW() WHERE goal_id = $1`,
				[goalId],
			);
			await this.#pulse.emit({
				ts: new Date().toISOString(),
				source: "plexus",
				kind: "goal.running",
				project: goal.project,
				run_id: goalId,
				payload: { goal_id: goalId, milestones: goal.milestones.length },
			});

			let outcome: GoalDispatchOutcome;
			try {
				outcome = await dispatcher({ ...goal, status: "running" });
			} catch (err) {
				outcome = {
					ok: false,
					milestoneResults: [],
					reason: err instanceof Error ? err.message : String(err),
				};
			}

			const terminal = outcome.ok ? "completed" : "failed";
			const updated = await this.#pool.query(
				`UPDATE "${this.#schema}".goals SET status = $2, updated_at = NOW() WHERE goal_id = $1 AND status <> 'dismissed'`,
				[goalId, terminal],
			);
			if ((updated.rowCount ?? 0) === 0) {
				// Goal was dismissed while work was in flight; keep it closed and skip failure/completion hooks.
				return outcome;
			}
			if (terminal === "completed") {
				await this.reconcileOrphanedChildRuns(goalId, "superseded").catch(() => {});
			}
			await this.#pulse.emit({
				ts: new Date().toISOString(),
				source: "plexus",
				kind: outcome.ok ? "goal.completed" : "goal.failed",
				project: goal.project,
				run_id: goalId,
				payload: {
					goal_id: goalId,
					ok: outcome.ok,
					milestone_results: outcome.milestoneResults,
					reason: outcome.reason ?? null,
				},
			});
			if (!outcome.ok) this.#onGoalFailed?.(goal, outcome.reason ?? "no reason recorded");
			return outcome;
		})().finally(() => {
			this.#activeGoalDispatches.delete(goalId);
		});

		this.#activeGoalDispatches.set(goalId, runPromise);
		return runPromise;
	}

	/**
	 * Picks up goals a restart cut off, including ones waiting on a merge card. Finished milestones are not redone: each
	 * workflow returns its stored result.
	 */
	async resumeRunningGoals(): Promise<string[]> {
		await this.reconcileOrphanedChildRuns().catch(() => {});
		if (!this.#goalDispatcher) return [];
		const res = await this.#pool.query<{ goal_id: string }>(
			`SELECT goal_id FROM "${this.#schema}".goals WHERE status = 'running' ORDER BY created_at`,
		);
		for (const { goal_id } of res.rows) {
			void this.dispatchGoal(goal_id, true).catch((err: Error) => {
				console.error(JSON.stringify({ service: "plexus", event: "goal_resume_failed", goal_id, error: err.message }));
			});
		}
		return res.rows.map((r) => r.goal_id);
	}

	async waitForIdleGoals(): Promise<void> {
		if (this.#activeGoalDispatches.size === 0) return;
		await Promise.allSettled([...this.#activeGoalDispatches.values()]);
	}

	// ---- Durable Queue & Steer (Orca Native Chat Pattern) ----

	async enqueueTurn(runId: string, message: string): Promise<QueuedTurnRow> {
		const nextPosRes = await this.#pool.query<{ next_pos: number }>(
			`SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM "${this.#schema}".run_queue WHERE run_id = $1`,
			[runId],
		);
		const pos = Number(nextPosRes.rows[0]?.next_pos ?? 1);
		const res = await this.#pool.query<QueuedTurnRow>(
			`INSERT INTO "${this.#schema}".run_queue (run_id, position, message, status)
			 VALUES ($1, $2, $3, 'pending')
			 RETURNING id::int, run_id, position, message, status, pause_reason, created_at::text`,
			[runId, pos, message],
		);
		return res.rows[0]!;
	}

	async listQueue(runId: string): Promise<QueuedTurnRow[]> {
		const res = await this.#pool.query<QueuedTurnRow>(
			`SELECT id::int, run_id, position, message, status, pause_reason, created_at::text
			 FROM "${this.#schema}".run_queue
			 WHERE run_id = $1 AND status IN ('pending', 'paused')
			 ORDER BY position ASC, id ASC`,
			[runId],
		);
		return res.rows;
	}

	async pauseQueueOnFailure(runId: string, reason: string): Promise<number> {
		const res = await this.#pool.query(
			`UPDATE "${this.#schema}".run_queue
			 SET status = 'paused', pause_reason = $2
			 WHERE run_id = $1 AND status = 'pending'`,
			[runId, reason],
		);
		return res.rowCount ?? 0;
	}

	async resumeQueue(runId: string): Promise<number> {
		const res = await this.#pool.query(
			`UPDATE "${this.#schema}".run_queue
			 SET status = 'pending', pause_reason = NULL
			 WHERE run_id = $1 AND status = 'paused'`,
			[runId],
		);
		return res.rowCount ?? 0;
	}

	async drainNextQueuedTurn(runId: string): Promise<{ dispatched: boolean; item?: QueuedTurnRow; reply?: unknown }> {
		if (!this.#heartd) throw new Error("heartd client not configured");
		const next = await this.#pool.query<QueuedTurnRow>(
			`SELECT id::int, run_id, position, message, status, pause_reason, created_at::text
			 FROM "${this.#schema}".run_queue
			 WHERE run_id = $1 AND status = 'pending'
			 ORDER BY position ASC, id ASC LIMIT 1`,
			[runId],
		);
		const item = next.rows[0];
		if (!item) return { dispatched: false };

		const reply = await this.#resumeHeadless(runId, "dashboard", item.message);
		if (reply.op !== "ok") {
			return { dispatched: false, item, reply };
		}
		await this.#pool.query(
			`UPDATE "${this.#schema}".run_queue SET status = 'dispatched' WHERE id = $1`,
			[item.id],
		);
		return { dispatched: true, item: { ...item, status: "dispatched" }, reply };
	}

	async steerRun(runId: string, message: string, owner = "dashboard"): Promise<unknown> {
		return this.#resumeHeadless(runId, owner, message);
	}

	/** heartd starts the follow-up sandbox itself, so its log access is opened from here. */
	async #resumeHeadless(runId: string, owner: string, message?: string): Promise<HeartdRpc> {
		if (!this.#heartd) throw new Error("heartd client not configured");
		const reply = await this.#heartd.call({
			v: 1,
			op: "resume_run",
			run_id: runId,
			mode: "headless",
			owner,
			...(message ? { message } : {}),
		});
		if (reply.op === "ok" && typeof reply.child_run_id === "string") {
			const parent = await this.#pulse.getRun(runId);
			if (parent) {
				await openSandboxLogForRun(this.#pulse, loadFactoryRoutingConfig(this.#workdir), parent, reply.child_run_id).catch((err: Error) => {
					console.error(JSON.stringify({ service: "plexus", event: "pulse_log_unavailable", run_id: reply.child_run_id, error: err.message }));
				});
			}
		}
		return reply;
	}

	async stopRun(runId: string, reason = "operator requested"): Promise<unknown> {
		if (!this.#heartd) throw new Error("heartd client not configured");
		await this.pauseQueueOnFailure(runId, `stopped: ${reason}`);
		return this.#heartd.call({ v: 1, op: "cancel_run", run_id: runId, reason });
	}

	async forkRun(runId: string, message?: string): Promise<unknown> {
		return this.#resumeHeadless(runId, `fork-${randomUUID().slice(0, 6)}`, message);
	}

	/**
	 * Opens or focuses the canonical 1:1 Rex terminal (`vascular-<task-id>`) for ANY task
	 * (running, reviewing, or completed) inside its materialized host worktree.
	 * Never gated on failure or blocked by a writer-lock refusal.
	 */
	async openTaskTerminal(
		runId: string,
		opts: { cwd?: string; withContextPane?: boolean; command?: string[] } = {},
	): Promise<{
		run_id: string;
		session_id: string | null;
		writer_owner: string;
		rex_session_id: string;
		rex_block_id: string | null;
		rex_label: string;
		reused: boolean;
		focused: boolean;
		worktree_path: string;
		branch: string | null;
		head_sha: string | null;
		resume_command: string[];
	}> {
		// Resolve task branch & materialize (or reuse) its persistent host worktree.
		let targetCwd = opts.cwd ?? this.#workdir;
		let branch: string | null = null;
		let headSha: string | null = null;
		let contextSummary = "";
		let existingSessionId: string | null = null;

		try {
			const runRow = await this.#pulse.getRun(runId);
			existingSessionId = runRow?.session_id ?? null;
			const labels = (runRow?.manifest as { labels?: Record<string, unknown> } | undefined)?.labels;
			const workflowId =
				typeof labels?.workflow_id === "string" && labels.workflow_id.trim()
					? labels.workflow_id.trim()
					: runId.replace(/^bld-/, "");
			contextSummary = runRow ? `status=${runRow.status} project=${runRow.project}` : "";
			if (!opts.cwd) {
				const candidateBranch = taskBranchName(workflowId);
				const wt = materializeTaskWorktree(this.#workdir, candidateBranch);
				targetCwd = wt.worktreePath;
				branch = wt.branch;
				headSha = wt.headSha;
				this.#rexTakeovers.set(runId, { worktreePath: wt.worktreePath, branch: wt.branch, headSha: wt.headSha });
			}
		} catch {
			targetCwd = opts.cwd ?? this.#workdir;
		}

		const shell = process.env.SHELL?.trim();
		const shellCommand = opts.command && opts.command.length > 0 ? opts.command : shell ? [shell, "-l"] : ["sh"];

		const launched = await ensureTaskSession(
			{
				runId,
				cwd: targetCwd,
				...(branch ? { branch } : {}),
				...(headSha ? { headSha } : {}),
				command: shellCommand,
				contextSummary,
				withContextPane: opts.withContextPane ?? false,
				keepOpen: true,
				owner: "rex",
				rexBin: this.#rexBin,
				vascularBin: this.#vascularBin,
			},
			this.#rexLauncher,
		);
		const focused = launched.reused
			? await focusTaskSession(launched.label, { rexBin: this.#rexBin }, this.#rexLauncher)
			: true;

		await this.#pulse
			.emit({
				ts: new Date().toISOString(),
				source: "plexus",
				kind: "rex.terminal_opened",
				project: "vascular",
				run_id: runId,
				payload: {
					rex_session_id: launched.rexSessionId,
					rex_label: launched.label,
					reused: launched.reused,
					focused,
					worktree_path: targetCwd,
					branch,
					head_sha: headSha,
				},
			})
			.catch(() => {});

		return {
			run_id: runId,
			session_id: existingSessionId,
			writer_owner: "rex",
			rex_session_id: launched.rexSessionId,
			rex_block_id: launched.blockId,
			rex_label: launched.label,
			reused: launched.reused,
			focused,
			worktree_path: targetCwd,
			branch,
			head_sha: headSha,
			resume_command: shellCommand,
		};
	}

	/**
	 * Inspects the materialized worktree for a task's Rex terminal without closing it.
	 */
	async inspectTaskTerminal(runId: string): Promise<{
		run_id: string;
		inspection: WorktreeReturnInspection | null;
	}> {
		const takeover = this.#rexTakeovers.get(runId);
		if (!takeover) return { run_id: runId, inspection: null };
		try {
			return {
				run_id: runId,
				inspection: inspectWorktreeChanges(takeover.worktreePath, takeover.branch, takeover.headSha),
			};
		} catch {
			return { run_id: runId, inspection: null };
		}
	}

	/**
	 * Closes the canonical Rex session for a task and returns any detected worktree changes.
	 */
	async closeTaskTerminal(runId: string): Promise<{
		run_id: string;
		closed: boolean;
		inspection: WorktreeReturnInspection | null;
	}> {
		const closed = await closeTaskSession(runId, { rexBin: this.#rexBin }, this.#rexLauncher);
		const returned = await this.returnFromRex(runId);
		return { run_id: runId, closed, inspection: returned.inspection };
	}

	/**
	 * Backwards-compatible wrapper that opens/focuses the task's canonical 1:1 Rex terminal.
	 */
	async handoffToRex(runId: string, cwd?: string): Promise<{
		run_id: string;
		session_id: string | null;
		writer_owner: string;
		rex_session_id: string;
		rex_label: string;
		worktree_path: string;
		branch: string | null;
		head_sha: string | null;
		resume_command: string[];
	}> {
		let heartdSessionId: string | null = null;
		if (this.#heartd) {
			const reply = await this.#heartd
				.call({ v: 1, op: "resume_run", run_id: runId, mode: "pty", owner: "rex" })
				.catch(() => null);
			if (reply?.op === "ok") {
				heartdSessionId = reply.session_id ?? null;
			}
		}
		try {
			const opened = await this.openTaskTerminal(runId, { ...(cwd ? { cwd } : {}) });
			return {
				...opened,
				session_id: heartdSessionId ?? opened.session_id,
			};
		} catch (err) {
			if (this.#heartd) {
				await this.#heartd
					.call({ v: 1, op: "release_writer", run_id: runId, owner: "rex" })
					.catch(() => {});
			}
			throw err;
		}
	}

	/**
	 * Return path after human exits Rex takeover:
	 * releases the writer lease and inspects the materialized worktree for new commits or dirty edits
	 * so the UI/CLI can offer Re-verify or Resume agent from the updated commit.
	 */
	async returnFromRex(runId: string): Promise<{
		run_id: string;
		released: boolean;
		inspection: WorktreeReturnInspection | null;
	}> {
		let released = false;
		if (this.#heartd) {
			const rep = await this.#heartd
				.call({ v: 1, op: "release_writer", run_id: runId, owner: "rex" })
				.catch(() => null);
			released = rep?.op === "ok";
		}
		const takeover = this.#rexTakeovers.get(runId);
		let inspection: WorktreeReturnInspection | null = null;
		if (takeover) {
			try {
				inspection = inspectWorktreeChanges(takeover.worktreePath, takeover.branch, takeover.headSha);
			} catch {
				inspection = null;
			}
			this.#rexTakeovers.delete(runId);
		}
		await this.#pulse
			.emit({
				ts: new Date().toISOString(),
				source: "plexus",
				kind: "rex.returned",
				project: "vascular",
				run_id: runId,
				payload: {
					released,
					has_changes: inspection?.hasChanges ?? false,
					new_commits: inspection?.newCommits ?? 0,
					dirty_files: inspection?.dirtyFiles ?? [],
					head_sha: inspection?.headSha ?? null,
					branch: inspection?.branch ?? null,
				},
			})
			.catch(() => {});
		return { run_id: runId, released, inspection };
	}

	// ---- Morning Briefing & Session Reflection ----

	/** `view` limits it to what one chat may see; without it, the operator's own page lists every project. */
	async buildMorningBriefing(project = "vascular", view?: ProjectView): Promise<MorningBriefing> {
		const values: unknown[] = [];
		const where = view ? `WHERE ${canSeeSql(view, values)}` : "";
		const [runs, seats, usageToday, goals, proposedLedger] = await Promise.all([
			this.#pulse.listRuns(100, view),
			this.#pulse.listSeats(),
			this.#pulse.seatUsageToday(),
			this.listGoals(50, view),
			this.#ledger.listProposed(project),
		]);
		const liveRes = await this.#pool.query<{ run_id: string; project: string; status: string; updated_at: string }>(
			`SELECT run_id, project, status, updated_at::text FROM "${this.#schema}".runs ${where} ORDER BY updated_at DESC LIMIT 100`,
			values,
		);
		const now = Date.now();
		const stalled = liveRes.rows.filter(
			(r) => r.status === "running" && now - Date.parse(r.updated_at) > this.#stallMs,
		);
		const awaiting = goals.filter((g) => g.status === "awaiting_approval");
		const failed = runs.filter((r) => ["failed", "timeout", "crashed"].includes(r.status));
		const active = runs.filter((r) => r.status === "running" || r.status === "queued");
		const completed = runs.filter((r) => r.status === "completed");

		const needsAttention: MorningBriefing["needsAttention"] = [
			...awaiting.map((g) => ({
				kind: "approval" as const,
				id: g.goal_id,
				project: g.project,
				summary: `Plan awaiting approval: ${g.spec.slice(0, 90)}`,
			})),
			...stalled.map((r) => ({
				kind: "stalled_run" as const,
				id: r.run_id,
				project: r.project,
				summary: `Run ${r.run_id} appears stalled`,
			})),
			...failed.slice(0, 5).map((r) => ({
				kind: "failed_run" as const,
				id: r.run_id,
				project: r.project,
				summary: `Run ${r.run_id} ended with status=${r.status}`,
			})),
			...proposedLedger.slice(0, 5).map((e) => ({
				kind: "ledger_proposal" as const,
				id: String(e.id),
				project: e.project,
				summary: `Proposed rule L${e.id}: ${e.title}`,
			})),
		];

		return {
			generatedAt: new Date().toISOString(),
			counts: {
				active: active.length,
				completed: completed.length,
				failed: failed.length,
				stalled: stalled.length,
				awaitingApproval: awaiting.length,
				proposedLedgerRules: proposedLedger.length,
			},
			needsAttention,
			seats,
			usageToday,
		};
	}

	async reflectOnRun(runId: string): Promise<{ proposedIds: number[]; proposals: ReflectionProposal[] }> {
		const run = await this.#pulse.getRun(runId);
		if (!run) throw new Error(`unknown run_id: ${runId}`);
		const verdicts = await this.#pulse.listVerdicts(runId);
		let reportMd = "";
		const reportHash = run.artifact_hashes?.report_md;
		if (typeof reportHash === "string" && reportHash.startsWith("sha256:")) {
			try {
				reportMd = this.#pulse.readArtifactBytes(reportHash).toString("utf8");
			} catch {
				reportMd = "";
			}
		}
		const proposals = (await this.#reflector({ run, reportMd, verdicts })).slice(0, 3);
		const proposedIds: number[] = [];
		for (const p of proposals) {
			const id = await this.#ledger.propose({
				project: run.project,
				scope: p.scope || run.project,
				title: p.title,
				rationale: p.rationale,
				authorRunId: run.run_id,
			});
			proposedIds.push(id);
		}
		await this.#pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "session.reflected",
			project: run.project,
			run_id: run.run_id,
			payload: { proposed_ids: proposedIds },
		});
		return { proposedIds, proposals };
	}

	async listLedger(project: string): Promise<{ accepted: LedgerEntryRow[]; proposed: LedgerEntryRow[] }> {
		const [accepted, proposed] = await Promise.all([
			this.#ledger.listAccepted(project),
			this.#ledger.listProposed(project),
		]);
		return { accepted, proposed };
	}

	async acceptLedger(id: number): Promise<void> {
		await this.#ledger.accept(id);
	}

	async rejectLedger(id: number): Promise<void> {
		await this.#ledger.reject(id);
	}

	// ---- Single Main Agent ("Chief of Staff") ----

	async listChiefMessages(threadId = "default", limit = 50): Promise<ChiefMessageRow[]> {
		const res = await this.#pool.query<ChiefMessageRow>(
			`SELECT id::int, thread_id, role, content, actions, created_at::text
			 FROM "${this.#schema}".chief_messages
			 WHERE thread_id = $1
			 ORDER BY id ASC LIMIT $2`,
			[threadId, limit],
		);
		return res.rows;
	}

	chiefThread(threadId: string, project: string): string {
		return chiefThreadFor(threadId, project, loadFactoryRoutingConfig(this.#workdir).privateProjects ?? []);
	}

	async sendChiefMessage(input: {
		message: string;
		threadId?: string;
		project?: string;
	}): Promise<{ reply: ChiefMessageRow; actionResults: Record<string, unknown>[] }> {
		const project = input.project ?? "vascular";
		const routing = loadFactoryRoutingConfig(this.#workdir);
		const view: ProjectView = { project, privateProjects: routing.privateProjects ?? [] };
		const threadId = this.chiefThread(input.threadId ?? "default", project);

		await this.#pool.query(
			`INSERT INTO "${this.#schema}".chief_messages (thread_id, role, content, actions)
			 VALUES ($1, 'user', $2, '[]'::jsonb)`,
			[threadId, input.message],
		);

		const [briefing, decisionsMd, history, logMatches] = await Promise.all([
			this.buildMorningBriefing(project, view),
			this.#ledger.renderDecisionsMd(project),
			this.listChiefMessages(threadId, 20),
			recallForPrompt(logScopeForRole(this.#pulse, routing, "chief", project), input.message),
		]);

		const out = await this.#chief({
			threadId,
			userMessage: input.message,
			briefing,
			decisionsMd,
			history,
			logMatches,
		});

		const actionResults: Record<string, unknown>[] = [];
		for (const act of out.actions ?? []) {
			if (typeof act.params?.run_id === "string") {
				const run = await this.#pulse.getRun(act.params.run_id);
				if (run && !canSee(view, run.project)) continue;
			}
			if (act.tool === "create_goal" && typeof act.params?.spec === "string") {
				const goal = await this.createGoal({ project, spec: act.params.spec });
				actionResults.push({ tool: "create_goal", goal_id: goal.goal_id, milestones: goal.milestones });
			} else if (act.tool === "briefing") {
				actionResults.push({ tool: "briefing", counts: briefing.counts });
			} else if (
				act.tool === "steer_run" &&
				typeof act.params?.run_id === "string" &&
				typeof act.params?.message === "string"
			) {
				const rep = await this.steerRun(act.params.run_id, act.params.message, "chief");
				actionResults.push({ tool: "steer_run", reply: rep });
			} else if (act.tool === "handoff_rex" && typeof act.params?.run_id === "string") {
				const handoff = await this.handoffToRex(act.params.run_id);
				actionResults.push({ tool: "handoff_rex", handoff });
			}
		}

		const inserted = await this.#pool.query<ChiefMessageRow>(
			`INSERT INTO "${this.#schema}".chief_messages (thread_id, role, content, actions)
			 VALUES ($1, 'chief', $2, $3::jsonb)
			 RETURNING id::int, thread_id, role, content, actions, created_at::text`,
			[threadId, out.reply, JSON.stringify(actionResults)],
		);
		const replyRow = inserted.rows[0]!;

		await this.#pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "chief.reply",
			project,
			payload: { thread_id: threadId, message_id: replyRow.id, actions: actionResults.length },
		});

		return { reply: replyRow, actionResults };
	}
}
