import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { PasskeyApprovalStore, startManagerServer } from "../src/manager.ts";
import { PulseClient } from "../src/pulse.ts";

test("Stage 3.7 manager serves Code Health drift trends, liveness stall detection, and passkey approvals", async () => {
	const schema = `pulse_mgr_${process.pid}_${Date.now().toString(36)}`;
	const home = mkdtempSync(join(tmpdir(), "plexus-mgr-"));
	const pool = new pg.Pool({
		host: "/var/run/postgresql",
		database: process.env.PGDATABASE ?? "vascular_test",
		max: 4,
	});
	const pulse = new PulseClient({ pool, schema, home });
	const approvals = new PasskeyApprovalStore();
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	approvals.registerPasskey("operator-phone", publicKey);

	let srv: Awaited<ReturnType<typeof startManagerServer>> | null = null;
	try {
		await pulse.ensureSchema();

		// 1. Seed 4 consecutive quality.snapshot events with rising p90_cognitive -> triggers soft yellow drift badge!
		for (let i = 0; i < 4; i++) {
			await pulse.emit({
				ts: new Date(Date.now() - (4 - i) * 60_000).toISOString(),
				source: "lymph",
				kind: "quality.snapshot",
				project: "vascular",
				payload: {
					summary: {
						worst_cognitive: 15 + i * 5,
						p90_cognitive: 8 + i * 3,
						cognitive_per_ksloc: 80 + i * 25,
						max_nesting: 3,
						worst_log2_npath: 6.5,
						structural_erosion: 0.2 + i * 0.05,
						dead_functions: i,
						top_outliers: [{ file: "crates/a.rs", name: "hot_fn", line: 12, cognitive: 15 + i * 5 }],
					},
				},
			});
		}

		// 2. Seed a stalled running job (> 10 minutes stale).
		await pool.query(
			`INSERT INTO "${schema}".runs (run_id, idempotency_key, project, role, status, manifest_hash, manifest, updated_at)
			 VALUES ('run-stalled-1', 'k/stalled', 'vascular', 'builder', 'running', $1, '{}'::jsonb, NOW() - INTERVAL '15 minutes')`,
			[`sha256:${"a".repeat(64)}`],
		);

		srv = await startManagerServer({ pool, pulse, approvals, stallThresholdMs: 300_000 });

		// Verify Code Health API & HTML panel render non-blocking yellow drift badge.
		const healthRes = await fetch(`${srv.url}/api/code-health/vascular`);
		assert.equal(healthRes.status, 200);
		const health = (await healthRes.json()) as {
			snapshotCount: number;
			driftBadge: { level: string; nonBlocking: boolean; reasons: string[] };
		};
		assert.equal(health.snapshotCount, 4);
		assert.equal(health.driftBadge.level, "yellow");
		assert.equal(health.driftBadge.nonBlocking, true);
		assert.ok(health.driftBadge.reasons.length >= 1);

		const html = await (await fetch(`${srv.url}/legacy?project=vascular`)).text();
		assert.match(html, /data-drift="yellow"/);
		assert.match(html, /<svg/);

		// Verify liveness flags stalled run.
		const live = (await (await fetch(`${srv.url}/api/liveness`)).json()) as {
			runs: { run_id: string; stalled: boolean }[];
		};
		assert.equal(live.runs[0]?.run_id, "run-stalled-1");
		assert.equal(live.runs[0]?.stalled, true);

		// Verify passkey approval challenge-response rejects invalid sig and accepts signed phone passkey!
		const ch = (await (
			await fetch(`${srv.url}/api/approvals/plan-42/challenge`, { method: "POST" })
		).json()) as { challenge: string };

		const badRes = await fetch(`${srv.url}/api/approvals/plan-42/approve`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ user_id: "operator-phone", signature: "invalid" }),
		});
		assert.equal(badRes.status, 403);

		const sig = cryptoSign(null, Buffer.from(`plan-42:${ch.challenge}`, "utf8"), privateKey).toString("base64url");
		const okRes = await fetch(`${srv.url}/api/approvals/plan-42/approve`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ user_id: "operator-phone", signature: sig, project: "vascular" }),
		});
		assert.equal(okRes.status, 200);
		assert.equal(approvals.getApproval("plan-42")?.approvedBy, "operator-phone");
	} finally {
		if (srv) await srv.close();
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(home, { recursive: true, force: true });
	}
});
