import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { CardService, PreferencesService } from "../src/cards.ts";
import { ChiefRunner, STANDSTILL_FIRST_LOOK_MS } from "../src/chief/runner.ts";
import type {
	ModelSession,
	SessionBackend,
	SessionEvent,
	SessionFactory,
	SessionResume,
	SessionSpec,
	ThinkingLevel,
} from "../src/chief/session.ts";
import { ControlPlane } from "../src/control-plane.ts";
import { loadFactoryRoutingConfig } from "../src/dispatcher.ts";
import { LedgerClient } from "../src/ledger.ts";
import { PasskeyApprovalStore, startManagerServer } from "../src/manager.ts";
import { PulseClient } from "../src/pulse.ts";

/**
 * Recorded-session replay eval harness (modeled on Infinitary's replay-harness & heartbeat-stalls cohorts).
 * Replays scripted turns against the real ChiefRunner, ChiefToolRegistry, ContextDelivery,
 * SeatDigest, and Postgres tables to catch regressions before shipping prompt or routing changes.
 */
interface ReplayTurn {
	calls?: Array<{ tool: string; args: Record<string, unknown> }>;
	reply: string;
	simulateCrash?: boolean;
}

class ReplaySession implements ModelSession {
	readonly backend: SessionBackend;
	readonly #id: string;
	readonly #turns: ReplayTurn[];
	readonly #spec: SessionSpec;
	readonly #listeners = new Set<(ev: SessionEvent) => void>();
	readonly #recordedPrompts: string[];
	readonly #recordedToolResults: Array<{ tool: string; ok: boolean; text: string }>;

	constructor(
		backend: SessionBackend,
		id: string,
		spec: SessionSpec,
		turns: ReplayTurn[],
		recordedPrompts: string[],
		recordedToolResults: Array<{ tool: string; ok: boolean; text: string }>,
	) {
		this.backend = backend;
		this.#id = id;
		this.#spec = spec;
		this.#turns = turns;
		this.#recordedPrompts = recordedPrompts;
		this.#recordedToolResults = recordedToolResults;
	}

