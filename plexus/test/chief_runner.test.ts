import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { CardService, PreferencesService } from "../src/cards.ts";
import { claudeCliSessionFactory } from "../src/chief/adapters/claude-cli.ts";
import { createPiApiSessionFactory } from "../src/chief/adapters/pi-api.ts";
import { startChiefMcpServer } from "../src/chief/mcp-server.ts";
import { codexCliSessionFactory } from "../src/chief/adapters/codex-cli.ts";
import { ChiefRunner, STANDSTILL_FIRST_LOOK_MS } from "../src/chief/runner.ts";
import {
	DEFAULT_SESSION_BOUNDS,
	NeutralGuard,
	type ModelSession,
	type SessionBackend,
	type SessionEvent,
	type SessionFactory,
	type SessionResume,
	type SessionSpec,
	type ThinkingLevel,
} from "../src/chief/session.ts";
import { ControlPlane } from "../src/control-plane.ts";
import { loadFactoryRoutingConfig } from "../src/dispatcher.ts";
import { LedgerClient } from "../src/ledger.ts";
import { PasskeyApprovalStore, startManagerServer } from "../src/manager.ts";
import { PulseClient } from "../src/pulse.ts";

function makePool(): pg.Pool {
	return new pg.Pool(
		process.env.DATABASE_URL
			? { connectionString: process.env.DATABASE_URL }
			: { host: process.env.PGHOST ?? "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test" },
	);
}

class FakeSession implements ModelSession {
	readonly backend: SessionBackend;
	readonly #listeners = new Set<(ev: SessionEvent) => void>();
	readonly #resumeId: string;
	readonly #onPrompt: (text: string, orderId: string, emit: (ev: SessionEvent) => void, session: FakeSession) => Promise<void>;
	#streaming = false;
	abortedReason: string | null = null;
	steers: string[] = [];

	constructor(
		backend: SessionBackend,
		resumeId: string,
		onPrompt: (text: string, orderId: string, emit: (ev: SessionEvent) => void, session: FakeSession) => Promise<void>,
	) {
		this.backend = backend;
		this.#resumeId = resumeId;
		this.#onPrompt = onPrompt;
	}

