import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { CardAction, DecoratedCard, CardService, PreferencesService } from "../cards.ts";
import type { ChiefMessageRow, ControlPlane } from "../control-plane.ts";
import type { FactoryRoutingConfig } from "../dispatcher.ts";
import { assertSchemaName, type PulseClient } from "../pulse.ts";
import { chiefThreadFor } from "../project-view.ts";
import { logScopeForRole } from "../pulse-search.ts";
import {
	buildContextPacket,
	emptyWatermark,
	recordSeatDigest,
	type ContextWatermark,
} from "./digest.ts";
import { startChiefMcpServer, type ChiefMcpServerHandle } from "./mcp-server.ts";
import {
	computeContractStamp,
	DEFAULT_SESSION_BOUNDS,
	NeutralGuard,
	type ContractStamp,
	type ModelSession,
	type SeatTarget,
	type SessionBackend,
	type SessionBounds,
	type SessionEvent,
	type SessionFactory,
	type SessionResume,
} from "./session.ts";
import { ChiefToolRegistry, type ToolContext } from "./tools.ts";

export const CHIEF_CONTRACT_VERSION = "chief-v1";
export const WAKE_COALESCE_MS = 3_000;
export const ROUTINE_RIDE_ALONG_MS = 120_000;
export const HEARTBEAT_INTERVAL_MINUTES = 55;
export const STANDSTILL_FIRST_LOOK_MS = 2 * 60 * 60 * 1000;
export const STANDSTILL_ROW_CAP = 12;

export const CHIEF_SYSTEM_PROMPT = `You are the Vascular Factory Chief of Staff — a persistent, provider-agnostic orchestrator.

Operating rules:
1. Host-owned truth: Never guess fleet state from memory. Use query_runs, query_goals, query_cards, query_ledger, read_repo_file, and search_repo_code whenever you need current facts or code context.
When the operator asks about an unregistered project, use find_local_repos, then connect_project. If several repositories match, ask the operator which one before connecting.
2. First-Mate delegation: You do not edit files or run mutating bash directly — delegate execution to workers via create_goal or steer_run. When the operator directly asks you to build, fix, or investigate something, start it immediately (create_goal defaults to auto_approve: true on user turns; merges and destructive changes still pause for operator approval). Always pass seat_id when the operator asks for a specific worker/model (e.g. agy-neon, gpt-6.3-astra, claude-opus-5-6), and read_only: true for read-only investigations. Use set_routing_override to route around a failing seat, and dismiss_goal to clean up stale failed goals.
3. Cards: Emit a card only when work cannot move without the operator's decision, or when they must know a fact they would act on. Never for progress, finished work or passing checks; say those in your turn summary. A decision card has 2-3 actions, exactly one default: true, your recommendation, and enough in it to be answered without looking anything up. Revise your open card by card_id instead of raising a second one. Plexus decides which merges need the operator and raises those cards itself. A [card_action] wake is the operator's answer or question on a card: act on an answer at once, and answer a question with reply_card.
4. Standing directions: Follow all active Standing Directions injected into your context. When the operator states a durable preference, save it via set_direction.
5. Heartbeat standstill checks: When woken by a heartbeat, every due stalled item must receive exactly one of: steer_run (moved), emit_card (asked), or let_wait (with alternative_weighed and reason).
6. Close protocol: End every turn with a concise, plain summary sentence of what you did or found.`;

export interface ChiefInboxRow {
	id: number;
	thread_id: string;
	project: string;
	kind:
		| "user_message"
		| "card_action"
		| "run_event"
		| "heartbeat"
		| "schedule"
		| "command_answered"
		| "repetition_warning";
	priority: number;
	dedupe_key: string | null;
	payload_json: Record<string, unknown>;
	status: "pending" | "in_flight" | "done" | "dead";
	attempts: number;
	cuts: number;
	available_at: string;
}

export interface ChiefSessionRow {
	thread_id: string;
	backend: SessionBackend;
	seat_id: string;
	model: string;
	resume_ptr: string;
	contract_sha: string;
	context_tokens: number;
	watermark_json: ContextWatermark;
	consecutive_runaways: number;
	paused_reason: string | null;
	last_request_at: string | null;
}

export interface ChiefRunnerOptions {
	pool: pg.Pool;
	schema: string;
	controlPlane: ControlPlane;
	cards: CardService;
	preferences: PreferencesService;
	pulse: PulseClient;
	routing: FactoryRoutingConfig;
	factories: Partial<Record<SessionBackend, SessionFactory>>;
	bounds?: Partial<SessionBounds>;
	coalesceMs?: number;
	enableMcpServer?: boolean;
	/** Hook to broadcast live streaming events over SSE (without persisting every text token to pulse). */
	onStreamEvent?: (event: string, payload: Record<string, unknown>) => void;
}

interface ActiveThreadState {
	running: boolean;
	session: ModelSession | null;
	backend: SessionBackend | null;
	seatId: string | null;
	lastTurnEndedAt: number;
	drainTimer: ReturnType<typeof setTimeout> | null;
}

function isLoopbackEndpoint(endpoint?: string): boolean {
	if (!endpoint) return true;
	try {
		const u = new URL(endpoint);
		return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]";
	} catch {
		return false;
	}
}

export function isLocalOnlyTarget(target: SeatTarget): boolean {
	return (
		target.backend === "pi-api" &&
		target.provider.toLowerCase() === "local" &&
		isLoopbackEndpoint(target.endpoint)
	);
}

function resolveBackendForVendor(vendor: string): SessionBackend | null {
	const v = vendor.toLowerCase();
	if (v === "agy" || v === "antigravity") return null; // Reserved strictly for unmodified heartd workers.
	if (v === "claude-code" || v === "claude") return "claude-cli";
	if (v === "codex" || v === "openai-codex") return "codex-cli";
	return "pi-api";
}

export class ChiefRunner {
	readonly #pool: pg.Pool;
	readonly #schema: string;
	readonly #controlPlane: ControlPlane;
	readonly #cards: CardService;
	readonly #preferences: PreferencesService;
	readonly #pulse: PulseClient;
	readonly #routing: FactoryRoutingConfig;
	readonly #factories: Partial<Record<SessionBackend, SessionFactory>>;
	readonly #bounds: SessionBounds;
	readonly #coalesceMs: number;
	readonly #enableMcpServer: boolean;
	readonly #onStreamEvent?: (event: string, payload: Record<string, unknown>) => void;