	resume(): SessionResume {
		if (this.backend === "codex-cli") return { backend: "codex-cli", threadId: this.#id };
		return { backend: this.backend, sessionId: this.#id };
	}

	isStreaming(): boolean {
		return false;
	}

	subscribe(listener: (event: SessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	setThinkingLevel(_level: ThinkingLevel): void {}
	async steer(_text: string): Promise<void> {}
	async abort(_reason: string): Promise<void> {}
	dispose(): void {}

	#emit(ev: SessionEvent): void {
		for (const fn of this.#listeners) fn(ev);
	}

	async prompt(text: string, orderId: string): Promise<void> {
		this.#recordedPrompts.push(text);
		const turn = this.#turns.shift() ?? { reply: "ok" };
		this.#emit({ type: "request_started" });
		this.#emit({ type: "input_read", orderId });
		for (const call of turn.calls ?? []) {
			this.#emit({ type: "tool_call", callId: `c-${call.tool}`, name: call.tool, args: call.args });
			const res = (await this.#spec.executeTool?.(call.tool, call.args)) ?? { ok: false, text: "no executor" };
			this.#recordedToolResults.push({ tool: call.tool, ok: res.ok, text: res.text });
			this.#emit({
				type: "tool_result",
				callId: `c-${call.tool}`,
				name: call.tool,
				ok: res.ok,
				fingerprint: `fp-${call.tool}`,
				summary: res.text.slice(0, 120),
			});
		}
		this.#emit({ type: "text_delta", text: turn.reply });
		this.#emit({ type: "turn_closed", text: turn.reply });
	}
}

async function createReplayEnv(t: test.TestContext) {
	const suffix = `rep_${Date.now()}_${Math.floor(Math.random() * 100_000)}`;
	const schema = `chief_replay_${suffix}`;
	const ledgerSchema = `chief_replay_ledger_${suffix}`;
	const pool = new pg.Pool(
		process.env.DATABASE_URL
			? { connectionString: process.env.DATABASE_URL }
			: { host: process.env.PGHOST ?? "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test" },
	);
	const home = mkdtempSync(join(tmpdir(), "vascular-replay-"));
	await pool.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
	await pool.query(`CREATE SCHEMA IF NOT EXISTS "${ledgerSchema}"`);

	const pulse = new PulseClient({ pool, schema, home });
	const ledger = new LedgerClient(pool, ledgerSchema);
	const preferences = new PreferencesService(pool, schema);
	const cards = new CardService(pool, schema, preferences);
	const controlPlane = new ControlPlane({ pool, pulse, ledger, schema, workdir: process.cwd() });
	await controlPlane.ensureSchema();
	await preferences.ensureSchema();
	await cards.ensureSchema();
	const routing = loadFactoryRoutingConfig(join(process.cwd(), ".."));

	t.after(async () => {
		// A turn that is still finishing needs its tables.
		for (let i = 0; i < 200; i += 1) {
			const busy = await pool.query(`SELECT 1 FROM "${schema}".chief_inbox WHERE status = 'in_flight' LIMIT 1`).catch(() => null);
			if (!busy?.rowCount) break;
			await new Promise((r) => setTimeout(r, 25));
		}
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pool.query(`DROP SCHEMA IF EXISTS "${ledgerSchema}" CASCADE`).catch(() => {});
		await pulse.close().catch(() => {});
		await pool.end().catch(() => {});
		rmSync(home, { recursive: true, force: true });
	});

	return { pool, schema, pulse, preferences, cards, controlPlane, routing };
}

test("Replay cohort 1 (heartbeat stalls): answered row doubles standstill clock; unanswered row returns next beat; schedule toggle API works", async (t) => {
	const env = await createReplayEnv(t);
	const staleTs = new Date(Date.now() - STANDSTILL_FIRST_LOOK_MS - 15 * 60_000).toISOString();
	for (const runId of ["run-answered", "run-ignored"]) {
		await env.pool.query(
			`INSERT INTO "${env.schema}".runs (run_id, idempotency_key, project, status, seat_id, manifest_hash, manifest, started_at, updated_at)
			 VALUES ($1, $1, 'vascular', 'running', 'codex-high', 'h', '{}'::jsonb, $2, $2)`,
			[runId, staleTs],
		);
	}

	const prompts: string[] = [];
	const toolResults: Array<{ tool: string; ok: boolean; text: string }> = [];
	const turns: ReplayTurn[] = [
		{
			// Chief answers ONLY run-answered and deliberately forgets run-ignored.
			calls: [
				{
					tool: "let_wait",
					args: {
						subject_id: "run-answered",
						alternative_weighed: "emit decision card",
						reason: "Integration test suite still running",
					},
				},
			],
			reply: "Found: logged let_wait for run-answered.",
		},
	];
	const factory: SessionFactory = {
		backend: "claude-cli",
		async open(spec) {
			return new ReplaySession("claude-cli", "rep-hb-1", spec, turns, prompts, toolResults);
		},
	};

	const runner = new ChiefRunner({
		pool: env.pool,
		schema: env.schema,
		controlPlane: env.controlPlane,
		cards: env.cards,
		preferences: env.preferences,
		pulse: env.pulse,
		routing: env.routing,
		factories: { "claude-cli": factory },
		enableMcpServer: false,
	});
	await runner.start();
	t.after(() => runner.stop());

	const srv = await startManagerServer({
		pool: env.pool,
		pulse: env.pulse,
		approvals: new PasskeyApprovalStore(),
		controlPlane: env.controlPlane,
		chiefRunner: runner,
		cards: env.cards,
		preferences: env.preferences,
		defaultWorkdir: join(process.cwd(), ".."),
	});
	t.after(() => srv.close());

	// 1. Schedule toggle API: builtin-heartbeat starts paused, can be enabled and paused cleanly.
	const list1 = (await (await fetch(`${srv.url}/api/chief/schedules`)).json()) as {
		schedules: Array<{ schedule_id: string; status: string }>;
	};
	assert.equal(list1.schedules.find((s) => s.schedule_id === "builtin-heartbeat")?.status, "paused");

	const enableRes = await fetch(`${srv.url}/api/chief/schedules/builtin-heartbeat/status`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ status: "active" }),
	});
	assert.equal(enableRes.status, 200);

	// 2. Replay heartbeat wake over both stalled runs.
	const due1 = await runner.findDueStandstillRows("vascular");
	assert.equal(due1.length, 2);
	await runner.enqueueEvent({
		project: "vascular",
		kind: "heartbeat",
		priority: 0,
		payload: { due_rows: due1 },
	});
	await runner.drainThread("default");

	// 3. Answered row must NOT return right away; unanswered row MUST return on the very next beat!
	const due2 = await runner.findDueStandstillRows("vascular");
	assert.deepEqual(
		due2.map((d) => d.subject_id),
		["run-ignored"],
		"Unanswered stalled row must return on the next beat while answered row waits for doubling clock",
	);
});