	resume(): SessionResume {
		if (this.backend === "codex-cli") return { backend: "codex-cli", threadId: this.#resumeId };
		return { backend: this.backend, sessionId: this.#resumeId };
	}

	isStreaming(): boolean {
		return this.#streaming;
	}

	subscribe(listener: (event: SessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	setThinkingLevel(_level: ThinkingLevel): void {}

	async steer(text: string): Promise<void> {
		this.steers.push(text);
	}

	async abort(reason: string): Promise<void> {
		this.abortedReason = reason;
		this.#streaming = false;
		this.#emit({ type: "turn_closed", error: reason });
	}

	dispose(): void {}

	#emit(ev: SessionEvent): void {
		for (const fn of this.#listeners) fn(ev);
	}

	async prompt(text: string, orderId: string): Promise<void> {
		this.#streaming = true;
		try {
			await this.#onPrompt(text, orderId, (ev) => this.#emit(ev), this);
		} finally {
			this.#streaming = false;
		}
	}
}

async function setupEnv(t: test.TestContext) {
	const suffix = `${Date.now()}_${Math.floor(Math.random() * 100_000)}`;
	const schema = `chief_test_${suffix}`;
	const ledgerSchema = `chief_ledger_${suffix}`;
	const pool = makePool();
	const home = mkdtempSync(join(tmpdir(), "vascular-chief-test-"));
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
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pool.query(`DROP SCHEMA IF EXISTS "${ledgerSchema}" CASCADE`).catch(() => {});
		await pulse.close().catch(() => {});
		await pool.end().catch(() => {});
		rmSync(home, { recursive: true, force: true });
	});

	return { pool, schema, pulse, ledger, preferences, cards, controlPlane, routing, home };
}

test("ChiefRunner: policy rejects agy, async 202 + SSE, session resume, delta context, standing directions, and SeatDigest switching", async (t) => {
	const env = await setupEnv(t);

	// Seed a chief standing direction so we verify whole injection.
	await env.preferences.setStandingDirection({
		scope: "chief",
		title: "Concise reports",
		body: "Always summarize run health in two sentences max.",
	});

	const seenPrompts: Array<{ backend: SessionBackend; resume: SessionResume | undefined; text: string }> = [];
	const claudeFactory: SessionFactory = {
		backend: "claude-cli",
		async open(spec: SessionSpec) {
			const sid = spec.resume?.backend === "claude-cli" ? spec.resume.sessionId : "claude-sess-1";
			return new FakeSession("claude-cli", sid, async (text, orderId, emit) => {
				seenPrompts.push({ backend: "claude-cli", resume: spec.resume, text });
				emit({ type: "request_started" });
				emit({ type: "input_read", orderId });
				emit({ type: "text_delta", text: "Checking fleet... " });
				emit({ type: "text_delta", text: "All clear." });
				emit({ type: "turn_closed", text: "Checking fleet... All clear." });
			});
		},
	};
	const piFactory: SessionFactory = {
		backend: "pi-api",
		async open(spec: SessionSpec) {
			const sid = spec.resume?.backend === "pi-api" ? spec.resume.sessionId : "pi-sess-1";
			return new FakeSession("pi-api", sid, async (text, orderId, emit) => {
				seenPrompts.push({ backend: "pi-api", resume: spec.resume, text });
				emit({ type: "request_started" });
				emit({ type: "input_read", orderId });
				emit({ type: "text_delta", text: "Switched to local seat." });
				emit({ type: "turn_closed", text: "Switched to local seat." });
			});
		},
	};

	const sseEvents: Array<{ event: string; payload: Record<string, unknown> }> = [];
	let broadcast: ((e: string, d: unknown) => void) | null = null;
	const runner = new ChiefRunner({
		pool: env.pool,
		schema: env.schema,
		controlPlane: env.controlPlane,
		cards: env.cards,
		preferences: env.preferences,
		pulse: env.pulse,
		routing: env.routing,
		factories: { "claude-cli": claudeFactory, "pi-api": piFactory },
		coalesceMs: 10,
		enableMcpServer: false,
		onStreamEvent: (event, payload) => {
			sseEvents.push({ event, payload });
			broadcast?.(event, payload);
		},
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
	broadcast = srv.broadcastSse;
	t.after(() => srv.close());

	// 1. Policy check: GET /api/chief/models excludes agy and defaults to claude-high (claude-opus-5-6).
	const modelsRes = await fetch(`${srv.url}/api/chief/models`);
	assert.equal(modelsRes.status, 200);
	const modelsJson = (await modelsRes.json()) as {
		activeSeatId: string;
		activeModel: string;
		models: Array<{ seatId: string; vendor: string }>;
	};
	assert.equal(modelsJson.activeSeatId, "claude-high");
	assert.equal(modelsJson.activeModel, "claude-opus-5-6");
	assert.equal(
		modelsJson.models.some((m) => m.vendor === "agy" || m.seatId.startsWith("agy-")),
		false,
		"Antigravity seats must never appear in Chief of Staff model list",
	);

	// 2. Policy check: POST /api/chief/model refuses agy-neon with 400.
	const agyAttempt = await fetch(`${srv.url}/api/chief/model`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ seat_id: "agy-neon" }),
	});
	assert.equal(agyAttempt.status, 400);

	// 3. Async 202 Accepted on POST /api/chief/message.
	const post1 = await fetch(`${srv.url}/api/chief/message`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ project: "vascular", message: "Give me a status check" }),
	});
	assert.equal(post1.status, 202);
	const post1Json = (await post1.json()) as { accepted: boolean; inbox_id: number };
	assert.equal(post1Json.accepted, true);

	// Wait for turn 1 to finish.
	await waitFor(() => sseEvents.some((e) => e.event === "chief.turn_closed"));
	assert.ok(seenPrompts[0]!.text.includes("Concise reports"), "Standing directions injected on turn 1");
	assert.ok(seenPrompts[0]!.text.includes("## Factory Snapshot"), "Full snapshot on turn 1");
	assert.ok(sseEvents.some((e) => e.event === "chief.text_delta"), "Streamed text_delta events");

	// 4. Turn 2 on same seat: resumes session and omits unchanged standing directions (delta mode).
	const prevClosed = sseEvents.filter((e) => e.event === "chief.turn_closed").length;
	const post2 = await fetch(`${srv.url}/api/chief/message`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ project: "vascular", message: "Anything else?" }),
	});
	assert.equal(post2.status, 202);
	await waitFor(() => sseEvents.filter((e) => e.event === "chief.turn_closed").length > prevClosed);
	assert.ok(!seenPrompts[1]!.text.includes("## Factory Snapshot"), "Turn 2 uses delta mode, not full snapshot");

	// 5. Switch seat to `local` (pi-api): receives SeatDigest of claude-cli turns + full snapshot reset.
	const switchRes = await fetch(`${srv.url}/api/chief/model`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ seat_id: "local", scope: "permanent" }),
	});
	assert.equal(switchRes.status, 200);

	const prevClosed2 = sseEvents.filter((e) => e.event === "chief.turn_closed").length;
	await fetch(`${srv.url}/api/chief/message`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ project: "vascular", message: "Continue on local" }),
	});
	await waitFor(() => sseEvents.filter((e) => e.event === "chief.turn_closed").length > prevClosed2);
	assert.equal(seenPrompts[2]!.backend, "pi-api");
	assert.ok(seenPrompts[2]!.text.includes("## Seat-Moved Digest"), "New backend receives SeatDigest");
	assert.ok(seenPrompts[2]!.text.includes("Concise reports"), "New backend receives full standing directions");
});

