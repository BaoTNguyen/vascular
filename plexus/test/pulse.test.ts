import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { PulseClient } from "../src/pulse.ts";

function testPool(): pg.Pool {
	return new pg.Pool(
		process.env.VASCULAR_TEST_PG_URL
			? { connectionString: process.env.VASCULAR_TEST_PG_URL }
			: { host: "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test", max: 2 },
	);
}

test("PulseClient writes to Postgres, spools on outage, and drains with zero loss", async () => {
	const schema = `pulse_ts_${process.pid}_${Date.now().toString(36)}`;
	const home = mkdtempSync(join(tmpdir(), "pulse-ts-"));
	const pool = testPool();
	const client = new PulseClient({ pool, schema, home });
	try {
		await client.ensureSchema();
		const runId = "ts-run-1";
		const r1 = await client.emit({
			ts: "2026-12-07T23:05:00+00:00",
			source: "plexus",
			kind: "run.queued",
			id: "22222222-2222-4222-8222-222222222221",
			project: "toy",
			run_id: runId,
		});
		assert.equal(r1, "stored");

		await client.upsertSeat({
			seat_id: "claude-a",
			vendor: "claude-code",
			status: "allowed",
			utilization: 0.1,
			resets_at: null,
			active_runs: 0,
			meta: {},
		});
		const seats = await client.listSeats();
		assert.equal(seats.length, 1);
		assert.equal(seats[0]?.seat_id, "claude-a");

		// Simulate outage via spool-only client writing to same $VASCULAR_HOME spool.
		const offline = new PulseClient({ pool: null, schema, home });
		const r2 = await offline.emit({
			ts: "2026-12-07T23:05:01+00:00",
			source: "plexus",
			kind: "run.parked",
			id: "22222222-2222-4222-8222-222222222222",
			project: "toy",
			run_id: runId,
		});
		assert.equal(r2, "spooled");

		const drained = await client.drainSpool();
		assert.equal(drained, 1);
		assert.equal(await client.drainSpool(), 0);

		const events = await client.queryEventsByRun(runId);
		assert.equal(events.length, 2);
		assert.equal(events[0]?.kind, "run.queued");
		assert.equal(events[1]?.kind, "run.parked");
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await client.close();
		rmSync(home, { recursive: true, force: true });
	}
});