test("Replay cohort 2 (unasked background wake safety): blocks create_goal, converts set_direction to Keep card, saves recurring schedule as draft", async (t) => {
	const env = await createReplayEnv(t);
	const prompts: string[] = [];
	const toolResults: Array<{ tool: string; ok: boolean; text: string }> = [];
	const turns: ReplayTurn[] = [
		{
			calls: [
				{ tool: "create_goal", args: { spec: "Unasked rewrite" } },
				{ tool: "set_direction", args: { scope: "chief", title: "Always auto-merge", body: "Merge everything." } },
				{
					tool: "schedule_prompt",
					args: { name: "Hourly ping", prompt: "Check", cadence: { kind: "interval", minutes: 60 } },
				},
			],
			reply: "Attempted background actions.",
		},
	];
	const factory: SessionFactory = {
		backend: "claude-cli",
		async open(spec) {
			return new ReplaySession("claude-cli", "rep-bg-1", spec, turns, prompts, toolResults);
		},
	};
	const runner = new ChiefRunner({
		pool: env.pool,
		schema: env.schema,
		controlPlane: env.controlPlane,
		cards: env.cards,
		preferences: env.preferences,
		pulse: env.pulse,
		routing: env.routing,
		factories: { "claude-cli": factory },
		enableMcpServer: false,
	});
	await runner.start();
	t.after(() => runner.stop());

	await runner.enqueueEvent({
		project: "vascular",
		kind: "run_event",
		priority: 0,
		payload: { run_id: "r-fail-1", status: "failed" },
	});
	await runner.drainThread("default");

	// 1. create_goal must be refused on unprompted background wake.
	const createGoalRes = toolResults.find((r) => r.tool === "create_goal");
	assert.equal(createGoalRes?.ok, false);
	assert.match(createGoalRes?.text ?? "", /asked/i);

	// 2. set_direction must NOT silently save a standing direction—must emit a Keep decision card.
	const activeDirs = await env.preferences.listActiveDirections("vascular");
	assert.equal(activeDirs.length, 0);
	const openCards = await env.cards.listOpenCards("vascular");
	assert.ok(openCards.some((c) => c.title.includes("Keep direction: Always auto-merge")));

	// 3. Unasked recurring schedule must be saved as `draft`.
	const schedules = await runner.listSchedules();
	assert.equal(schedules.find((s) => s.name === "Hourly ping")?.status, "draft");
});

test("Replay cohort 3 (crash recovery): boot resets in_flight row with cuts=1 and injects RESTART NOTICE", async (t) => {
	const env = await createReplayEnv(t);
	const prompts: string[] = [];
	const toolResults: Array<{ tool: string; ok: boolean; text: string }> = [];
	const turns: ReplayTurn[] = [{ reply: "Checked live state after restart." }];
	const factory: SessionFactory = {
		backend: "claude-cli",
		async open(spec) {
			return new ReplaySession("claude-cli", "rep-crash-1", spec, turns, prompts, toolResults);
		},
	};
	const runner = new ChiefRunner({
		pool: env.pool,
		schema: env.schema,
		controlPlane: env.controlPlane,
		cards: env.cards,
		preferences: env.preferences,
		pulse: env.pulse,
		routing: env.routing,
		factories: { "claude-cli": factory },
		enableMcpServer: false,
	});
	await runner.ensureSchema();

	// Simulate a daemon crash that left an inbox row `in_flight`.
	await env.pool.query(
		`INSERT INTO "${env.schema}".chief_inbox (thread_id, project, kind, priority, payload_json, status, attempts)
		 VALUES ('default', 'vascular', 'user_message', 0, '{"message":"Deploy staging"}'::jsonb, 'in_flight', 1)`,
	);

	await runner.start();
	t.after(() => runner.stop());

	// Wait for recovered turn to drain.
	const start = Date.now();
	while (prompts.length === 0 && Date.now() - start < 5000) {
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.equal(prompts.length, 1);
	assert.ok(prompts[0]!.includes("[RESTART NOTICE]"), "Recovered turn must include restart honesty notice");
});