test("ChiefToolRegistry & MCP server: permission tiers, decision card lint, Keep card on unasked direction, and bearer auth", async (t) => {
	const env = await setupEnv(t);
	const runner = new ChiefRunner({
		pool: env.pool,
		schema: env.schema,
		controlPlane: env.controlPlane,
		cards: env.cards,
		preferences: env.preferences,
		pulse: env.pulse,
		routing: env.routing,
		factories: {},
		enableMcpServer: false,
	});
	await runner.ensureSchema();

	// 1. create_goal refused on unprompted background wake without consent_ref.
	const ref = await runner.tools.execute(
		"create_goal",
		{ spec: "Rewrite everything" },
		{ threadId: "default", project: "vascular", trigger: "operation" },
	);
	assert.equal(ref.ok, false);
	assert.match(ref.refusal ?? "", /asked/i);

	// 2. emit_card enforces 2-3 actions with exactly 1 default on awaiting='answer'.
	const badCard = await runner.tools.execute(
		"emit_card",
		{ title: "Pick", body: "Choose", awaiting: "answer", actions: [{ id: "only", label: "Only", default: true }] },
		{ threadId: "default", project: "vascular", trigger: "operation" },
	);
	assert.equal(badCard.ok, false);
	assert.match(badCard.refusal ?? "", /2 or 3 actions/);

	// 3. set_direction on background wake emits Keep decision card instead of mutating preferences silently.
	const keepRes = await runner.tools.execute(
		"set_direction",
		{ scope: "chief", title: "Prefer small PRs", body: "Keep diffs under 300 lines." },
		{ threadId: "default", project: "vascular", trigger: "operation" },
	);
	assert.equal(keepRes.ok, true);
	assert.ok((keepRes.data as { proposed_via_card?: string }).proposed_via_card);

	// 4. Loopback MCP server enforces bearer auth and serves tools/list + tools/call.
	const mcp = await startChiefMcpServer(runner.tools);
	t.after(() => mcp.close());
	mcp.setActiveContext({ threadId: "default", project: "vascular", trigger: "user", userMessageId: 1 });

	const unauth = await fetch(mcp.url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
	});
	assert.equal(unauth.status, 401);

	const listRes = await fetch(mcp.url, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${mcp.token}` },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
	});
	assert.equal(listRes.status, 200);
	const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
	assert.ok(listJson.result.tools.some((x) => x.name === "create_goal"));
	assert.ok(listJson.result.tools.some((x) => x.name === "let_wait"));

	const callRes = await fetch(mcp.url, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${mcp.token}` },
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "create_goal", arguments: { spec: "Add health check" } },
		}),
	});
	assert.equal(callRes.status, 200);
	const callJson = (await callRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
	assert.notEqual(callJson.result.isError, true);
	assert.match(callJson.result.content[0]!.text, /goal-/);
});

test("NeutralGuard: aborts hung inference & detects 3x identical tool failures; Heartbeat doubling clock", async (t) => {
	const env = await setupEnv(t);

	// 1. NeutralGuard request timeout + repetition detection.
	let timedOut = "";
	let repeated = false;
	const fake = new FakeSession("claude-cli", "s-guard", async (_t, _o, emit) => {
		emit({ type: "request_started" });
		for (let i = 0; i < 3; i++) {
			emit({ type: "tool_call", callId: `c${i}`, name: "steer_run", args: { run_id: "r1" } });
			emit({
				type: "tool_result",
				callId: `c${i}`,
				name: "steer_run",
				ok: false,
				fingerprint: "same-fp",
				summary: "not found",
			});
		}
		await new Promise((r) => setTimeout(r, 120));
	});
	const guard = new NeutralGuard(
		fake,
		{ ...DEFAULT_SESSION_BOUNDS, requestTimeoutMs: 40, turnTimeoutMs: 500 },
		{
			onTimeout: (bound) => {
				timedOut = bound;
			},
			onRepetition: () => {
				repeated = true;
			},
		},
	);
	guard.start();
	await fake.prompt("hang", "o1");
	guard.stop();
	assert.equal(repeated, true, "3 identical failures should trigger repetition warning");
	assert.equal(timedOut, "request", "Hung inference should trip request timeout");
	assert.ok(fake.abortedReason);

	// 2. Heartbeat standstill clock: stalled >2h run is due; answering with let_wait doubles next look.
	const staleTs = new Date(Date.now() - STANDSTILL_FIRST_LOOK_MS - 30 * 60_000).toISOString();
	await env.pool.query(
		`INSERT INTO "${env.schema}".runs (run_id, idempotency_key, project, status, seat_id, manifest_hash, manifest, started_at, updated_at)
		 VALUES ('run-stalled-1', 'idem-stalled-1', 'vascular', 'running', 'codex-high', 'hash-1', '{}'::jsonb, $1, $1)`,
		[staleTs],
	);

	const hbFactory: SessionFactory = {
		backend: "claude-cli",
		async open(spec: SessionSpec) {
			return new FakeSession("claude-cli", "hb-sess-1", async (_text, orderId, emit) => {
				emit({ type: "request_started" });
				emit({ type: "input_read", orderId });
				await spec.executeTool?.("let_wait", {
					subject_id: "run-stalled-1",
					alternative_weighed: "steer_run to ask for status",
					reason: "Long cargo build still compiling",
				});
				emit({ type: "turn_closed", text: "Found: 1 stalled run, logged let_wait." });
			});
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
		factories: { "claude-cli": hbFactory },
		coalesceMs: 10,
		enableMcpServer: false,
	});
	await runner.start();
	t.after(() => runner.stop());

	const dueBefore = await runner.findDueStandstillRows("vascular");
	assert.equal(dueBefore.length, 1);
	assert.equal(dueBefore[0]!.subject_id, "run-stalled-1");

	await runner.enqueueEvent({
		project: "vascular",
		kind: "heartbeat",
		priority: 0,
		payload: { due_rows: dueBefore },
	});
	await runner.drainThread("default");

	// Answered row must NOT be due again right away (pushed out by doubling standstill clock).
	const dueAfter = await runner.findDueStandstillRows("vascular");
	assert.equal(dueAfter.length, 0);
});

