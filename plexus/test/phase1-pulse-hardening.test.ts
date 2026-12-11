import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import {
	generateWormKeyPair,
	pruneCompletedDurableWorkflows,
	PulseClient,
	verifySignedCheckpointArchive,
	writeSignedCheckpoint,
} from "../src/index.ts";

function testPool(): pg.Pool {
	return new pg.Pool(
		process.env.VASCULAR_TEST_PG_URL
			? { connectionString: process.env.VASCULAR_TEST_PG_URL }
			: { host: "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test", max: 6 },
	);
}

test("Phase 1: per-project hash chains, incremental WORM checkpoints, and whole-project deletion detection", async () => {
	const schema = `p1_chain_${Date.now().toString(36)}`;
	const scratch = mkdtempSync(join(tmpdir(), "vascular-p1-chain-"));
	const pool = testPool();
	const pulse = new PulseClient({ pool, schema, home: join(scratch, "home") });

	try {
		await pulse.ensureSchema();

		// Interleave events across two projects concurrently
		await Promise.all([
			pulse.emit({ ts: "2026-12-10T10:00:01Z", source: "plexus", kind: "run.started", project: "alpha", run_id: "r-a1" }),
			pulse.emit({ ts: "2026-12-10T10:00:02Z", source: "plexus", kind: "run.started", project: "beta", run_id: "r-b1" }),
			pulse.emit({ ts: "2026-12-10T10:00:03Z", source: "plexus", kind: "tool.exec", project: "alpha", run_id: "r-a1" }),
			pulse.emit({ ts: "2026-12-10T10:00:04Z", source: "plexus", kind: "tool.exec", project: "beta", run_id: "r-b1" }),
		]);

		const full = await pulse.verifyHashChain();
		assert.equal(full.ok, true);
		assert.equal(full.checkedRows, 4);
		assert.ok(full.projectHeads.alpha);
		assert.ok(full.projectHeads.beta);

		// Seal v2 WORM checkpoint with project_heads manifest
		const { publicKey, privateKey } = generateWormKeyPair();
		const wormPath = join(scratch, "checkpoints.ndjson");
		const cp1 = await writeSignedCheckpoint({ pulse, privateKey, archivePath: wormPath, sealReadOnly: true });
		assert.equal(cp1.version, 2);
		assert.ok(cp1.project_heads?.alpha);
		assert.ok(cp1.project_heads?.beta);

		// Emit 2 more events and verify INCREMENTALLY from cp1 (checks only 2 rows, not 6)
		await pulse.emit({ ts: "2026-12-10T10:00:05Z", source: "plexus", kind: "run.completed", project: "alpha", run_id: "r-a1" });
		await pulse.emit({ ts: "2026-12-10T10:00:06Z", source: "plexus", kind: "run.completed", project: "beta", run_id: "r-b1" });

		const seedHeads: Record<string, string> = {};
		for (const [k, v] of Object.entries(cp1.project_heads ?? {})) {
			seedHeads[k] = v.event_hash;
		}
		const inc = await pulse.verifyHashChain({ afterId: cp1.max_id, projectHeads: seedHeads });
		assert.equal(inc.ok, true);
		assert.equal(inc.checkedRows, 2);

		const cp2 = await writeSignedCheckpoint({
			pulse,
			privateKey,
			archivePath: wormPath,
			sealReadOnly: true,
			previousCheckpoint: {
				max_id: cp1.max_id,
				project_heads: seedHeads,
				project_head_records: cp1.project_heads,
			},
		});
		assert.equal(cp2.max_id, 6);

		const wormOk = await verifySignedCheckpointArchive({ archivePath: wormPath, publicKey, pulse });
		assert.equal(wormOk.ok, true);
		assert.equal(wormOk.checkpointsChecked, 2);

		// Simulate attacker deleting an ENTIRE project's chain ('beta') — WORM manifest must catch it
		await pool.query(`ALTER TABLE "${schema}".events DISABLE TRIGGER events_no_mutate`);
		await pool.query(`DELETE FROM "${schema}".events WHERE project = 'beta'`);
		await pool.query(`ALTER TABLE "${schema}".events ENABLE TRIGGER events_no_mutate`);

		const wormAfterDelete = await verifySignedCheckpointArchive({ archivePath: wormPath, publicKey, pulse });
		assert.equal(wormAfterDelete.ok, false);
		assert.match(wormAfterDelete.reason ?? "", /truncated|deleted/i);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("Phase 1: partitioned pulse.events enforces child immutability, grace window, and clean DETACH PARTITION", async () => {
	const schema = `p1_part_${Date.now().toString(36)}`;
	const scratch = mkdtempSync(join(tmpdir(), "vascular-p1-part-"));
	const pool = testPool();
	const pulse = new PulseClient({ pool, schema, home: join(scratch, "home"), partitionedEvents: true });

	try {
		await pulse.ensureSchema();

		// Create a partition covering "now" so inserted events land inside it
		const now = new Date();
		const startIso = new Date(now.getTime() - 3600_000).toISOString();
		const endIso = new Date(now.getTime() + 3600_000).toISOString();
		const partName = await pulse.ensureEventsPartition({
			name: "events_current",
			startTs: startIso,
			endTs: endIso,
		});

		const dupId = "11111111-1111-4111-8111-111111111111";
		await pulse.emit({
			ts: now.toISOString(),
			source: "plexus",
			kind: "run.queued",
			id: dupId,
			project: "alpha",
			run_id: "r-part-1",
		});
		// Duplicate event_key in same partition is idempotent
		await pulse.emit({
			ts: now.toISOString(),
			source: "plexus",
			kind: "run.queued",
			id: dupId,
			project: "alpha",
			run_id: "r-part-1",
		});

		const parts = await pulse.listEventsPartitions();
		const cur = parts.find((p) => p.partition_name === partName);
		assert.ok(cur, "expected events_current partition");
		assert.equal(cur.row_count, 1);

		// Immutability trigger blocks DELETE on child partition too
		await assert.rejects(
			() => pool.query(`DELETE FROM "${schema}"."${partName}"`),
			/immutable \(append-only\)/,
		);

		// Unarchived partition cannot be detached without force
		await assert.rejects(
			() => pulse.detachEventsPartition(partName),
			/refusing to detach unarchived partition/,
		);

		// Record archive with recent end_ts — grace window (48h) still blocks detach
		await pool.query(
			`INSERT INTO "${schema}".archived_partitions
			 (partition_name, min_id, max_id, start_ts, end_ts, row_count, archive_uri)
			 VALUES ($1, 1, 1, $2, $3, 1, 'file:///tmp/test-iceberg')`,
			[partName, startIso, endIso],
		);
		await assert.rejects(
			() => pulse.detachEventsPartition(partName, { graceWindowHours: 48 }),
			/grace window/,
		);

		// Detach with force=true succeeds and marks detached_at
		const detached = await pulse.detachEventsPartition(partName, { force: true, dropAfterDetach: true });
		assert.equal(detached.detached, true);
		assert.equal(detached.dropped, true);

		const archived = await pulse.listArchivedPartitions();
		assert.equal(archived.length, 1);
		assert.ok(archived[0]!.detached_at !== null);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("Phase 1: pruneCompletedDurableWorkflows prunes old completed journals while keeping active and recent runs", async () => {
	const schema = `p1_dur_${Date.now().toString(36)}`;
	const pool = testPool();

	try {
		await pool.query(`
			CREATE SCHEMA "${schema}";
			CREATE TABLE "${schema}".workflows (
				id TEXT PRIMARY KEY,
				status TEXT NOT NULL,
				updated_at TIMESTAMPTZ NOT NULL
			);
			CREATE TABLE "${schema}".steps (
				step_id SERIAL PRIMARY KEY,
				workflow_id TEXT NOT NULL,
				payload JSONB NOT NULL DEFAULT '{}'::jsonb
			);
		`);

		const oldTs = new Date(Date.now() - 30 * 86_400_000).toISOString();
		const recentTs = new Date(Date.now() - 2 * 86_400_000).toISOString();
		await pool.query(
			`INSERT INTO "${schema}".workflows (id, status, updated_at) VALUES
				('wf-old-done', 'completed', $1),
				('wf-old-active', 'running', $1),
				('wf-recent-done', 'completed', $2)`,
			[oldTs, recentTs],
		);
		await pool.query(
			`INSERT INTO "${schema}".steps (workflow_id) VALUES ('wf-old-done'), ('wf-old-done'), ('wf-old-active'), ('wf-recent-done')`,
		);

		const dry = await pruneCompletedDurableWorkflows(pool, schema, { olderThanDays: 14, dryRun: true });
		assert.equal(dry.prunedWorkflows, 1);

		const res = await pruneCompletedDurableWorkflows(pool, schema, { olderThanDays: 14 });
		assert.equal(res.prunedWorkflows, 1);
		assert.equal(res.prunedTables.steps, 2);

		const remaining = await pool.query<{ id: string }>(`SELECT id FROM "${schema}".workflows ORDER BY id`);
		assert.deepEqual(
			remaining.rows.map((r) => r.id),
			["wf-old-active", "wf-recent-done"],
		);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pool.end();
	}
});
