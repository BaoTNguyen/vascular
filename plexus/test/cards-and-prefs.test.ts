import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import pg from "pg";
import {
	AnsweredQuestionRefusalError,
	CardService,
	FRAME_BRIDGE_SCRIPT,
	PreferencesService,
	computeInlineScriptCsp,
	decorateCardForDisplay,
	extractHtmlQuestions,
	renderCardFrameHtml,
	resolveEffectiveSeat,
	withTradeoffCharts,
	type RoutingOverrideRow,
} from "../src/cards.ts";

function createTestPool(): { pool: pg.Pool; schema: string } {
	const schema = `cards_test_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
	const pool = new pg.Pool({
		host: "/var/run/postgresql",
		database: process.env.PGDATABASE ?? "vascular_test",
		max: 4,
	});
	return { pool, schema };
}

describe("CardService — emit, auto-Decline, actions, refusal & threads", () => {
	it("emits decision cards with validation and auto-injects synthetic app-decline without mutating stored card", async () => {
		const { pool, schema } = createTestPool();
		const prefs = new PreferencesService(pool, schema);
		const cards = new CardService(pool, schema, prefs);
		try {
			await prefs.ensureSchema();
			await cards.ensureSchema();

			// Reject 1 action
			await assert.rejects(
				() =>
					cards.emitCard({
						project: "vascular",
						author: "chief",
						title: "Invalid 1-action card",
						bodyHtml: "<p>Bad</p>",
						actions: [{ id: "only", label: "Only", default: true }],
					}),
				/2-3 actions/,
			);

			// Reject 0 defaults
			await assert.rejects(
				() =>
					cards.emitCard({
						project: "vascular",
						author: "chief",
						title: "Invalid no-default card",
						bodyHtml: "<p>Bad</p>",
						actions: [
							{ id: "a", label: "Option A" },
							{ id: "b", label: "Option B" },
						],
					}),
				/exactly 1 default/,
			);

			// Emit valid 2-action decision card without explicit decline
			const emitted = await cards.emitCard({
				project: "vascular",
				taskId: "task-1",
				author: "chief",
				title: "Choose queue backend",
				bodyHtml: "<p>Pick a queue backend for background jobs.</p>",
				actions: [
					{ id: "pg", label: "Postgres SKIP LOCKED", default: true, promoteAdr: true },
					{ id: "redis", label: "Redis Streams" },
				],
			});

			assert.equal(emitted.presentation, "decision");
			assert.equal(emitted.actions_json.length, 2, "stored actions_json must remain unmutated");
			assert.equal(emitted.displayActions.length, 3, "displayActions must include synthetic app-decline");
			assert.deepEqual(emitted.displayActions[2], {
				id: "app-decline",
				label: "Decline",
				declines: true,
			});

			// Verify stored card has no app-decline and has an offer observation
			const thread = await cards.getCardWithThread(emitted.card_id);
			assert.ok(thread);
			assert.equal(thread.card.actions_json.length, 2);
			assert.equal(thread.observations.length, 1);
			assert.equal(thread.observations[0]?.kind, "offer");

			// Card with explicit declines: true should NOT get a second decline action
			const withExplicitDecline = await cards.emitCard({
				project: "vascular",
				author: "worker",
				title: "Approve migration",
				bodyHtml: "<p>Run migration?</p>",
				actions: [
					{ id: "run", label: "Run", default: true },
					{ id: "skip", label: "Skip", declines: true },
				],
			});
			assert.equal(withExplicitDecline.displayActions.length, 2);

			// Note card (0 actions)
			const note = await cards.emitCard({
				project: "vascular",
				author: "host",
				title: "FYI build green",
				bodyHtml: "<p>All green.</p>",
				actions: [],
			});
			assert.equal(note.presentation, "note");
			assert.equal(note.displayActions.length, 0);

			// Display fidelity check rejects wrong offerId
			await assert.rejects(
				() =>
					cards.actOnCard({
						cardId: emitted.card_id,
						actionId: "pg",
						offerId: "offer_wrong",
					}),
				/Display fidelity mismatch/,
			);

			// Act on decision card with promoteAdr
			const acted = await cards.actOnCard({
				cardId: emitted.card_id,
				actionId: "pg",
				offerId: emitted.offer_id,
				replyText: "Stick with Postgres to avoid extra infra.",
			});
			assert.equal(acted.card.status, "resolved");
			assert.equal(acted.card.resolution_json?.actionId, "pg");
			assert.equal(acted.card.resolution_json?.declined, false);
			assert.ok(acted.promotedAdr?.direction);
			assert.equal(acted.promotedAdr?.direction?.source_card_id, emitted.card_id);

			// Act with synthetic app-decline on another card
			const dec2 = await cards.emitCard({
				project: "vascular",
				author: "chief",
				title: "Add telemetry?",
				bodyHtml: "<p>Enable telemetry?</p>",
				actions: [
					{ id: "yes", label: "Enable", default: true },
					{ id: "lite", label: "Errors only" },
				],
			});
			const declined = await cards.actOnCard({
				cardId: dec2.card_id,
				actionId: "app-decline",
			});
			assert.equal(declined.card.status, "resolved");
			assert.equal(declined.card.resolution_json?.declined, true);

			// ADR history includes resolved decision cards + standing directions in chronological order
			const history = await cards.listAdrHistory("vascular");
			assert.ok(history.some((h) => h.kind === "card_decision" && h.id === emitted.card_id));
			assert.ok(history.some((h) => h.kind === "standing_direction" && h.sourceCardId === emitted.card_id));
			for (let i = 1; i < history.length; i += 1) {
				assert.ok(
					Date.parse(history[i - 1]!.decidedAt) <= Date.parse(history[i]!.decidedAt),
					"ADR history must be chronologically ordered",
				);
			}
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
			await pool.end();
		}
	});

	it("enforces answeredQuestionRefusal for answered and declined questions, with asksAgain bypass", async () => {
		const { pool, schema } = createTestPool();
		const cards = new CardService(pool, schema);
		try {
			await cards.ensureSchema();

			const qHtml1 = `
				<p>Choose auth mode:</p>
				<label><input type="radio" name="auth_mode" value="jwt"> JWT</label>
				<label><input type="radio" name="auth_mode" value="session"> Session</label>
			`;
			// Same options in reversed order — sorted signature must still match!
			const qHtml1Reordered = `
				<p>Confirm auth mode:</p>
				<label><input type="radio" name="auth_mode" value="session"> Session</label>
				<label><input type="radio" name="auth_mode" value="jwt"> JWT</label>
			`;

			const card1 = await cards.emitCard({
				project: "vascular",
				taskId: "task-auth",
				author: "chief",
				title: "Auth mode",
				bodyHtml: qHtml1,
				actions: [
					{ id: "confirm", label: "Confirm", default: true },
					{ id: "defer", label: "Defer" },
				],
			});

			await cards.actOnCard({
				cardId: card1.card_id,
				actionId: "confirm",
				formAnswers: { auth_mode: "jwt" },
			});

			// Re-asking the same question on the same task must be refused
			await assert.rejects(
				() =>
					cards.emitCard({
						project: "vascular",
						taskId: "task-auth",
						author: "chief",
						title: "Auth mode again",
						bodyHtml: qHtml1Reordered,
						actions: [
							{ id: "confirm", label: "Confirm", default: true },
							{ id: "defer", label: "Defer" },
						],
					}),
				(err: unknown) => {
					assert.ok(err instanceof AnsweredQuestionRefusalError);
					assert.equal(err.code, "answeredQuestionRefusal");
					assert.equal(err.questionName, "auth_mode");
					assert.equal(err.priorCardId, card1.card_id);
					return true;
				},
			);

			// Providing asksAgain bypasses refusal and logs it in offer observation
			const bypassed = await cards.emitCard({
				project: "vascular",
				taskId: "task-auth",
				author: "chief",
				title: "Auth mode revisited",
				bodyHtml: qHtml1Reordered,
				actions: [
					{ id: "confirm", label: "Confirm", default: true },
					{ id: "defer", label: "Defer" },
				],
				asksAgain: { cardId: card1.card_id, why: "SSO requirement changed" },
			});
			const bypassedThread = await cards.getCardWithThread(bypassed.card_id);
			assert.deepEqual(bypassedThread?.observations[0]?.payload_json.asksAgain, {
				cardId: card1.card_id,
				why: "SSO requirement changed",
			});

			// Also verify refusal when a select question was declined on same goal_id
			const selectHtml = `<select name="region"><option value="us">US</option><option value="eu">EU</option></select>`;
			const card2 = await cards.emitCard({
				project: "vascular",
				goalId: "goal-deploy",
				author: "chief",
				title: "Deploy region",
				bodyHtml: selectHtml,
				actions: [
					{ id: "go", label: "Deploy", default: true },
					{ id: "hold", label: "Hold" },
				],
			});
			await cards.actOnCard({
				cardId: card2.card_id,
				actionId: "app-decline",
			});
			await assert.rejects(
				() =>
					cards.emitCard({
						project: "vascular",
						goalId: "goal-deploy",
						author: "chief",
						title: "Deploy region retry",
						bodyHtml: selectHtml,
						actions: [
							{ id: "go", label: "Deploy", default: true },
							{ id: "hold", label: "Hold" },
						],
					}),
				AnsweredQuestionRefusalError,
			);
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
			await pool.end();
		}
	});

	it("supports thread replies, awaiting stamp, in-place revision, put-off, and settles", async () => {
		const { pool, schema } = createTestPool();
		const cards = new CardService(pool, schema);
		try {
			await cards.ensureSchema();

			const card = await cards.emitCard({
				project: "vascular",
				author: "chief",
				title: "API versioning strategy",
				bodyHtml: "<p>Header vs URL prefix?</p>",
				actions: [
					{ id: "url", label: "/v1 prefix", default: true },
					{ id: "header", label: "Accept header" },
				],
			});

			// Manager asks a question -> awaiting = 'answer'
			const r1 = await cards.replyToCard({
				cardId: card.card_id,
				author: "manager",
				body: "Does CDN cache vary cleanly on Accept header?",
			});
			assert.equal(r1.card.awaiting, "answer");
			assert.equal(r1.message.author, "manager");

			// Chief revises card in place -> new offer_id, revision observation, clears awaiting
			const r2 = await cards.replyToCard({
				cardId: card.card_id,
				author: "chief",
				body: "Updated with CDN cache analysis.",
				answersMessageId: r1.message.id,
				revisedCard: {
					bodyHtml: "<p>Header vs URL prefix? URL prefix caches cleanly without Vary pitfalls.</p>",
				},
			});
			assert.equal(r2.card.awaiting, null);
			assert.notEqual(r2.card.offer_id, card.offer_id);
			assert.notEqual(r2.card.offer_sha, card.offer_sha);

			// Put off card
			const putOff = await cards.actOnCard({
				cardId: card.card_id,
				putOffUntil: { kind: "date", value: "2099-01-15" },
				replyText: "Revisit after v1 freeze",
			});
			assert.equal(putOff.card.status, "put_off");
			assert.deepEqual(putOff.card.put_off_json, { kind: "date", value: "2099-01-15" });

			// Manager settles card via free-text reply
			const settled = await cards.replyToCard({
				cardId: card.card_id,
				author: "manager",
				body: "Use /v1 prefix everywhere, settled.",
				settles: true,
			});
			assert.equal(settled.card.status, "resolved");
			assert.equal(settled.card.resolution_json?.settled, true);
			assert.equal(settled.card.resolution_json?.replyText, "Use /v1 prefix everywhere, settled.");

			const full = await cards.getCardWithThread(card.card_id);
			assert.ok(full);
			assert.equal(full.messages.length, 4);
			assert.deepEqual(
				full.observations.map((o) => o.kind),
				["offer", "revision", "put_off", "action"],
			);
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
			await pool.end();
		}
	});
});

describe("Cards that change, wait and end", () => {
	it("revises in place, keeps history, comes back when put off, and retires with its goal", async () => {
		const { pool, schema } = createTestPool();
		const cards = new CardService(pool, schema);
		const ask = { project: "p", author: "chief" as const, title: "Which?", bodyHtml: "<p>1</p>" };
		try {
			await cards.ensureSchema();
			await pool.query(`CREATE TABLE "${schema}".goals (goal_id TEXT, status TEXT, updated_at TIMESTAMPTZ)`);
			const first = await cards.emitCard({ ...ask, cardId: "c1", goalId: "g1" });
			const same = await cards.emitCard({ ...ask, cardId: "c1", goalId: "g1" });
			assert.equal(same.offer_id, first.offer_id);
			const second = await cards.emitCard({ ...ask, cardId: "c1", bodyHtml: "<p>2</p>", whatChanged: "cheaper option" });
			assert.notEqual(second.offer_id, first.offer_id);
			assert.deepEqual([second.what_changed, second.goal_id, second.created_at], ["cheaper option", "g1", first.created_at]);
			const kept = (await cards.getCardWithThread("c1"))!.observations.at(-1)!;
			assert.deepEqual([kept.kind, (kept.payload_json.previous as { body_html: string }).body_html], ["revision", "<p>1</p>"]);
			await assert.rejects(cards.emitCard({ ...ask, cardId: "c1", author: "worker" }), /only its author/);
			await assert.rejects(cards.emitCard({ ...ask, actions: [
				{ id: "a", label: "A", default: true, effect: { kind: "retry_chief", threadId: "t" } }, { id: "b", label: "B" }] }), /Only Plexus/);

			await assert.rejects(cards.actOnCard({ cardId: "c1", putOffUntil: { kind: "date", value: "2020-01-01" } }), /passed/);
			await assert.rejects(cards.actOnCard({ cardId: "c1", putOffUntil: { kind: "date", value: "soon" } }), /put off until/);
			await cards.actOnCard({ cardId: "c1", putOffUntil: { kind: "date", value: new Date(Date.now() + 400).toISOString() } });
			assert.equal((await cards.tidy()).returned, 0);
			await new Promise((r) => setTimeout(r, 450));
			assert.equal((await cards.tidy()).returned, 1);
			await cards.actOnCard({ cardId: "c1", putOffUntil: { kind: "word" } });
			assert.equal((await cards.tidy()).returned, 0);
			assert.equal((await cards.bringBack("c1"))?.status, "open");

			await pool.query(`INSERT INTO "${schema}".goals VALUES ('g1', 'failed', now())`);
			assert.equal((await cards.tidy()).retired, 0);
			await pool.query(`UPDATE "${schema}".goals SET status = 'completed'`);
			assert.equal((await cards.tidy()).retired, 1);
			await assert.rejects(cards.emitCard({ ...ask, cardId: "c1", bodyHtml: "<p>3</p>" }), /already withdrawn/);
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
			await pool.end();
		}
	});
});

describe("HTML transforms & sandboxed frame renderer", () => {
	it("extractHtmlQuestions normalizes radio, checkbox, and select questions", () => {
		const qs = extractHtmlQuestions(`
			<input type="radio" name="db" value="sqlite">
			<input type="radio" name="db" value="postgres">
			<input type="checkbox" name="features" value="fts">
			<input type="checkbox" name="features" value="vector">
			<select name="env"><option value="prod">Prod</option><option value="staging">Staging</option></select>
		`);
		assert.deepEqual(qs, [
			{ name: "db", options: ["postgres", "sqlite"] },
			{ name: "env", options: ["prod", "staging"] },
			{ name: "features", options: ["fts", "vector"] },
		]);
	});

	it("withTradeoffCharts converts 2-axis table to 2D plane and 3-axis table to mini-radar grid with folded details", () => {
		const twoAxisTable = `
			<table data-inf-tradeoff>
				<thead><tr><th>Option</th><th>Speed</th><th>Safety</th></tr></thead>
				<tbody>
					<tr data-inf-option="fast"><td>Fast Path</td><td data-inf-level="high">High</td><td data-inf-level="low">Low</td></tr>
					<tr data-inf-option="safe"><td>Safe Path</td><td data-inf-level="medium">Med</td><td data-inf-level="high">High</td></tr>
				</tbody>
			</table>
		`;
		const twoAxisOut = withTradeoffCharts(twoAxisTable);
		assert.ok(twoAxisOut.includes('data-inf-chart="tradeoff-2d"'));
		assert.ok(twoAxisOut.includes('data-inf-option="fast"'));
		assert.ok(twoAxisOut.includes('data-inf-option="safe"'));
		assert.ok(twoAxisOut.includes("<details"));
		assert.ok(twoAxisOut.includes("<table data-inf-tradeoff>"));

		const threeAxisTable = `
			<table data-inf-tradeoff>
				<thead><tr><th>Option</th><th>Speed</th><th>Safety</th><th>Cost</th></tr></thead>
				<tbody>
					<tr data-inf-option="opt_a"><td>Alpha</td><td data-inf-level="high">H</td><td data-inf-level="medium">M</td><td data-inf-level="low">L</td></tr>
					<tr data-inf-option="opt_b"><td>Beta</td><td data-inf-level="low">L</td><td data-inf-level="high">H</td><td data-inf-level="high">H</td></tr>
				</tbody>
			</table>
		`;
		const threeAxisOut = withTradeoffCharts(threeAxisTable);
		assert.ok(threeAxisOut.includes('data-inf-chart="tradeoff-radar"'));
		assert.ok(threeAxisOut.includes('data-inf-option="opt_a"'));
		assert.ok(threeAxisOut.includes('data-inf-option="opt_b"'));
		assert.ok(threeAxisOut.includes("<details"));
		assert.ok(threeAxisOut.includes("<polygon"));
	});

	it("renderCardFrameHtml builds standalone HTML with theme, bridge script, and SHA-256 pinned CSP", () => {
		const { html, csp } = renderCardFrameHtml(
			{
				card_id: "card_42",
				title: "Tradeoff Frame",
				offer_id: "offer_abc",
				body_html: `<p>Hello</p><script>console.log("card-script");</script>`,
			},
			{ theme: "day" },
		);

		assert.ok(html.includes('data-theme="day"'));
		assert.ok(html.includes('data-card-id="card_42"'));
		assert.ok(html.includes('data-offer-id="offer_abc"'));
		assert.ok(html.includes("ResizeObserver"));
		assert.ok(html.includes("data-inf-write-in"));
		assert.ok(html.includes("data-inf-copy"));
		assert.ok(html.includes("data-inf-compare"));
		assert.ok(html.includes("data-inf-draft"));
		assert.ok(html.includes("window.inf"));

		const expectedCardHash = createHash("sha256")
			.update('console.log("card-script");', "utf8")
			.digest("base64");
		const expectedBridgeHash = createHash("sha256")
			.update(FRAME_BRIDGE_SCRIPT, "utf8")
			.digest("base64");

		assert.equal(
			csp,
			`default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'sha256-${expectedCardHash}' 'sha256-${expectedBridgeHash}'`,
		);
		assert.equal(computeInlineScriptCsp(html), csp);
	});

	it("decorateCardForDisplay does not mutate input card", () => {
		const rawCard = {
			card_id: "c1",
			task_id: null,
			goal_id: null,
			project: "vascular",
			author: "chief" as const,
			title: "Test",
			body_html: "<p>hi</p>",
			actions_json: [
				{ id: "a", label: "A", default: true },
				{ id: "b", label: "B" },
			],
			evidence_json: [],
			data_files_json: {},
			offer_id: "o1",
			offer_sha: "sha",
			awaiting: null,
			status: "open" as const,
			put_off_json: null,
			resolution_json: null,
			what_changed: null,
			created_at: new Date().toISOString(),
			updated_at: new Date().toISOString(),
			resolved_at: null,
		};
		const decorated = decorateCardForDisplay(rawCard);
		assert.equal(rawCard.actions_json.length, 2);
		assert.equal(decorated.displayActions.length, 3);
		assert.equal(decorated.displayActions[2]?.id, "app-decline");
	});
});

describe("PreferencesService — routing override scopes, precedence & task retirement", () => {
	it("resolves effective seat across all 4 scopes in strict precedence order", () => {
		const now = Date.parse("2026-12-29T12:00:00Z");
		const base = {
			reason: null,
			active: true,
			created_at: "2026-12-29T10:00:00Z",
		};
		const overrides: RoutingOverrideRow[] = [
			{
				...base,
				id: 1,
				scope: "permanent",
				project: null,
				task_id: null,
				role_or_tier: "builder",
				seat_id: "seat-perm-global",
				expires_at: null,
				until_task_id: null,
			},
			{
				...base,
				id: 2,
				scope: "permanent",
				project: "vascular",
				task_id: null,
				role_or_tier: "builder",
				seat_id: "seat-perm-project",
				expires_at: null,
				until_task_id: null,
			},
			{
				...base,
				id: 3,
				scope: "until_task",
				project: "vascular",
				task_id: null,
				role_or_tier: "builder",
				seat_id: "seat-until-task",
				expires_at: null,
				until_task_id: "task-99",
			},
			{
				...base,
				id: 4,
				scope: "until_reset",
				project: "vascular",
				task_id: null,
				role_or_tier: "builder",
				seat_id: "seat-until-reset-active",
				expires_at: "2026-12-29T13:00:00Z",
				until_task_id: null,
			},
			{
				...base,
				id: 5,
				scope: "until_reset",
				project: "vascular",
				task_id: null,
				role_or_tier: "builder",
				seat_id: "seat-until-reset-expired",
				expires_at: "2026-12-29T11:00:00Z",
				until_task_id: null,
			},
			{
				...base,
				id: 6,
				scope: "task",
				project: "vascular",
				task_id: "task-42",
				role_or_tier: "builder",
				seat_id: "seat-task-r0",
				expires_at: null,
				until_task_id: null,
			},
		];

		// 1. task wins over everything
		const rTask = resolveEffectiveSeat({
			taskId: "task-42",
			project: "vascular",
			roleOrTier: "builder",
			defaultSeat: "seat-default",
			overrides,
			now,
		});
		assert.equal(rTask.seatId, "seat-task-r0");
		assert.equal(rTask.source, "task");

		// 2. until_reset (unexpired) wins when task doesn't match
		const rReset = resolveEffectiveSeat({
			taskId: "task-other",
			project: "vascular",
			roleOrTier: "builder",
			defaultSeat: "seat-default",
			overrides,
			now,
		});
		assert.equal(rReset.seatId, "seat-until-reset-active");
		assert.equal(rReset.source, "until_reset");

		// 3. until_task wins once until_reset expires
		const rUntilTask = resolveEffectiveSeat({
			taskId: "task-other",
			project: "vascular",
			roleOrTier: "builder",
			defaultSeat: "seat-default",
			overrides,
			now: Date.parse("2026-12-29T14:00:00Z"),
		});
		assert.equal(rUntilTask.seatId, "seat-until-task");
		assert.equal(rUntilTask.source, "until_task");

		// 4. permanent project-specific wins over global
		const rPermProj = resolveEffectiveSeat({
			project: "vascular",
			roleOrTier: "builder",
			defaultSeat: "seat-default",
			overrides: overrides.filter((o) => o.scope === "permanent"),
			now,
		});
		assert.equal(rPermProj.seatId, "seat-perm-project");
		assert.equal(rPermProj.source, "permanent");

		// 5. permanent global applies for another project
		const rPermGlobal = resolveEffectiveSeat({
			project: "other-proj",
			roleOrTier: "builder",
			defaultSeat: "seat-default",
			overrides: overrides.filter((o) => o.scope === "permanent"),
			now,
		});
		assert.equal(rPermGlobal.seatId, "seat-perm-global");
		assert.equal(rPermGlobal.source, "permanent");

		// 6. defaultSeat when no override matches
		const rDefault = resolveEffectiveSeat({
			project: "other-proj",
			roleOrTier: "reviewer",
			defaultSeat: "seat-default",
			overrides,
			now,
		});
		assert.equal(rDefault.seatId, "seat-default");
		assert.equal(rDefault.source, "default");
	});

	it("persists overrides & directions, filters expired, supersedes atomically, and retires on task close", async () => {
		const { pool, schema } = createTestPool();
		const prefs = new PreferencesService(pool, schema);
		try {
			await prefs.ensureSchema();

			// Expired until_reset should be excluded from listActiveOverrides
			await prefs.setRoutingOverride({
				scope: "until_reset",
				project: "vascular",
				roleOrTier: "all",
				seatId: "seat-expired",
				expiresAt: new Date(Date.now() - 60_000),
			});

			const ovUntilTask = await prefs.setRoutingOverride({
				scope: "until_task",
				project: "vascular",
				roleOrTier: "builder",
				seatId: "seat-temp-builder",
				untilTaskId: "task-close-me",
				reason: "Pin seat until migration task finishes",
			});

			const ovPerm = await prefs.setRoutingOverride({
				scope: "permanent",
				project: "vascular",
				roleOrTier: "chief",
				seatId: "seat-chief-pro",
			});

			const activeBefore = await prefs.listActiveOverrides({ project: "vascular" });
			assert.equal(activeBefore.length, 2);
			assert.ok(activeBefore.every((o) => o.seat_id !== "seat-expired"));

			// Standing directions + supersede
			const dir1 = await prefs.setStandingDirection({
				scope: "project",
				project: "vascular",
				title: "Prefer small PRs",
				body: "Keep PRs under 300 lines.",
			});
			const dir2 = await prefs.setStandingDirection({
				scope: "project",
				project: "vascular",
				title: "Prefer small focused PRs",
				body: "Keep PRs under 200 lines.",
				supersedesId: dir1.id,
			});
			const dirTemp = await prefs.setStandingDirection({
				scope: "project",
				project: "vascular",
				title: "Freeze schema changes",
				body: "Hold schema changes until task-close-me lands.",
				untilTaskId: "task-close-me",
			});

			const dirsBefore = await prefs.listActiveDirections("vascular");
			assert.deepEqual(
				dirsBefore.map((d) => d.id),
				[dir2.id, dirTemp.id],
				"superseded direction must be deactivated atomically",
			);

			// Retire for closed task -> auto-deactivates until_task override & until_task_id direction
			const retired = await prefs.retireForClosedTask("task-close-me");
			assert.equal(retired.retiredOverrides, 1);
			assert.equal(retired.retiredDirections, 1);

			const activeAfter = await prefs.listActiveOverrides({ project: "vascular" });
			assert.deepEqual(
				activeAfter.map((o) => o.id),
				[ovPerm.id],
			);
			assert.ok(!activeAfter.some((o) => o.id === ovUntilTask.id));

			const dirsAfter = await prefs.listActiveDirections("vascular");
			assert.deepEqual(
				dirsAfter.map((d) => d.id),
				[dir2.id],
			);

			// Revoke remaining override
			assert.equal(await prefs.revokeRoutingOverride(ovPerm.id), true);
			assert.equal(await prefs.revokeRoutingOverride(ovPerm.id), false);
			assert.deepEqual(await prefs.listActiveOverrides({ project: "vascular" }), []);
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
			await pool.end();
		}
	});
});