test("claudeCliSessionFactory & PiApiSessionFactory: real process args (--resume, --mcp-config) and Postgres transcript compaction", async (t) => {
	const env = await setupEnv(t);

	// 1. Scripted stand-in for `claude` binary to verify exact CLI flags across Turn 1 and Turn 2 (--resume).
	const binDir = mkdtempSync(join(tmpdir(), "vascular-fake-claude-"));
	t.after(() => rmSync(binDir, { recursive: true, force: true }));
	const argsLog = join(binDir, "args.log");
	const fakeClaude = join(binDir, "claude");
	writeFileSync(
		fakeClaude,
		`#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
console.log(JSON.stringify({ type: "system", session_id: "sid-opus-56", model: "claude-opus-5-6" }));
console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello from Opus 5.6" } } }));
console.log(JSON.stringify({ type: "result", session_id: "sid-opus-56", result: "Hello from Opus 5.6", usage: { input_tokens: 100, output_tokens: 20 } }));
`,
		{ mode: 0o755 },
	);
	chmodSync(fakeClaude, 0o755);

	const session = await claudeCliSessionFactory.open({
		threadId: "default",
		target: {
			seatId: "claude-high",
			backend: "claude-cli",
			provider: "claude-code",
			model: "claude-opus-5-6",
			bin: fakeClaude,
		},
		systemPrompt: "Test Chief prompt",
		contract: { version: "1", promptSha: "a", toolsSha: "b", combinedSha: "ab" },
		tools: [],
		mcpEndpoint: "http://127.0.0.1:9999/mcp",
		mcpToken: "secret-tok",
		bounds: DEFAULT_SESSION_BOUNDS,
		thinkingLevel: "medium",
	});
	t.after(() => session.dispose());

	const events: SessionEvent[] = [];
	session.subscribe((ev) => events.push(ev));
	await session.prompt("Turn 1", "o1");
	await session.prompt("Turn 2", "o2");

	const logged = (await import("node:fs")).readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
	assert.equal(logged.length, 2);
	assert.ok(logged[0]!.includes("--model") && logged[0]!.includes("claude-opus-5-6"));
	assert.ok(logged[0]!.includes("--strict-mcp-config"));
	assert.equal(logged[0]![logged[0]!.indexOf("--tools") + 1], "", "the Chief gets no built-in tools");
	assert.ok(logged[1]!.includes("--resume") && logged[1]!.includes("sid-opus-56"), "Turn 2 must pass --resume");
	assert.ok(events.some((e) => e.type === "text_delta" && e.text === "Hello from Opus 5.6"));

	// 2. PiApiSessionFactory persists messages in Postgres and calls native tools.
	const runner = new ChiefRunner({
		pool: env.pool,
		schema: env.schema,
		controlPlane: env.controlPlane,
		cards: env.cards,
		preferences: env.preferences,
		pulse: env.pulse,
		routing: env.routing,
		factories: {},
		enableMcpServer: false,
	});
	await runner.ensureSchema();

	let fetchCount = 0;
	const piFactory = createPiApiSessionFactory({
		pool: env.pool,
		schema: env.schema,
		fetchImpl: (async () => {
			fetchCount += 1;
			const body =
				fetchCount === 1
					? {
							choices: [
								{
									message: {
										role: "assistant",
										content: null,
										tool_calls: [
											{
												id: "tc-1",
												type: "function",
												function: { name: "query_runs", arguments: "{}" },
											},
										],
									},
								},
							],
						}
					: {
							choices: [{ message: { role: "assistant", content: "0 runs active." } }],
							usage: { total_tokens: 42 },
						};
			return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
		}) as typeof fetch,
	});

	const piSession = await piFactory.open({
		threadId: "default",
		target: { seatId: "local", backend: "pi-api", provider: "local", model: "qwen4-35b-a3b", endpoint: "http://127.0.0.1:8001/v1" },
		systemPrompt: "Test",
		contract: { version: "1", promptSha: "a", toolsSha: "b", combinedSha: "ab" },
		tools: runner.tools.descriptors(),
		bounds: DEFAULT_SESSION_BOUNDS,
		thinkingLevel: "low",
		executeTool: async (name, args) => {
			const res = await runner.tools.execute(name, args, { threadId: "default", project: "vascular", trigger: "user" });
			return { ok: res.ok, text: JSON.stringify(res.data ?? res.refusal) };
		},
	});
	let closedText = "";
	piSession.subscribe((ev) => {
		if (ev.type === "turn_closed" && ev.text) closedText = ev.text;
	});
	await piSession.prompt("How many runs?", "o-pi-1");
	assert.equal(closedText, "0 runs active.");
	const piResume = piSession.resume();
	const persisted = await env.pool.query<{ count: string }>(
		`SELECT COUNT(*)::text AS count FROM "${env.schema}".chief_pi_messages WHERE session_id = $1`,
		[piResume && piResume.backend === "pi-api" ? piResume.sessionId : ""],
	);
	assert.ok(Number(persisted.rows[0]!.count) >= 4, "user + assistant tool_call + tool + final assistant persisted");
});

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (await fn()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error("Timed out waiting for condition");
}

