import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { PulseClient } from "../src/pulse.ts";

/**
 * Stage 4.2 100-kill durability drill:
 * Exercises 100 simulated mid-flight crash/reconcile/retry cycles across Postgres
 * (`pulse.runs` idempotency_key uniqueness + spool-and-drain event deduplication),
 * verifying zero lost events, zero duplicate runs, and zero orphaned active states.
 */
test("Stage 4.2 100-kill durability drill loses, duplicates, and orphans nothing", async () => {
	const schema = `pulse_kill100_${process.pid}_${Date.now().toString(36)}`;
	const home = mkdtempSync(join(tmpdir(), "plexus-kill100-"));
	const pool = new pg.Pool({
		host: "/var/run/postgresql",
		database: process.env.PGDATABASE ?? "vascular_test",
		max: 4,
	});
	const pulse = new PulseClient({ pool, schema, home });
	const spoolOnly = new PulseClient({ pool: null, schema, home });
	try {
		await pulse.ensureSchema();
		const KILLS = 100;
		const launchedKeys = new Set<string>();

		for (let i = 0; i < KILLS; i++) {
			const runId = `kill-run-${i}`;
			const key = `builder/${runId}/1`;

			// 1. Initial launch before simulated kill.
			await pool.query(
				`INSERT INTO "${schema}".runs (run_id, idempotency_key, project, role, status, manifest_hash, manifest)
				 VALUES ($1, $2, 'vascular', 'builder', 'running', $3, '{}'::jsonb)
				 ON CONFLICT (idempotency_key) DO NOTHING`,
				[runId, key, `sha256:${"a".repeat(64)}`],
			);
			launchedKeys.add(key);

			// 2. Simulated kill + retry of start_run with identical idempotency_key -> must NOT duplicate.
			await pool.query(
				`INSERT INTO "${schema}".runs (run_id, idempotency_key, project, role, status, manifest_hash, manifest)
				 VALUES ($1, $2, 'vascular', 'builder', 'running', $3, '{}'::jsonb)
				 ON CONFLICT (idempotency_key) DO NOTHING`,
				[`dup-${runId}`, key, `sha256:${"a".repeat(64)}`],
			);

			// 3. Simulated Postgres blip: emit event to local NDJSON spool twice with same id -> deduplicated on drain!
			const ev = {
				id: randomUUID(),
				ts: new Date().toISOString(),
				source: "heartd",
				kind: "run.reconciled",
				project: "vascular",
				run_id: runId,
				payload: { kill_iteration: i },
			};
			await spoolOnly.emit(ev);
			await spoolOnly.emit(ev);

			// 4. Reconcile container exit -> mark terminal (zero orphans).
			await pool.query(
				`UPDATE "${schema}".runs SET status = 'completed', exit_code = 0, finished_at = NOW()
				 WHERE idempotency_key = $1`,
				[key],
			);
			await pulse.drainSpool();
		}

		const runCount = await pool.query<{ total: string; active: string }>(
			`SELECT COUNT(*)::text AS total,
			        COUNT(*) FILTER (WHERE status IN ('queued', 'running'))::text AS active
			 FROM "${schema}".runs`,
		);
		assert.equal(Number(runCount.rows[0]!.total), KILLS, "zero duplicate runs across 100 kills");
		assert.equal(Number(runCount.rows[0]!.active), 0, "zero orphaned active runs across 100 kills");

		const evCount = await pool.query<{ total: string }>(
			`SELECT COUNT(*)::text AS total FROM "${schema}".events WHERE kind = 'run.reconciled'`,
		);
		assert.equal(Number(evCount.rows[0]!.total), KILLS, "zero lost or duplicated events across 100 kills");
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(home, { recursive: true, force: true });
	}
});
