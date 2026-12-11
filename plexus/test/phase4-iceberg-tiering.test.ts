import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import {
	archiveColdPartition,
	exportPulseEventsToOtlpJsonl,
	generateWormKeyPair,
	LocalIcebergWarehouse,
	PulseClient,
	queryUnifiedPulseEvents,
} from "../src/index.ts";

function testPool(): pg.Pool {
	return new pg.Pool(
		process.env.VASCULAR_TEST_PG_URL
			? { connectionString: process.env.VASCULAR_TEST_PG_URL }
			: { host: "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test", max: 6 },
	);
}

test("Phase 4: Iceberg v2 cold tiering, crash-safe hot+cold dedup, partition detach, and cold->OTLP export", async () => {
	const schema = `p4_ice_${Date.now().toString(36)}`;
	const scratch = mkdtempSync(join(tmpdir(), "vascular-p4-iceberg-"));
	const pool = testPool();
	const pulse = new PulseClient({ pool, schema, home: join(scratch, "home"), partitionedEvents: true });
	const warehouse = new LocalIcebergWarehouse({ warehouseRoot: join(scratch, "warehouse"), namespace: "pulse", table: "events" });

	try {
		await pulse.ensureSchema();

		// Create current partition covering "now"
		const now = Date.now();
		const partName = await pulse.ensureEventsPartition({
			name: "events_cold_window",
			startTs: new Date(now - 3600_000).toISOString(),
			endTs: new Date(now + 3600_000).toISOString(),
		});

		// Emit multi-project events with promoted analytical fields
		await pulse.emit({
			ts: "2026-12-01T10:00:00Z",
			source: "plexus",
			kind: "run.completed",
			project: "alpha",
			run_id: "r-alpha-1",
			payload: { seat_id: "codex-primary", model: "gpt-6.2-sol", tokens_in: 1000, tokens_out: 300, cost_usd: 0.015 },
		});
		await pulse.emit({
			ts: "2026-12-01T11:00:00Z",
			source: "plexus",
			kind: "run.completed",
			project: "beta",
			run_id: "r-beta-1",
			payload: { seat_id: "claude-primary", model: "claude-sonnet-5-5", tokens_in: 2000, tokens_out: 500, cost_usd: 0.04 },
		});
		await pulse.emit({
			ts: "2026-12-02T09:00:00Z",
			source: "plexus",
			kind: "tool.exec",
			project: "alpha",
			run_id: "r-alpha-2",
			payload: { duration_us: 15000, ok: true },
		});

		// Step 1: Archive to Iceberg + seal Ed25519 WORM checkpoint WITHOUT detaching yet (simulates crash before DETACH)
		const { privateKey } = generateWormKeyPair();
		const wormPath = join(scratch, "worm.ndjson");
		const arch1 = await archiveColdPartition({
			pulse,
			warehouse,
			partitionName: partName,
			wormPrivateKey: privateKey,
			wormArchivePath: wormPath,
			detach: false,
		});
		assert.equal(arch1.status, "archived");
		assert.equal(arch1.rowCount, 3);
		assert.ok(arch1.snapshotId);
		assert.equal(arch1.detached, false);

		// Verify Iceberg v2 metadata exists on local disk (zero AWS)
		const meta = warehouse.readCurrentMetadata();
		assert.ok(meta);
		assert.equal(meta["format-version"], 2);
		assert.equal(meta.snapshots.length, 1);
		assert.ok(meta.snapshots[0]!.summary["vascular.worm_signature"]);

		// Step 2: Crash-safe unified query MUST deduplicate overlapping hot+cold rows (zero double-counting!)
		const overlapQuery = await queryUnifiedPulseEvents({ pulse, warehouse });
		assert.equal(overlapQuery.rows.length, 3, "must not double-count rows when partition is archived but not yet detached");
		assert.equal(overlapQuery.stats.coldRows, 3);
		assert.equal(overlapQuery.stats.dedupedHotRows, 3);
		assert.equal(overlapQuery.stats.hotRows, 0);

		// Step 3: Idempotent re-run finishes DETACH + DROP so Postgres shrinks
		const arch2 = await archiveColdPartition({
			pulse,
			warehouse,
			partitionName: partName,
			detach: true,
			forceDetach: true,
			dropAfterDetach: true,
		});
		assert.equal(arch2.status, "already_archived");
		assert.equal(arch2.detached, true);

		// Emit a brand-new hot event (lands in events_default)
		await pulse.emit({
			ts: "2026-12-10T10:00:00Z",
			source: "plexus",
			kind: "run.completed",
			project: "alpha",
			run_id: "r-alpha-hot",
			payload: { seat_id: "agy-neon", model: "gemini-4-neon-high", tokens_in: 500, tokens_out: 100, cost_usd: 0.005 },
		});

		// Unified query returns 3 cold (Iceberg) + 1 hot (Postgres) = 4 total
		const allUnified = await queryUnifiedPulseEvents({ pulse, warehouse });
		assert.equal(allUnified.rows.length, 4);
		assert.equal(allUnified.stats.coldRows, 3);
		assert.equal(allUnified.stats.hotRows, 1);

		// Project-scoped + leak-free asOfTs query prunes cold partitions accurately
		const alphaAsOfDec1 = await queryUnifiedPulseEvents({
			pulse,
			warehouse,
			project: "alpha",
			asOfTs: "2026-12-01T23:59:59Z",
		});
		assert.equal(alphaAsOfDec1.rows.length, 1);
		assert.equal(alphaAsOfDec1.rows[0]!.run_id, "r-alpha-1");
		assert.equal(alphaAsOfDec1.rows[0]!.seat_id, "codex-primary");
		assert.equal(alphaAsOfDec1.rows[0]!.tokens_in, 1000);

		// Step 4: Export historical cold+hot unified window straight to OTLP JSONL
		const otlpOut = join(scratch, "historical-export.otlp.jsonl");
		const otlpRes = exportPulseEventsToOtlpJsonl(
			allUnified.rows.map((r) => r.envelope),
			otlpOut,
		);
		assert.equal(otlpRes.exportedCount, 4);
		assert.ok(existsSync(otlpOut));
		const lines = readFileSync(otlpOut, "utf8").trim().split("\n");
		assert.equal(lines.length, 4);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(scratch, { recursive: true, force: true });
	}
});