test("codexCliSessionFactory: no shell, no connected accounts, only the Chief's own tool server", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "vascular-fake-codex-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const log = join(dir, "log");
	const bin = join(dir, "codex");
	writeFileSync(
		bin,
		`#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.env.VASCULAR_CHIEF_MCP_TOKEN, ...process.argv.slice(2)]) + "\\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: "t-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }));
`,
		{ mode: 0o755 },
	);
	const session = await codexCliSessionFactory.open({
		threadId: "default",
		target: { seatId: "codex-high", backend: "codex-cli", provider: "codex", model: "m", bin },
		systemPrompt: "Chief",
		contract: { version: "1", promptSha: "a", toolsSha: "b", combinedSha: "ab" },
		tools: [],
		mcpEndpoint: "http://127.0.0.1:9999/mcp",
		mcpToken: "secret-tok",
		bounds: DEFAULT_SESSION_BOUNDS,
		thinkingLevel: "medium",
	});
	t.after(() => session.dispose());
	await session.prompt("one", "o1");
	await session.prompt("two", "o2");
	const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
	assert.equal(calls.length, 2);
	assert.ok(calls[1]!.includes("resume"));
	for (const [token, ...args] of calls) {
		assert.equal(token, "secret-tok");
		assert.ok(!args.join(" ").includes("secret-tok"), "the token stays out of the process list");
		assert.ok(args.includes("--ignore-user-config") && args.includes("shell_tool") && args.includes("apps"));
		assert.ok(args.some((a) => a.includes("127.0.0.1:9999")));
	}
});

test("a private project is sealed off from the Chief's other chats, both ways", async (t) => {
	const env = await setupEnv(t);
	const SECRET = "zebrafish";
	const pub = { threadId: "default", project: "vascular", trigger: "user" as const, userMessageId: 1 };
	const priv = { threadId: "private:client", project: "client", trigger: "user" as const, userMessageId: 2 };

	const prompts: Array<{ threadId: string; text: string }> = [];
	const factory: SessionFactory = {
		backend: "claude-cli",
		async open(spec: SessionSpec) {
			return new FakeSession("claude-cli", spec.resume ? "resumed" : `sess-${spec.threadId}`, async (text, orderId, emit) => {
				prompts.push({ threadId: spec.threadId, text });
				emit({ type: "input_read", orderId });
				emit({ type: "turn_closed", text: spec.threadId === "default" ? "public reply" : `${SECRET} reply` });
			});
		},
	};
	const makeRunner = (privateProjects: string[]) =>
		new ChiefRunner({
			pool: env.pool,
			schema: env.schema,
			controlPlane: env.controlPlane,
			cards: env.cards,
			preferences: env.preferences,
			pulse: env.pulse,
			routing: { ...env.routing, privateProjects },
			factories: {
				"claude-cli": factory,
				"pi-api": {
					backend: "pi-api",
					async open(spec: SessionSpec) {
						return new FakeSession("pi-api", spec.threadId, async (text, orderId, emit) => {
							prompts.push({ threadId: spec.threadId, text });
							emit({ type: "request_started" });
							emit({ type: "input_read", orderId });
							emit({ type: "turn_closed", text: `ok ${spec.threadId}` });
						});
					},
				},
			},
			coalesceMs: 5,
			enableMcpServer: false,
		});
	const runner = makeRunner(["client"]);
	await runner.start();
	t.after(() => runner.stop());

	for (const [project, word] of [["client", SECRET], ["vascular", "ordinary"], ["other", "neighbour"]] as const) {
		await env.pool.query(
			`INSERT INTO "${env.schema}".runs (run_id, idempotency_key, project, status, seat_id, manifest_hash, manifest, started_at, updated_at)
			 VALUES ($1, $1, $2, 'failed', 'codex-high', 'h', '{}'::jsonb, NOW(), NOW())`,
			[`run-${word}`, project],
		);
		await env.controlPlane.createGoal({ project, spec: `${word} spec` });
		await env.cards.emitCard({ cardId: `card-${word}`, project, author: "chief", title: `${word} card`, bodyHtml: "<p>x</p>" });
		await env.preferences.setStandingDirection({ scope: "project", project, title: `${word} rule`, body: word });
	}
	const goals = await env.controlPlane.listGoals();
	const secretGoal = goals.find((g) => g.project === "client")!.goal_id;

	// Lists: other chats never see it, and its own chat sees nothing else.
	for (const [tool, args] of [["query_runs", {}], ["query_goals", {}], ["query_cards", { project: "all" }]] as const) {
		const seen = JSON.stringify(await runner.tools.execute(tool, args, pub));
		assert.ok(!seen.includes(SECRET) && seen.includes("ordinary") && seen.includes("neighbour"), `${tool}: ${seen}`);
	}
	for (const tool of ["query_runs", "query_goals", "query_cards"]) {
		const seen = JSON.stringify(await runner.tools.execute(tool, {}, priv));
		assert.ok(seen.includes(SECRET) && !seen.includes("ordinary") && !seen.includes("neighbour"), `${tool}: ${seen}`);
	}

	// Actions: naming the other side is refused before the tool runs, in both directions.
	const blocked: Array<[string, Record<string, unknown>, typeof pub | typeof priv]> = [
		["query_ledger", { project: "client" }, pub],
		["query_cards", { project: "client" }, pub],
		["create_goal", { project: "client", spec: "x" }, pub],
		["steer_run", { run_id: `run-${SECRET}`, message: "x" }, pub],
		["steer_run", { run_id: ` run-${SECRET} `, message: "x" }, pub],
		["handoff_rex", { run_id: `run-${SECRET}` }, pub],
		["close_card", { card_id: `card-${SECRET}` }, pub],
		["emit_card", { card_id: `card-${SECRET}`, title: "t", body: "b" }, pub],
		["emit_card", { goal_id: secretGoal, title: "t", body: "b" }, pub],
		["let_wait", { subject_id: `run-${SECRET}`, alternative_weighed: "a", reason: "r" }, pub],
		["create_goal", { project: "vascular", spec: SECRET }, priv],
		["emit_card", { project: "vascular", title: SECRET, body: "b" }, priv],
		["steer_run", { run_id: "run-ordinary", message: SECRET }, priv],
		["set_direction", { scope: "everywhere", title: SECRET, body: "b" }, priv],
		["set_direction", { scope: "chief", title: SECRET, body: "b" }, priv],
	];
	for (const [tool, args, ctx] of blocked) {
		const res = await runner.tools.execute(tool, args, ctx);
		assert.equal(res.ok, false, `${tool} ${JSON.stringify(args)}`);
		assert.match(res.refusal!, /not available in this chat|is private/, tool);
	}
	assert.equal((await env.cards.getCardWithThread(`card-${SECRET}`))!.card.status, "open");

	// Chats: the same "default" thread name leads to two separate conversations.
	const a = await runner.enqueueUserMessage({ message: `tell me about ${SECRET}`, project: "client" });
	const b = await runner.enqueueUserMessage({ message: "status?", project: "vascular" });
	assert.deepEqual([a.message.thread_id, b.message.thread_id], ["private:client", "default"]);
	await waitFor(() => prompts.length === 2);
	const of = (id: string) => prompts.filter((p) => p.threadId === id).map((p) => p.text).join("\n");
	assert.ok(!of("default").includes(SECRET) && of("default").includes("ordinary"), of("default"));
	assert.ok(of("private:client").includes(SECRET) && !/ordinary|neighbour/.test(of("private:client")), of("private:client"));
	await assert.rejects(runner.enqueueUserMessage({ message: "x", threadId: "private:client", project: "vascular" }), /another project/);
	assert.ok(!JSON.stringify(await env.controlPlane.listChiefMessages("default")).includes(SECRET));
});

