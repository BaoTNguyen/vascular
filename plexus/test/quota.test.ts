import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { PulseClient } from "../src/pulse.ts";

test("Stage 2.6 enforces seat concurrency quotas atomically and reports usage today", async () => {
	const schema = `pulse_quota_${process.pid}_${Date.now().toString(36)}`;
	const home = mkdtempSync(join(tmpdir(), "plexus-quota-"));
	const pool = new pg.Pool({
		host: "/var/run/postgresql",
		database: process.env.PGDATABASE ?? "vascular_test",
		max: 6,
	});
	const pulse = new PulseClient({ pool, schema, home });
	try {
		await pulse.ensureSchema();
		await pulse.upsertSeat({
			seat_id: "claude-primary",
			vendor: "claude-code",
			status: "ready",
			utilization: 0.25,
			resets_at: null,
			active_runs: 0,
			meta: {},
		});

		// 5 concurrent callers racing for maxConcurrency = 2 -> exactly 2 acquire, 3 park cleanly!
		const results = await Promise.all([
			pulse.acquireSeatSlot("claude-primary", 2),
			pulse.acquireSeatSlot("claude-primary", 2),
			pulse.acquireSeatSlot("claude-primary", 2),
			pulse.acquireSeatSlot("claude-primary", 2),
			pulse.acquireSeatSlot("claude-primary", 2),
		]);
		const acquired = results.filter(Boolean).length;
		assert.equal(acquired, 2);

		await pulse.releaseSeatSlot("claude-primary");
		assert.equal(await pulse.acquireSeatSlot("claude-primary", 2), true);

		await pulse.recordSeatUsage({
			seat_id: "claude-primary",
			run_id: "run-q1",
			project: "vascular",
			tokens_in: 5000,
			tokens_out: 1500,
			cost_usd: 0.42,
		});
		const today = await pulse.seatUsageToday("claude-primary");
		assert.equal(today.length, 1);
		assert.equal(today[0]?.runs_today, 1);
		assert.equal(today[0]?.tokens_in_today, 5000);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(home, { recursive: true, force: true });
	}
});