	readonly #privateProjects: string[];
	readonly #tools: ChiefToolRegistry;
	readonly #contract: ContractStamp;
	readonly #threads = new Map<string, ActiveThreadState>();
	#mcpServer: ChiefMcpServerHandle | null = null;
	#schedulerTimer: ReturnType<typeof setInterval> | null = null;
	#heartbeatTurnAnswers = new Map<
		string,
		{ outcome: "moved" | "asked" | "let_wait"; reason: string; alternativeWeighed?: string }
	>();
	#started = false;

	constructor(opts: ChiefRunnerOptions) {
		this.#pool = opts.pool;
		this.#schema = assertSchemaName(opts.schema);
		this.#controlPlane = opts.controlPlane;
		this.#cards = opts.cards;
		this.#preferences = opts.preferences;
		this.#pulse = opts.pulse;
		this.#routing = opts.routing;
		this.#factories = opts.factories;
		this.#bounds = { ...DEFAULT_SESSION_BOUNDS, ...(opts.bounds ?? {}) };
		this.#coalesceMs = opts.coalesceMs ?? WAKE_COALESCE_MS;
		this.#enableMcpServer = opts.enableMcpServer ?? true;
		this.#onStreamEvent = opts.onStreamEvent;
		this.#privateProjects = opts.routing.privateProjects ?? [];

		this.#tools = new ChiefToolRegistry({
			pool: this.#pool,
			schema: this.#schema,
			controlPlane: this.#controlPlane,
			cards: this.#cards,
			preferences: this.#preferences,
			pulse: this.#pulse,
			privateProjects: this.#privateProjects,
			logScope: (project) => logScopeForRole(this.#pulse, this.#routing, "chief", project),
			onHeartbeatAction: (info) => {
				this.#heartbeatTurnAnswers.set(info.subjectId, {
					outcome: info.outcome,
					reason: info.reason,
					alternativeWeighed: info.alternativeWeighed,
				});
			},
		});
		this.#contract = computeContractStamp(
			// Changing which projects are private starts fresh sessions: an old one may have talked about them.
			[CHIEF_CONTRACT_VERSION, ...[...this.#privateProjects].sort()].join("|private:"),
			CHIEF_SYSTEM_PROMPT,
			this.#tools.descriptors(),
		);
	}

	get contract(): ContractStamp {
		return this.#contract;
	}

	get tools(): ChiefToolRegistry {
		return this.#tools;
	}

	async ensureSchema(): Promise<void> {
		const s = this.#schema;
		await this.#pool.query(`
			CREATE TABLE IF NOT EXISTS "${s}".chief_sessions (
				thread_id TEXT NOT NULL,
				backend TEXT NOT NULL CHECK (backend IN ('claude-cli', 'pi-api', 'codex-cli')),
				seat_id TEXT NOT NULL,
				model TEXT NOT NULL,
				resume_ptr TEXT NOT NULL,
				contract_sha TEXT NOT NULL,
				context_tokens INTEGER NOT NULL DEFAULT 0,
				watermark_json JSONB NOT NULL DEFAULT '{}'::jsonb,
				consecutive_runaways INTEGER NOT NULL DEFAULT 0,
				paused_reason TEXT,
				last_request_at TIMESTAMPTZ,
				updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
				PRIMARY KEY (thread_id, backend)
			);

			CREATE TABLE IF NOT EXISTS "${s}".chief_pi_messages (
				id BIGSERIAL PRIMARY KEY,
				session_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool', 'summary')),
				content_json JSONB NOT NULL,
				token_estimate INTEGER NOT NULL DEFAULT 0,
				compacted BOOLEAN NOT NULL DEFAULT FALSE,
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			);
			CREATE INDEX IF NOT EXISTS chief_pi_messages_sess_idx
				ON "${s}".chief_pi_messages (session_id, compacted, seq);

			CREATE TABLE IF NOT EXISTS "${s}".chief_inbox (
				id BIGSERIAL PRIMARY KEY,
				thread_id TEXT NOT NULL DEFAULT 'default',
				project TEXT NOT NULL DEFAULT 'vascular',
				kind TEXT NOT NULL CHECK (kind IN (
					'user_message', 'card_action', 'run_event',
					'heartbeat', 'schedule', 'command_answered', 'repetition_warning'
				)),
				priority INTEGER NOT NULL DEFAULT 10,
				dedupe_key TEXT,
				payload_json JSONB NOT NULL,
				status TEXT NOT NULL DEFAULT 'pending'
					CHECK (status IN ('pending', 'in_flight', 'done', 'dead')),
				attempts INTEGER NOT NULL DEFAULT 0,
				cuts INTEGER NOT NULL DEFAULT 0,
				available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
				updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			);
			CREATE INDEX IF NOT EXISTS chief_inbox_drain_idx
				ON "${s}".chief_inbox (thread_id, status, priority, available_at, id);

			CREATE TABLE IF NOT EXISTS "${s}".chief_inbox_once (
				dedupe_key TEXT PRIMARY KEY,
				kind TEXT NOT NULL,
				answer_json JSONB,
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
				updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			);

			CREATE TABLE IF NOT EXISTS "${s}".chief_seat_digest (
				id BIGSERIAL PRIMARY KEY,
				thread_id TEXT NOT NULL,
				seat_identity TEXT NOT NULL,
				trigger TEXT NOT NULL CHECK (trigger IN ('user', 'operation')),
				asked TEXT,
				tools_json JSONB NOT NULL DEFAULT '[]'::jsonb,
				said TEXT,
				failed BOOLEAN NOT NULL DEFAULT FALSE,
				interrupted BOOLEAN NOT NULL DEFAULT FALSE,
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			);
			ALTER TABLE "${s}".chief_seat_digest ADD COLUMN IF NOT EXISTS project TEXT;
			CREATE INDEX IF NOT EXISTS chief_seat_digest_thread_idx
				ON "${s}".chief_seat_digest (thread_id, id DESC);

			CREATE TABLE IF NOT EXISTS "${s}".chief_schedules (
				schedule_id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL DEFAULT 'default',
				project TEXT NOT NULL DEFAULT 'vascular',
				name TEXT NOT NULL,
				prompt TEXT NOT NULL,
				cadence_json JSONB NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'paused')),
				created_by TEXT NOT NULL CHECK (created_by IN ('user', 'chief', 'builtin')),
				consent_ref TEXT,
				next_run_at TIMESTAMPTZ,
				last_run_at TIMESTAMPTZ,
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			);
		`);

		// Seed the built-in 55-minute heartbeat schedule (OFF by default, matching Infinitary).
		await this.#pool.query(
			`INSERT INTO "${s}".chief_schedules
			 (schedule_id, thread_id, project, name, prompt, cadence_json, status, created_by, next_run_at)
			 VALUES ('builtin-heartbeat', 'default', 'vascular', 'Standstill Heartbeat',
			         'Review due stalled runs/goals and resolve each with steer_run, emit_card, or let_wait.',
			         $1::jsonb, 'paused', 'builtin', NOW() + INTERVAL '55 minutes')
			 ON CONFLICT (schedule_id) DO NOTHING`,
			[JSON.stringify({ kind: "interval", minutes: HEARTBEAT_INTERVAL_MINUTES })],
		);
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		await this.ensureSchema();

		if (this.#enableMcpServer && !this.#mcpServer) {
			this.#mcpServer = await startChiefMcpServer(this.#tools);
		}

		// Anything still queued for a project that has since become private moves to its own thread.
		await this.#pool.query(
			`UPDATE "${this.#schema}".chief_inbox SET thread_id = 'private:' || project, updated_at = NOW()
			 WHERE project = ANY($1::text[]) AND status IN ('pending', 'in_flight')`,
			[this.#privateProjects],
		);

		// Crash recovery: put in-flight inbox rows back on the lane without burning attempts.
		const recovered = await this.#pool.query<{ thread_id: string }>(
			`UPDATE "${this.#schema}".chief_inbox
			 SET status = 'pending', cuts = cuts + 1, updated_at = NOW()
			 WHERE status = 'in_flight'
			 RETURNING thread_id`,
		);
		const threadsToWake = new Set(recovered.rows.map((r) => r.thread_id));
		for (const tid of threadsToWake) {
			this.#scheduleDrain(tid, 50);
		}

		// 1-minute scheduler & heartbeat ticker.
		this.#schedulerTimer = setInterval(() => {
			void this.tickSchedules().catch(() => {});
		}, 60_000);
		this.#schedulerTimer.unref?.();
	}

	async stop(): Promise<void> {
		this.#started = false;
		if (this.#schedulerTimer) {
			clearInterval(this.#schedulerTimer);
			this.#schedulerTimer = null;
		}
		for (const state of this.#threads.values()) {
			if (state.drainTimer) clearTimeout(state.drainTimer);
			state.session?.dispose();
			state.session = null;
		}
		this.#threads.clear();
		if (this.#mcpServer) {
			await this.#mcpServer.close();
			this.#mcpServer = null;
		}
	}

	#thread(threadId: string): ActiveThreadState {
		let st = this.#threads.get(threadId);
		if (!st) {
			st = {
				running: false,
				session: null,
				backend: null,
				seatId: null,
				lastTurnEndedAt: 0,
				drainTimer: null,
			};
			this.#threads.set(threadId, st);
		}
		return st;
	}

	#broadcast(event: string, payload: Record<string, unknown>): void {
		this.#onStreamEvent?.(event, payload);
	}

	threadFor(threadId: string, project: string): string {
		return chiefThreadFor(threadId, project, this.#privateProjects);
	}

	/**
	 * Non-blocking ingress for operator messages (returns immediately for 202 Accepted).
	 * If a turn is already streaming on this thread, steers it in-flight instead of queueing a parallel turn.
	 */
	async enqueueUserMessage(input: {
		message: string;
		threadId?: string;
		project?: string;
	}): Promise<{
		accepted: true;
		steered: boolean;
		message: ChiefMessageRow;
		inbox_id: number | null;
	}> {
		const project = input.project ?? "vascular";
		const threadId = this.threadFor(input.threadId ?? "default", project);

		const inserted = await this.#pool.query<ChiefMessageRow>(
			`INSERT INTO "${this.#schema}".chief_messages (thread_id, role, content, actions)
			 VALUES ($1, 'user', $2, '[]'::jsonb)
			 RETURNING id::int, thread_id, role, content, actions, created_at::text`,
			[threadId, input.message],
		);
		const userRow = inserted.rows[0]!;
		this.#broadcast("chief.message", { thread_id: threadId, message: userRow });

		const st = this.#thread(threadId);
		if (st.running && st.session?.isStreaming()) {
			const orderId = `steer-${userRow.id}`;
			void st.session.steer(`Operator follow-up: ${input.message}`, orderId).catch(() => {});
			this.#broadcast("chief.steered", { thread_id: threadId, message_id: userRow.id });
			return { accepted: true, steered: true, message: userRow, inbox_id: null };
		}

		const inboxRes = await this.#pool.query<{ id: number }>(
			`INSERT INTO "${this.#schema}".chief_inbox
			 (thread_id, project, kind, priority, payload_json)
			 VALUES ($1, $2, 'user_message', 0, $3::jsonb)
			 RETURNING id::int`,
			[threadId, project, JSON.stringify({ message: input.message, message_id: userRow.id })],
		);
		const inboxId = inboxRes.rows[0]!.id;
		this.#scheduleDrain(threadId, 0);
		return { accepted: true, steered: false, message: userRow, inbox_id: inboxId };
	}

	/** Enqueue an operational/background wake (coalesced 3s, deduped once-per-fact when dedupeKey is set). */
	async enqueueEvent(input: {
		threadId?: string;
		project?: string;
		kind: ChiefInboxRow["kind"];
		priority?: number;
		dedupeKey?: string;
		payload: Record<string, unknown>;
	}): Promise<{ enqueued: boolean; inbox_id: number | null }> {
		const project = input.project ?? "vascular";
		const threadId = this.threadFor(input.threadId ?? "default", project);
		const priority = input.priority ?? 10;

		if (input.dedupeKey) {
			const once = await this.#pool.query(
				`INSERT INTO "${this.#schema}".chief_inbox_once (dedupe_key, kind)
				 VALUES ($1, $2)
				 ON CONFLICT (dedupe_key) DO NOTHING`,
				[input.dedupeKey, input.kind],
			);
			if ((once.rowCount ?? 0) === 0) {
				return { enqueued: false, inbox_id: null };
			}
		}

		const res = await this.#pool.query<{ id: number }>(
			`INSERT INTO "${this.#schema}".chief_inbox
			 (thread_id, project, kind, priority, dedupe_key, payload_json)
			 VALUES ($1, $2, $3, $4, $5, $6::jsonb)
			 RETURNING id::int`,
			[threadId, project, input.kind, priority, input.dedupeKey ?? null, JSON.stringify(input.payload)],
		);
		const st = this.#thread(threadId);
		const isRoutine = priority >= 20;
		if (isRoutine && Date.now() - st.lastTurnEndedAt < ROUTINE_RIDE_ALONG_MS) {
			// Routine reports ride along on the next non-routine wake if a turn ended within 2 minutes.
			return { enqueued: true, inbox_id: res.rows[0]!.id };
		}
		this.#scheduleDrain(threadId, priority === 0 ? 0 : this.#coalesceMs);
		return { enqueued: true, inbox_id: res.rows[0]!.id };
	}

	/** Carries the user's choice or question on a card to whoever has to act on it. */
	async cardAnswered(card: DecoratedCard, said: { choice?: CardAction; note?: string; messageId?: number }): Promise<void> {
		const { choice } = said;
		if (choice?.effect?.kind === "retry_chief") return this.retryThread(choice.effect.threadId);
		// Plexus acts on its own cards, so the Chief hears only a no or a note.
		// A direction the user agreed to keep is saved by the click itself.
		const done = choice && !card.resolution_json?.declined && (card.author === "host" || choice.promoteAdr);
		if (done && !said.note) return;
		await this.enqueueEvent({
			project: card.project,
			kind: "card_action",
			priority: 0,
			dedupeKey: `card:${card.card_id}:${said.messageId ?? card.offer_id}`,
			payload: {
				card_id: card.card_id,
				title: card.title,
				raised_by: card.author,
				goal_id: card.goal_id,
				task_id: card.task_id,
				...(choice
					? { choice: choice.label, action_id: choice.id, declined: card.resolution_json?.declined ?? false, note: said.note, form_answers: card.resolution_json?.formAnswers }
					: { question: said.note }),
			},
		});
	}

	/** Clears a runaway pause on a thread (operator pressed Retry) and resumes draining. */
	async retryThread(threadId = "default"): Promise<void> {
		await this.#pool.query(
			`UPDATE "${this.#schema}".chief_sessions
			 SET consecutive_runaways = 0, paused_reason = NULL, updated_at = NOW()
			 WHERE thread_id = $1`,
			[threadId],
		);
		this.#broadcast("chief.resumed", { thread_id: threadId });
		this.#scheduleDrain(threadId, 0);
	}

	/** Interrupts an actively streaming turn on the thread. */
	async interruptThread(threadId = "default", reason = "Interrupted by operator"): Promise<boolean> {
		const st = this.#thread(threadId);
		if (!st.running || !st.session) return false;
		await st.session.abort(reason);
		return true;
	}

	async listSchedules(): Promise<
		Array<{
			schedule_id: string;
			thread_id: string;
			project: string;
			name: string;
			prompt: string;
			cadence_json: Record<string, unknown>;
			status: "draft" | "active" | "paused";
			created_by: string;
			next_run_at: string | null;
			last_run_at: string | null;
		}>
	> {
		const res = await this.#pool.query<{
			schedule_id: string;
			thread_id: string;
			project: string;
			name: string;
			prompt: string;
			cadence_json: Record<string, unknown>;
			status: "draft" | "active" | "paused";
			created_by: string;
			next_run_at: string | null;
			last_run_at: string | null;
		}>(
			`SELECT schedule_id, thread_id, project, name, prompt, cadence_json, status, created_by,
			        next_run_at::text, last_run_at::text
			 FROM "${this.#schema}".chief_schedules
			 ORDER BY (schedule_id = 'builtin-heartbeat') DESC, created_at ASC`,
		);
		return res.rows;
	}

	async setScheduleStatus(
		scheduleId: string,
		status: "active" | "paused",
	): Promise<{ schedule_id: string; status: "active" | "paused"; next_run_at: string | null } | null> {
		const res = await this.#pool.query<{
			schedule_id: string;
			status: "active" | "paused";
			next_run_at: string | null;
		}>(
			`UPDATE "${this.#schema}".chief_schedules
			 SET status = $2,
			     next_run_at = CASE
			       WHEN $2 = 'active' AND (next_run_at IS NULL OR next_run_at < NOW())
			       THEN NOW() + INTERVAL '55 minutes'
			       ELSE next_run_at
			     END
			 WHERE schedule_id = $1
			 RETURNING schedule_id, status, next_run_at::text`,
			[scheduleId, status],
		);
		const row = res.rows[0] ?? null;
		if (row) {
			this.#broadcast("chief.schedule_updated", {
				schedule_id: row.schedule_id,
				status: row.status,
				next_run_at: row.next_run_at,
			});
		}
		return row;
	}

	async getThreadStatus(threadId = "default", project?: string): Promise<{
		thread_id: string;
		running: boolean;
		active_seat: SeatTarget | null;
		sessions: ChiefSessionRow[];
		pending_inbox: number;
		paused_reason: string | null;
	}> {
		const effectiveProject =
			project ?? (threadId.startsWith("private:") ? threadId.slice("private:".length) : undefined);
		const [sessRes, inboxRes, target] = await Promise.all([
			this.#pool.query<ChiefSessionRow>(
				`SELECT thread_id, backend, seat_id, model, resume_ptr, contract_sha,
				        context_tokens, watermark_json, consecutive_runaways, paused_reason, last_request_at::text
				 FROM "${this.#schema}".chief_sessions
				 WHERE thread_id = $1`,
				[threadId],
			),
			this.#pool.query<{ count: string }>(
				`SELECT COUNT(*)::text AS count FROM "${this.#schema}".chief_inbox
				 WHERE thread_id = $1 AND status IN ('pending', 'in_flight')`,
				[threadId],
			),
			this.resolveActiveSeat(effectiveProject).catch(() => null),
		]);
		const paused = sessRes.rows.find((r) => r.paused_reason)?.paused_reason ?? null;
		return {
			thread_id: threadId,
			running: this.#thread(threadId).running,
			active_seat: target,
			sessions: sessRes.rows,
			pending_inbox: Number(inboxRes.rows[0]?.count ?? 0),
			paused_reason: paused,
		};
	}

	/**
	 * Resolves the active Chief seat from PreferencesService override -> factory.toml fallbackChain (never agy).
	 * For private projects, strictly enforces local-only loopback `pi-api` seats so private data never leaves the machine.
	 */
	async resolveActiveSeat(project?: string): Promise<SeatTarget> {
		const privateOnly = Boolean(project && this.#privateProjects.includes(project));
		const allowTarget = (t: SeatTarget | null): t is SeatTarget =>
			Boolean(t && this.#factories[t.backend] && (!privateOnly || isLocalOnlyTarget(t)));
		const candidates: SeatTarget[] = [];

		try {
			const overrides = await this.#preferences.listActiveOverrides({ roleOrTier: "chief" });
			const active = overrides[0];
			if (active?.seat_id) {
				const target = this.#seatTargetFromId(active.seat_id);
				if (allowTarget(target)) {
					candidates.push(target);
				}
			}
		} catch {
			// Fall through to factory.toml fallback chain.
		}

		const chain = this.#routing.roles.chief?.fallbackChain ?? ["claude-high", "codex-high", "local"];
		for (const seatId of chain) {
			const target = this.#seatTargetFromId(seatId);
			if (!allowTarget(target)) continue;
			if (candidates.some((c) => c.seatId === target.seatId && c.backend === target.backend)) continue;
			candidates.push(target);
		}

		// For private projects, also check any local seat in factory.toml even if omitted from roles.chief.fallbackChain.
		if (privateOnly && candidates.length === 0) {
			for (const [seatId, seat] of Object.entries(this.#routing.seats)) {
				if (seat.vendor !== "local") continue;
				const target = this.#seatTargetFromId(seatId);
				if (allowTarget(target)) {
					candidates.push(target);
					break;
				}
			}
		}

		if (candidates.length === 0) {
			if (privateOnly) {
				throw new Error(
					`Private project "${project}" is local-only and cannot use cloud Chief seats. Configure a loopback local seat (pi-api) in factory.toml.`,
				);
			}
			throw new Error(
				"No eligible Chief of Staff backend available. Configure claude-high, codex-high, or local in factory.toml (Antigravity seats are worker-only).",
			);
		}
		return candidates[0]!;
	}

	#seatTargetFromId(seatOrModel: string): SeatTarget | null {
		const direct = this.#routing.seats[seatOrModel];
		if (direct) {
			const backend = resolveBackendForVendor(direct.vendor);
			if (!backend) return null;
			return {
				seatId: seatOrModel,
				backend,
				provider: direct.vendor,
				model: direct.model ?? seatOrModel,
				endpoint: direct.endpoint,
			};
		}
		for (const [id, seat] of Object.entries(this.#routing.seats)) {
			if (seat.model === seatOrModel) {
				const backend = resolveBackendForVendor(seat.vendor);
				if (!backend) return null;
				return {
					seatId: id,
					backend,
					provider: seat.vendor,
					model: seat.model,
					endpoint: seat.endpoint,
				};
			}
		}
		const lower = seatOrModel.toLowerCase();
		if (lower.startsWith("agy") || lower.includes("gemini-4")) return null;
		if (lower.startsWith("claude")) {
			return { seatId: seatOrModel, backend: "claude-cli", provider: "claude-code", model: seatOrModel };
		}
		if (lower.startsWith("gpt-")) {
			return { seatId: seatOrModel, backend: "codex-cli", provider: "codex", model: seatOrModel };
		}
		return {
			seatId: seatOrModel,
			backend: "pi-api",
			provider: "local",
			model: seatOrModel,
			endpoint: this.#routing.seats.local?.endpoint ?? process.env.VASCULAR_LOCAL_LLM_URL,
		};
	}

	#scheduleDrain(threadId: string, delayMs: number): void {
		const st = this.#thread(threadId);
		if (st.running) return;
		if (st.drainTimer) {
			if (delayMs === 0) {
				clearTimeout(st.drainTimer);
				st.drainTimer = null;
			} else {
				return;
			}
		}
		st.drainTimer = setTimeout(() => {
			st.drainTimer = null;
			void this.drainThread(threadId);
		}, delayMs);
		st.drainTimer.unref?.();
	}

	/** Drains pending inbox items for a thread in a single-flight turn. */
	async drainThread(threadId = "default"): Promise<boolean> {
		const st = this.#thread(threadId);
		if (st.running) return false;

		// Claim pending inbox rows first so we know which project this thread serves before seat resolution.
		const pendingRes = await this.#pool.query<ChiefInboxRow>(
			`SELECT id::int, thread_id, project, kind, priority, dedupe_key, payload_json, status, attempts, cuts, available_at::text
			 FROM "${this.#schema}".chief_inbox
			 WHERE thread_id = $1 AND status = 'pending' AND available_at <= NOW()
			 ORDER BY priority ASC, id ASC
			 LIMIT 20`,
			[threadId],
		);
		if (pendingRes.rows.length === 0) return false;

		const project = pendingRes.rows[0]!.project ?? "vascular";
		const target = await this.resolveActiveSeat(project);
		const sessionRow = await this.#loadSessionRow(threadId, target.backend);

		const hasUserWake = pendingRes.rows.some((r) => r.kind === "user_message" || r.kind === "card_action");
		// If paused after 2 consecutive runaways, block background wakes until operator clicks Retry.
		if (sessionRow?.paused_reason && !hasUserWake) {
			return false;
		}
		if (sessionRow?.paused_reason && hasUserWake) {
			await this.#pool.query(
				`UPDATE "${this.#schema}".chief_sessions
				 SET consecutive_runaways = 0, paused_reason = NULL, updated_at = NOW()
				 WHERE thread_id = $1 AND backend = $2`,
				[threadId, target.backend],
			);
		}

		const ids = pendingRes.rows.map((r) => r.id);
		await this.#pool.query(
			`UPDATE "${this.#schema}".chief_inbox
			 SET status = 'in_flight', attempts = attempts + 1, updated_at = NOW()
			 WHERE id = ANY($1::bigint[])`,
			[ids],
		);

		// Answers are keyed by run, so another thread's turn in progress keeps its own.
		if (![...this.#threads.values()].some((other) => other.running)) this.#heartbeatTurnAnswers.clear();
		st.running = true;

		const trigger: "user" | "operation" = hasUserWake ? "user" : "operation";
		const lastUserRow = [...pendingRes.rows].reverse().find((r) => r.kind === "user_message");
		const userMessageId =
			typeof lastUserRow?.payload_json?.message_id === "number"
				? lastUserRow.payload_json.message_id
				: undefined;

		let replyText = "";
		let turnError: string | undefined;
		let guardTripped: "request" | "turn" | "max_turns" | null = null;
		const calledTools: string[] = [];
		const orderId = `order-${randomUUID().slice(0, 8)}`;

		try {
			const contractMatches = sessionRow?.contract_sha === this.#contract.combinedSha;
			const resume: SessionResume | undefined =
				sessionRow && contractMatches ? this.#resumeFromRow(sessionRow) : undefined;
			const previousWatermark: ContextWatermark | null =
				sessionRow && contractMatches ? (sessionRow.watermark_json ?? emptyWatermark()) : null;

			const factory = this.#factories[target.backend];
			if (!factory) throw new Error(`No session factory registered for backend ${target.backend}`);

			// Dispose previous session object if switching backends or seat model.
			if (st.session && (st.backend !== target.backend || st.seatId !== target.seatId || !contractMatches)) {
				st.session.dispose();
				st.session = null;
			}

			const answeredCard = [...pendingRes.rows].reverse().find((r) => r.kind === "card_action" && r.payload_json.choice);
			const toolCtx: ToolContext = {
				threadId,
				project,
				trigger,
				userMessageId,
				...(typeof answeredCard?.payload_json.card_id === "string" ? { cardId: answeredCard.payload_json.card_id } : {}),
			};

			if (!st.session) {
				st.session = await factory.open({
					threadId,
					target,
					systemPrompt: CHIEF_SYSTEM_PROMPT,
					contract: this.#contract,
					resume,
					tools: this.#tools.descriptors(),
					mcpEndpoint: this.#mcpServer?.url,
					mcpToken: this.#mcpServer?.tokenFor(threadId),
					bounds: this.#bounds,
					thinkingLevel: trigger === "user" ? "medium" : "low",
					executeTool: async (name, args) => {
						const res = await this.#tools.execute(name, args, toolCtx);
						return {
							ok: res.ok,
							text: res.ok
								? JSON.stringify(res.data ?? { ok: true })
								: `REFUSED: ${res.refusal ?? "action not allowed"}`,
						};
					},
				});
				st.backend = target.backend;
				st.seatId = target.seatId;
			} else {
				st.session.setThinkingLevel(trigger === "user" ? "medium" : "low");
			}

			const session = st.session;
			const seatIdStr = `${target.backend}:${session.resume() ? this.#resumePtr(session.resume()!) : "pending"}`;

			const contextPacket = await buildContextPacket({
				pool: this.#pool,
				schema: this.#schema,
				controlPlane: this.#controlPlane,
				cards: this.#cards,
				preferences: this.#preferences,
				threadId,
				project,
				privateProjects: this.#privateProjects,
				seatIdentity: seatIdStr,
				previousWatermark,
			});

			const promptBody = this.#composePrompt(contextPacket.text, pendingRes.rows);

			this.#broadcast("chief.turn_started", {
				thread_id: threadId,
				project,
				trigger,
				seat_id: target.seatId,
				model: target.model,
				backend: target.backend,
				context_mode: contextPacket.mode,
				order_id: orderId,
			});

			let watermarkCommitted = false;
			let tokensUsed = sessionRow?.context_tokens ?? 0;

			// Bind MCP server context + mirror MCP tool calls as SSE events & NeutralGuard signals.
			this.#mcpServer?.setActiveContext(toolCtx, {
				onToolCall: (callId, name, args) => {
					calledTools.push(name);
					this.#broadcast("chief.tool_call", { thread_id: threadId, call_id: callId, name, args });
				},
				onToolResult: (info) => {
					this.#broadcast("chief.tool_result", {
						thread_id: threadId,
						call_id: info.callId,
						name: info.name,
						ok: info.ok,
						summary: info.summary,
					});
				},
			});

			const guard = new NeutralGuard(session, this.#bounds, {
				onTimeout: (bound, reason) => {
					guardTripped = bound;
					turnError = reason;
					this.#broadcast("chief.guard_tripped", { thread_id: threadId, bound, reason });
				},
				onRepetition: (info) => {
					void this.enqueueEvent({
						threadId,
						project,
						kind: "repetition_warning",
						priority: 10,
						payload: info,
					});
				},
			});
			guard.start();

			const unsub = session.subscribe((ev: SessionEvent) => {
				switch (ev.type) {
					case "input_read":
						if (!watermarkCommitted) {
							watermarkCommitted = true;
							void this.#upsertSessionRow({
								threadId,
								target,
								resumePtr: session.resume() ? this.#resumePtr(session.resume()!) : randomUUID(),
								watermark: contextPacket.nextWatermark,
								contextTokens: tokensUsed,
							});
						}
						break;
					case "text_delta":
						this.#broadcast("chief.text_delta", { thread_id: threadId, text: ev.text });
						break;
					case "tool_call":
						calledTools.push(ev.name);
						this.#broadcast("chief.tool_call", {
							thread_id: threadId,
							call_id: ev.callId,
							name: ev.name,
							args: ev.args,
						});
						break;
					case "tool_result":
						this.#broadcast("chief.tool_result", {
							thread_id: threadId,
							call_id: ev.callId,
							name: ev.name,
							ok: ev.ok,
							summary: ev.summary,
						});
						break;
					case "context_compacted":
						tokensUsed = ev.newTokens;
						// Reset watermark on compaction so next turn sends a fresh full snapshot.
						void this.#resetWatermark(threadId, target.backend, ev.newTokens);
						this.#broadcast("chief.compacted", { thread_id: threadId, new_tokens: ev.newTokens });
						break;
					case "turn_closed":
						if (ev.text) replyText = ev.text;
						if (ev.tokensUsed) tokensUsed = ev.tokensUsed;
						if (ev.error) turnError = ev.error;
						break;
					default:
						break;
				}
			});

			try {
				await session.prompt(promptBody, orderId);
			} finally {
				unsub();
				guard.stop();
			}

			const finalResume = session.resume();
			const finalPtr = finalResume ? this.#resumePtr(finalResume) : (sessionRow?.resume_ptr ?? randomUUID());
			const finalSeatIdentity = `${target.backend}:${finalPtr}`;

			if (turnError) {
				const runaways = (sessionRow?.consecutive_runaways ?? 0) + (guardTripped ? 1 : 0);
				const pausedReason =
					runaways >= 2
						? `Paused after ${runaways} consecutive runaway turns (${turnError}). Click Retry to resume.`
						: null;
				await this.#upsertSessionRow({
					threadId,
					target,
					resumePtr: finalPtr,
					watermark: watermarkCommitted ? contextPacket.nextWatermark : (previousWatermark ?? emptyWatermark()),
					contextTokens: tokensUsed,
					consecutiveRunaways: runaways,
					pausedReason,
				});
				if (pausedReason) {
					this.#broadcast("chief.paused", { thread_id: threadId, reason: pausedReason });
					await this.#cards.emitCard({
						project,
						author: "host",
						title: "Chief of Staff paused after repeated runaways",
						bodyHtml: `<p>${pausedReason}</p>`,
						awaiting: "answer",
						actions: [
							{ id: "retry", label: "Retry Chief", default: true, effect: { kind: "retry_chief", threadId } },
							{ id: "keep-paused", label: "Keep paused", declines: true },
						],
					});
				}
			} else {
				await this.#upsertSessionRow({
					threadId,
					target,
					resumePtr: finalPtr,
					watermark: contextPacket.nextWatermark,
					contextTokens: tokensUsed,
					consecutiveRunaways: 0,
					pausedReason: null,
				});
			}

			// Record heartbeat standstill answers for any heartbeat row in this batch.
			const heartbeatRows = pendingRes.rows.filter((r) => r.kind === "heartbeat");
			if (heartbeatRows.length > 0) {
				await this.#recordHeartbeatClosures(heartbeatRows);
			}

			// Record provider-neutral SeatDigest entry.
			const askedSummary = pendingRes.rows
				.map((r) =>
					r.kind === "user_message"
						? String(r.payload_json.message ?? "")
						: `[${r.kind}] ${JSON.stringify(r.payload_json).slice(0, 120)}`,
				)
				.join(" / ");
			await recordSeatDigest(this.#pool, this.#schema, {
				threadId,
				project,
				seatIdentity: finalSeatIdentity,
				trigger,
				asked: askedSummary,
				tools: calledTools,
				said: replyText || turnError,
				failed: Boolean(turnError),
				interrupted: Boolean(guardTripped),
			});

			// Persist the Chief's reply row into chief_messages.
			const finalContent =
				replyText ||
				(turnError
					? `Chief turn stopped (${turnError}).`
					: `Completed ${calledTools.length} action(s): ${calledTools.join(", ") || "no-op"}.`);
			const replyRes = await this.#pool.query<ChiefMessageRow>(
				`INSERT INTO "${this.#schema}".chief_messages (thread_id, role, content, actions)
				 VALUES ($1, 'chief', $2, $3::jsonb)
				 RETURNING id::int, thread_id, role, content, actions, created_at::text`,
				[threadId, finalContent, JSON.stringify(calledTools.map((t) => ({ tool: t })))],
			);
			const replyRow = replyRes.rows[0]!;

			await this.#pool.query(
				`UPDATE "${this.#schema}".chief_inbox SET status = 'done', updated_at = NOW() WHERE id = ANY($1::bigint[])`,
				[ids],
			);

			await this.#pulse.emit({
				ts: new Date().toISOString(),
				source: "plexus",
				kind: "chief.reply",
				project,
				payload: {
					thread_id: threadId,
					message_id: replyRow.id,
					seat_id: target.seatId,
					model: target.model,
					backend: target.backend,
					tools: calledTools,
					error: turnError ?? null,
				},
			});

			this.#broadcast("chief.turn_closed", {
				thread_id: threadId,
				message: replyRow,
				tools: calledTools,
				error: turnError ?? null,
			});
			return true;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			await this.#pool.query(
				`UPDATE "${this.#schema}".chief_inbox
				 SET status = CASE WHEN attempts >= 3 THEN 'dead' ELSE 'pending' END,
				     available_at = NOW() + INTERVAL '15 seconds',
				     updated_at = NOW()
				 WHERE id = ANY($1::bigint[])`,
				[ids],
			);
			this.#broadcast("chief.turn_closed", { thread_id: threadId, error: msg });
			return false;
		} finally {
			st.running = false;
			st.lastTurnEndedAt = Date.now();
			// If more pending rows arrived while we were running, drain them next.
			const more = await this.#pool
				.query<{ count: string }>(
					`SELECT COUNT(*)::text AS count FROM "${this.#schema}".chief_inbox
					 WHERE thread_id = $1 AND status = 'pending' AND available_at <= NOW()`,
					[threadId],
				)
				.catch(() => ({ rows: [{ count: "0" }] }));
			if (Number(more.rows[0]?.count ?? 0) > 0) {
				this.#scheduleDrain(threadId, 100);
			}
		}
	}

	/** 1-minute scheduler tick: fires due active schedules and standstill heartbeat checks. */
	async tickSchedules(): Promise<number> {
		const res = await this.#pool.query<{
			schedule_id: string;
			thread_id: string;
			project: string;
			name: string;
			prompt: string;
			cadence_json: { kind: "interval" | "once"; minutes?: number; at?: string };
		}>(
			`SELECT schedule_id, thread_id, project, name, prompt, cadence_json
			 FROM "${this.#schema}".chief_schedules
			 WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= NOW()`,
		);
		let fired = 0;
		for (const row of res.rows) {
			if (row.schedule_id === "builtin-heartbeat") {
				const due = await this.findDueStandstillRows(row.project);
				if (due.length > 0) {
					await this.enqueueEvent({
						threadId: row.thread_id,
						project: row.project,
						kind: "heartbeat",
						priority: 10,
						payload: {
							schedule_id: row.schedule_id,
							due_rows: due,
							instruction:
								"Every due row must end in steer_run (moved), emit_card (asked), or let_wait (with alternative_weighed and reason). Unanswered rows return on the next beat.",
						},
					});
					fired += 1;
				}
			} else {
				await this.enqueueEvent({
					threadId: row.thread_id,
					project: row.project,
					kind: "schedule",
					priority: 10,
					payload: { schedule_id: row.schedule_id, name: row.name, prompt: row.prompt },
				});
				fired += 1;
			}

			if (row.cadence_json.kind === "interval") {
				const mins = Math.max(15, Number(row.cadence_json.minutes ?? 55));
				await this.#pool.query(
					`UPDATE "${this.#schema}".chief_schedules
					 SET last_run_at = NOW(), next_run_at = NOW() + ($2 || ' minutes')::interval
					 WHERE schedule_id = $1`,
					[row.schedule_id, String(mins)],
				);
			} else {
				await this.#pool.query(
					`UPDATE "${this.#schema}".chief_schedules
					 SET last_run_at = NOW(), status = 'paused', next_run_at = NULL
					 WHERE schedule_id = $1`,
					[row.schedule_id],
				);
			}
		}
		return fired;
	}

	/**
	 * Doubling standstill clock (2h -> 4h -> 8h -> 16h since last real update).
	 * Unanswered rows return on every beat; answered rows return only when their standstill doubles.
	 */
	async findDueStandstillRows(
		project: string,
		nowMs = Date.now(),
	): Promise<Array<{ subject_id: string; kind: "run" | "goal"; stalled_ms: number; summary: string }>> {
		const runsRes = await this.#pool.query<{ run_id: string; updated_at: string; status: string }>(
			`SELECT run_id, updated_at::text, status
			 FROM "${this.#schema}".runs
			 WHERE project = $1 AND status = 'running'
			 ORDER BY updated_at ASC
			 LIMIT 30`,
			[project],
		);
		const looksRes = await this.#pool.query<{
			dedupe_key: string;
			answer_json: { next_due_at?: number; outcome?: string } | null;
		}>(
			`SELECT dedupe_key, answer_json FROM "${this.#schema}".chief_inbox_once WHERE kind = 'heartbeat-inspection'`,
		);
		const looks = new Map(looksRes.rows.map((r) => [r.dedupe_key, r.answer_json]));

		const due: Array<{ subject_id: string; kind: "run" | "goal"; stalled_ms: number; summary: string }> = [];
		for (const r of runsRes.rows) {
			const stalledMs = nowMs - Date.parse(r.updated_at);
			if (stalledMs < STANDSTILL_FIRST_LOOK_MS) continue;
			const key = `hb:run:${r.run_id}`;
			const prev = looks.get(key);
			if (prev?.outcome && typeof prev.next_due_at === "number" && nowMs < prev.next_due_at) {
				continue;
			}
			due.push({
				subject_id: r.run_id,
				kind: "run",
				stalled_ms: stalledMs,
				summary: `Run ${r.run_id} has had no progress for ${Math.round(stalledMs / 60_000)}m`,
			});
			if (due.length >= STANDSTILL_ROW_CAP) break;
		}
		return due;
	}

	async #recordHeartbeatClosures(heartbeatRows: ChiefInboxRow[]): Promise<void> {
		const nowMs = Date.now();
		for (const hb of heartbeatRows) {
			const dueRows = Array.isArray(hb.payload_json.due_rows)
				? (hb.payload_json.due_rows as Array<{ subject_id: string; stalled_ms: number }>)
				: [];
			for (const row of dueRows) {
				const ans = this.#heartbeatTurnAnswers.get(row.subject_id);
				const key = `hb:run:${row.subject_id}`;
				if (ans) {
					// Answered: next look when standstill time doubles (min +2h).
					const nextDueAt = nowMs + Math.max(STANDSTILL_FIRST_LOOK_MS, row.stalled_ms);
					await this.#pool.query(
						`INSERT INTO "${this.#schema}".chief_inbox_once (dedupe_key, kind, answer_json)
						 VALUES ($1, 'heartbeat-inspection', $2::jsonb)
						 ON CONFLICT (dedupe_key)
						 DO UPDATE SET answer_json = $2::jsonb, updated_at = NOW()`,
						[key, JSON.stringify({ ...ans, next_due_at: nextDueAt, answered_at: new Date(nowMs).toISOString() })],
					);
				} else {
					// Unanswered: record without next_due_at so it comes back on the very next 55-min beat.
					await this.#pool.query(
						`INSERT INTO "${this.#schema}".chief_inbox_once (dedupe_key, kind, answer_json)
						 VALUES ($1, 'heartbeat-inspection', $2::jsonb)
						 ON CONFLICT (dedupe_key)
						 DO UPDATE SET answer_json = $2::jsonb, updated_at = NOW()`,
						[key, JSON.stringify({ outcome: null, seen_at: new Date(nowMs).toISOString() })],
					);
				}
			}
		}
	}

	#composePrompt(contextText: string, rows: ChiefInboxRow[]): string {
		const parts: string[] = [];
		if (contextText.trim()) parts.push(contextText.trim());
		const hasCut = rows.some((r) => r.cuts > 0);
		if (hasCut) {
			parts.push(
				"[RESTART NOTICE] A previous turn was interrupted by a daemon restart. Check live state with tools before repeating any action.",
			);
		}
		const eventLines = rows.map((r) => {
			if (r.kind === "user_message") {
				return `Operator message: ${String(r.payload_json.message ?? "")}`;
			}
			return `[${r.kind}] ${JSON.stringify(r.payload_json)}`;
		});
		parts.push(`## Incoming Wake(s)\n${eventLines.join("\n")}`);
		return parts.join("\n\n");
	}

	#resumeFromRow(row: ChiefSessionRow): SessionResume {
		if (row.backend === "claude-cli") return { backend: "claude-cli", sessionId: row.resume_ptr };
		if (row.backend === "codex-cli") return { backend: "codex-cli", threadId: row.resume_ptr };
		return { backend: "pi-api", sessionId: row.resume_ptr };
	}

	#resumePtr(resume: SessionResume): string {
		if (resume.backend === "codex-cli") return resume.threadId;
		return resume.sessionId;
	}

	async #loadSessionRow(threadId: string, backend: SessionBackend): Promise<ChiefSessionRow | null> {
		const res = await this.#pool.query<ChiefSessionRow>(
			`SELECT thread_id, backend, seat_id, model, resume_ptr, contract_sha,
			        context_tokens, watermark_json, consecutive_runaways, paused_reason, last_request_at::text
			 FROM "${this.#schema}".chief_sessions
			 WHERE thread_id = $1 AND backend = $2`,
			[threadId, backend],
		);
		return res.rows[0] ?? null;
	}

	async #upsertSessionRow(input: {
		threadId: string;
		target: SeatTarget;
		resumePtr: string;
		watermark: ContextWatermark;
		contextTokens: number;
		consecutiveRunaways?: number;
		pausedReason?: string | null;
	}): Promise<void> {
		await this.#pool.query(
			`INSERT INTO "${this.#schema}".chief_sessions
			 (thread_id, backend, seat_id, model, resume_ptr, contract_sha, context_tokens, watermark_json, consecutive_runaways, paused_reason, last_request_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, NOW(), NOW())
			 ON CONFLICT (thread_id, backend)
			 DO UPDATE SET
			   seat_id = EXCLUDED.seat_id,
			   model = EXCLUDED.model,
			   resume_ptr = EXCLUDED.resume_ptr,
			   contract_sha = EXCLUDED.contract_sha,
			   context_tokens = EXCLUDED.context_tokens,
			   watermark_json = EXCLUDED.watermark_json,
			   consecutive_runaways = COALESCE($9, "${this.#schema}".chief_sessions.consecutive_runaways),
			   paused_reason = CASE WHEN $10 IS NOT NULL THEN $10 ELSE "${this.#schema}".chief_sessions.paused_reason END,
			   last_request_at = NOW(),
			   updated_at = NOW()`,
			[
				input.threadId,
				input.target.backend,
				input.target.seatId,
				input.target.model,
				input.resumePtr,
				this.#contract.combinedSha,
				input.contextTokens,
				JSON.stringify(input.watermark),
				input.consecutiveRunaways ?? 0,
				input.pausedReason ?? null,
			],
		);
	}

	async #resetWatermark(threadId: string, backend: SessionBackend, newTokens: number): Promise<void> {
		await this.#pool.query(
			`UPDATE "${this.#schema}".chief_sessions
			 SET watermark_json = '{}'::jsonb, context_tokens = $3, updated_at = NOW()
			 WHERE thread_id = $1 AND backend = $2`,
			[threadId, backend, newTokens],
		);
	}
}