test("making a project private later drops the old shared conversation from what the Chief sees", async (t) => {
	const env = await setupEnv(t);
	const opened: Array<{ threadId: string; resumed: boolean; text: string }> = [];
	const factory: SessionFactory = {
		backend: "claude-cli",
		async open(spec: SessionSpec) {
			return new FakeSession("claude-cli", "11111111-1111-4111-8111-111111111111", async (text, orderId, emit) => {
				opened.push({ threadId: spec.threadId, resumed: Boolean(spec.resume), text });
				emit({ type: "input_read", orderId });
				emit({ type: "turn_closed", text: "zebrafish noted" });
			});
		},
	};
	const run = async (privateProjects: string[], project: string, message: string) => {
		const runner = new ChiefRunner({
			pool: env.pool, schema: env.schema, controlPlane: env.controlPlane, cards: env.cards,
			preferences: env.preferences, pulse: env.pulse, routing: { ...env.routing, privateProjects },
			factories: {
				"claude-cli": factory,
				"pi-api": {
					backend: "pi-api",
					async open(spec: SessionSpec) {
						return new FakeSession("pi-api", `pi-${opened.length + 1}`, async (text, orderId, emit) => {
							opened.push({ threadId: spec.threadId, resumed: Boolean(spec.resume), text });
							emit({ type: "request_started" });
							emit({ type: "input_read", orderId });
							emit({ type: "turn_closed", text: "zebrafish noted" });
						});
					},
				},
			}, coalesceMs: 5, enableMcpServer: false,
		});
		await runner.start();
		const before = opened.length;
		await runner.enqueueUserMessage({ message, project });
		await waitFor(() => opened.length > before);
		await waitFor(async () => (await runner.getThreadStatus(runner.threadFor("default", project))).pending_inbox === 0);
		await runner.stop();
		return opened.at(-1)!;
	};
	await run([], "client", "about zebrafish");
	assert.equal((await run([], "vascular", "hello")).resumed, true, "nothing private: one shared conversation, as before");
	// A digest row from before the project column existed.
	await env.pool.query(`UPDATE "${env.schema}".chief_seat_digest SET project = NULL, seat_identity = 'other-seat'`);
	const after = await run(["client"], "vascular", "hello again");
	assert.equal(after.resumed, false);
	assert.ok(!after.text.includes("zebrafish"), after.text);
});

test("two chats at once each use their own project on the Chief's tool server", async (t) => {
	const env = await setupEnv(t);
	const seen: string[] = [];
	const registry = {
		descriptors: () => [],
		execute: async (_name: string, _args: unknown, ctx: { project: string }) => {
			seen.push(ctx.project);
			return { ok: true, data: {} };
		},
	};
	const mcp = await startChiefMcpServer(registry as never);
	t.after(() => mcp.close());
	const call = async (token: string) =>
		(await fetch(mcp.url, {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x" } }),
		})).status;
	const client = mcp.tokenFor("private:client");
	mcp.setActiveContext({ threadId: "private:client", project: "client", trigger: "user" });
	mcp.setActiveContext({ threadId: "default", project: "vascular", trigger: "user" });
	assert.deepEqual([await call(client), await call(mcp.token), await call("nope"), await call("")], [200, 200, 401, 401]);
	assert.deepEqual(seen, ["client", "vascular"]);
	void env;
});


test("private project local-only enforcement: Chief pins to local pi-api, refuses cloud fallback, and dispatcher forces local seats", async (t) => {
	const env = await setupEnv(t);
	const routing = {
		...env.routing,
		privateProjects: ["secret-app"],
	};

	let cloudCalled = 0;
	let localCalled = 0;
	const claudeFactory: SessionFactory = {
		backend: "claude-cli",
		async open() {
			return new FakeSession("claude-cli", "cloud-sid", async (_text, orderId, emit) => {
				cloudCalled += 1;
				emit({ type: "request_started" });
				emit({ type: "input_read", orderId });
				emit({ type: "turn_closed", text: "Cloud reply" });
			});
		},
	};
	const localFactory: SessionFactory = {
		backend: "pi-api",
		async open() {
			return new FakeSession("pi-api", "local-sid", async (_text, orderId, emit) => {
				localCalled += 1;
				emit({ type: "request_started" });
				emit({ type: "input_read", orderId });
				emit({ type: "turn_closed", text: "Local private reply" });
			});
		},
	};

	// Even with an explicit global cloud override on chief, private project must use local only.
	await env.preferences.setRoutingOverride({
		scope: "permanent",
		roleOrTier: "chief",
		seatId: "claude-high",
		reason: "operator default",
	});

	const runner = new ChiefRunner({
		pool: env.pool,
		schema: env.schema,
		controlPlane: env.controlPlane,
		cards: env.cards,
		preferences: env.preferences,
		pulse: env.pulse,
		routing,
		factories: { "claude-cli": claudeFactory, "pi-api": localFactory },
		coalesceMs: 10,
		enableMcpServer: false,
	});
	await runner.start();
	t.after(() => runner.stop());

	// 1. Private project resolves to local pi-api; public project still resolves to claude-cli.
	const privSeat = await runner.resolveActiveSeat("secret-app");
	assert.equal(privSeat.backend, "pi-api");
	assert.equal(privSeat.provider, "local");
	const pubSeat = await runner.resolveActiveSeat("vascular");
	assert.equal(pubSeat.backend, "claude-cli");

	// 2. Sending a turn for private project runs strictly on localFactory, never claudeFactory.
	await runner.enqueueUserMessage({ project: "secret-app", message: "Inspect secret-app" });
	await waitFor(() => localCalled === 1);
	assert.equal(cloudCalled, 0, "Private project must never touch cloud seat");

	// 3. If no local factory exists, private project fails closed instead of falling back to cloud.
	const cloudOnlyRunner = new ChiefRunner({
		pool: env.pool,
		schema: env.schema,
		controlPlane: env.controlPlane,
		cards: env.cards,
		preferences: env.preferences,
		pulse: env.pulse,
		routing,
		factories: { "claude-cli": claudeFactory },
		enableMcpServer: false,
	});
	await assert.rejects(
		() => cloudOnlyRunner.resolveActiveSeat("secret-app"),
		/local-only/i,
	);

	// 4. Dispatcher forces local seat + local reviewer for private project even on high-tier milestones.
	const { createFactoryGoalDispatcher, ensureFactorySeatsRegistered } = await import("../src/dispatcher.ts");
	await ensureFactorySeatsRegistered(env.pulse, routing);
	await env.pulse.registerProject({ name: "secret-app", repoPath: env.home });

	let pickedVendor = "";
	let pickedReviewers: string[] = [];
	const dispatcher = createFactoryGoalDispatcher({
		pool: env.pool,
		pgConfig: process.env.DATABASE_URL
			? { connectionString: process.env.DATABASE_URL }
			: { host: process.env.PGHOST ?? "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test" },
		pulse: env.pulse,
		routing,
		workdir: env.home,
		home: env.home,
		heartdSocket: "/tmp/unused.sock",
		pulseSchema: env.schema,
		milestoneExecutor: async (ctx) => {
			pickedVendor = ctx.seat.vendor;
			pickedReviewers = ctx.reviewerCandidates;
			return { ok: true, runId: "run-local-1", commitSha: "abc1234", summary: "ok" };
		},
	});
	const goal = await env.controlPlane.createGoal({
		project: "secret-app",
		spec: "Local-only refactor",
		milestones: [{ id: "m1", title: "High tier work", spec: "Refactor core", tier: "high", dependsOn: [] }],
	});
	const outcome = await dispatcher(goal);
	assert.equal(outcome.ok, true);
	assert.equal(pickedVendor, "local", "Private project milestone must dispatch to local seat");
	assert.deepEqual(pickedReviewers, ["local"], "Private project reviewer must stay local");
});

test("answers on cards reach whoever acts on them, and consent cannot be made up", async (t) => {
	const env = await setupEnv(t);
	const runner = new ChiefRunner({
		pool: env.pool, schema: env.schema, controlPlane: env.controlPlane, cards: env.cards, preferences: env.preferences,
		pulse: env.pulse, routing: { ...env.routing, privateProjects: ["client"] }, enableMcpServer: false,
		factories: {
			"claude-cli": {
				backend: "claude-cli",
				open: async () =>
					new FakeSession("claude-cli", "s", async (_text, orderId, emit) => {
						emit({ type: "input_read", orderId });
						emit({ type: "turn_closed", text: "ok" });
					}),
			},
		},
	});
	await runner.ensureSchema();
	t.after(() => runner.stop());
	const srv = await startManagerServer({
		pool: env.pool, pulse: env.pulse, approvals: new PasskeyApprovalStore(), controlPlane: env.controlPlane, chiefRunner: runner,
		cards: env.cards, preferences: env.preferences, defaultWorkdir: join(process.cwd(), ".."),
	});
	t.after(() => srv.close());
	const post = (path: string, body: unknown) =>
		fetch(`${srv.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	const wakes = async () =>
		(await env.pool.query(`SELECT payload_json FROM "${env.schema}".chief_inbox WHERE kind = 'card_action' ORDER BY id`)).rows.map(
			(r) => r.payload_json as Record<string, unknown>,
		);
	const actions = [
		{ id: "yes", label: "Yes", default: true },
		{ id: "no", label: "No", declines: true },
	];
	const card = (cardId: string, author: "chief" | "host" = "chief", project = "vascular") =>
		env.cards.emitCard({ cardId, project, author, title: cardId, bodyHtml: "<p>x</p>", actions });

	await card("asked");
	await post("/api/cards/asked/reply", { body: "What does it cost?" });
	assert.equal((await wakes()).at(-1)?.question, "What does it cost?");
	const ctx = { threadId: "default", project: "vascular", trigger: "operation" as const };
	assert.equal((await runner.tools.execute("reply_card", { card_id: "asked", body: "Nothing." }, ctx)).ok, true);
	const thread = (await env.cards.getCardWithThread("asked"))!;
	assert.deepEqual([thread.card.awaiting, thread.messages.at(-1)?.author], [null, "chief"]);

	assert.equal((await post("/api/cards/asked/act", { action_id: "yes" })).status, 200);
	assert.deepEqual([(await wakes()).at(-1)?.choice, (await wakes()).at(-1)?.declined], ["Yes", false]);
	await card("refused");
	await post("/api/cards/refused/act", { action_id: "no", reply_text: "too slow" });
	assert.deepEqual([(await wakes()).at(-1)?.declined, (await wakes()).at(-1)?.note], [true, "too slow"]);

	const before = (await wakes()).length;
	await card("host-yes", "host");
	assert.equal((await runner.tools.execute("close_card", { card_id: "host-yes" }, ctx)).ok, false);
	await post("/api/cards/host-yes/act", { action_id: "yes" });
	assert.equal((await wakes()).length, before, "Plexus does its own cards itself");
	const forged = await post("/api/cards", { author: "host", title: "t", body_html: "b", actions: [{ ...actions[0], effect: { kind: "retry_chief", threadId: "x" } }, actions[1]] });
	assert.notEqual(forged.status, 201);

	await card("secret", "chief", "client");
	await env.cards.actOnCard({ cardId: "secret", actionId: "yes" });
	await card("by-chief");
	await env.cards.actOnCard({ cardId: "by-chief", actionId: "yes", actor: "chief" });
	const said = await env.pool.query<{ id: string }>(
		`INSERT INTO "${env.schema}".chief_messages (thread_id, role, content) VALUES ('default', 'user', 'do it'), ('default', 'chief', 'sure'), ('other', 'user', 'x') RETURNING id::text`,
	);
	const [mine, chiefs, elsewhere] = said.rows.map((r) => r.id);
	const consent = async (ref: string) => (await runner.tools.execute("create_goal", { spec: "s", consent_ref: ref }, ctx)).ok;
	for (const bad of ["the operator said so", "card:refused", "card:secret", "card:by-chief", "card:none", `turn:${chiefs}`, `turn:${elsewhere}`, "turn:1 OR 1=1"]) {
		assert.equal(await consent(bad), false, bad);
	}
	assert.equal(await consent("card:asked"), true);
	assert.equal(await consent(`turn:${mine}`), true);
});
