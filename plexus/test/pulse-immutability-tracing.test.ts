import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import pg from "pg";
import {
	generateWormKeyPair,
	PasskeyApprovalStore,
	PulseClient,
	pulseLeastPrivilegeRoleDdl,
	startManagerServer,
	TraceTimer,
	verifySignedCheckpointArchive,
	writeSignedCheckpoint,
} from "../src/index.ts";

test("Part 1: monotonic nested spans, ring-buffer micro-batcher, and Perfetto Chrome Trace export", async () => {
	const schema = `p_trace_${Date.now().toString(36)}`;
	const scratch = mkdtempSync(join(tmpdir(), "vascular-trace-"));
	const pool = new pg.Pool({ host: "/var/run/postgresql", database: "vascular_test", max: 6 });
	const pulse = new PulseClient({
		pool,
		schema,
		home: join(scratch, "home"),
		flushIntervalMs: 10,
		batchSize: 32,
	});

	try {
		await pulse.ensureSchema();
		const runId = "run-flame-1";
		const timer = new TraceTimer({ pulse, project: "vascular", runId });

		const enqueueStart = process.hrtime.bigint();
		const goal = timer.startSpan("goal.span", null, { goal_id: "g1" });
		const m1 = timer.startSpan("milestone.span", goal.spanId, { milestone_id: "M1" });
		const att = timer.startSpan("attempt.span", m1.spanId, { attempt: 1 });
		for (const stage of [
			"seat.queue_wait",
			"sandbox.boot",
			"arteries.retrieve",
			"model.ttft",
			"model.decode",
			"tool.exec",
			"lymph.verify",
			"land.rebase",
		]) {
			const s = timer.startSpan(stage, att.spanId, { stage });
			s.end({ ok: true });
		}
		// Burst 60 additional buffered tool spans to exercise multi-row micro-batching
		for (let i = 0; i < 60; i++) {
			const s = timer.startSpan("tool.exec", att.spanId, { step: i });
			s.end({ step: i });
		}
		att.end({ ok: true });
		m1.end({ ok: true });
		goal.end({ ok: true });
		const enqueueUs = Number((process.hrtime.bigint() - enqueueStart) / 1000n);
		// Enqueuing 71 spans must remain off the Postgres hot path (well under 50ms total)
		assert.ok(enqueueUs < 50_000, `expected fast non-blocking enqueue, got ${enqueueUs}us`);

		await pulse.flush();
		const stats = pulse.getFlushStats();
		assert.ok(stats.batchesFlushed >= 1, "expected at least one micro-batch flush");
		assert.equal(stats.eventsFlushed, 71);
		assert.ok(stats.lastFlushUs > 0);

		// Verify promoted indexed columns in Postgres
		const colCheck = await pool.query<{
			parent_span_id: string | null;
			start_offset_us: string | null;
			duration_us: string | null;
		}>(
			`SELECT parent_span_id, start_offset_us::text, duration_us::text
			 FROM "${schema}".events WHERE run_id = $1 AND kind = 'sandbox.boot'`,
			[runId],
		);
		assert.equal(colCheck.rows.length, 1);
		assert.equal(colCheck.rows[0]!.parent_span_id, att.spanId);
		assert.ok(Number(colCheck.rows[0]!.start_offset_us) >= 0);
		assert.ok(Number(colCheck.rows[0]!.duration_us) >= 1);

		// Verify /api/runs/:id/trace, /api/runs/:id/trace.perfetto.json, and /api/pulse/stats
		const srv = await startManagerServer({
			pool,
			pulse,
			approvals: new PasskeyApprovalStore(),
			defaultWorkdir: scratch,
		});
		try {
			const traceRes = await fetch(`${srv.url}/api/runs/${runId}/trace`);
			assert.equal(traceRes.status, 200);
			const traceBody = (await traceRes.json()) as {
				totalDurationUs: number;
				spans: { kind: string; depth: number }[];
			};
			assert.equal(traceBody.spans.length, 71);
			assert.ok(traceBody.totalDurationUs > 0);
			const sandboxSpan = traceBody.spans.find((s) => s.kind === "sandbox.boot");
			assert.equal(sandboxSpan?.depth, 3); // goal(0) -> milestone(1) -> attempt(2) -> sandbox.boot(3)

			const perfRes = await fetch(`${srv.url}/api/runs/${runId}/trace.perfetto.json`);
			assert.equal(perfRes.status, 200);
			const perfBody = (await perfRes.json()) as {
				traceEvents: { ph: string; ts: number; dur: number; name: string }[];
			};
			assert.equal(perfBody.traceEvents.length, 71);
			assert.ok(perfBody.traceEvents.every((e) => e.ph === "X" && e.ts >= 0 && e.dur >= 1));

			const statsRes = await fetch(`${srv.url}/api/pulse/stats`);
			assert.equal(statsRes.status, 200);
		} finally {
			await srv.close();
		}
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("Part 2: 4-layer Pulse immutability (trigger, least-privilege DDL, SHA-256 chain + tamper pinpointing, Ed25519 WORM)", async () => {
	const schema = `p_immut_${Date.now().toString(36)}`;
	const scratch = mkdtempSync(join(tmpdir(), "vascular-immut-"));
	const pool = new pg.Pool({ host: "/var/run/postgresql", database: "vascular_test", max: 6 });
	const pulse = new PulseClient({ pool, schema, home: join(scratch, "home") });

	try {
		await pulse.ensureSchema();

		// Layer 2 DDL sanity check
		const roleSql = pulseLeastPrivilegeRoleDdl(schema, "vascular_writer");
		assert.ok(roleSql.includes('REVOKE ALL ON TABLE'));
		assert.ok(roleSql.includes('GRANT SELECT, INSERT ON TABLE'));

		// Append 4 real events
		for (let i = 1; i <= 4; i++) {
			await pulse.emit({
				ts: `2026-12-09T22:10:0${i}Z`,
				source: "plexus",
				kind: "tool.exec",
				project: "vascular",
				run_id: "run-immut",
				payload: { step: i },
			});
		}

		// Layer 1: Hard Postgres trigger blocks UPDATE, DELETE, and TRUNCATE
		await assert.rejects(
			() => pool.query(`UPDATE "${schema}".events SET kind = 'hacked' WHERE id = 1`),
			/immutable \(append-only\)/,
		);
		await assert.rejects(
			() => pool.query(`DELETE FROM "${schema}".events WHERE id = 1`),
			/immutable \(append-only\)/,
		);
		await assert.rejects(
			() => pool.query(`TRUNCATE TABLE "${schema}".events`),
			/immutable \(append-only\)/,
		);

		// Layer 3: Hash chain verifies clean in TS + Rust CLI (`vascular pulse verify`)
		const cleanCheck = await pulse.verifyHashChain();
		assert.equal(cleanCheck.ok, true);
		assert.equal(cleanCheck.checkedRows, 4);
		assert.equal(cleanCheck.headId, 4);
		assert.ok(cleanCheck.headHash && cleanCheck.headHash.length === 64);

		const cliBin = resolve(process.cwd(), "../target/debug/vascular");
		if (existsSync(cliBin)) {
			const cliOut = execFileSync(cliBin, ["pulse", "verify"], {
				encoding: "utf8",
				env: {
					...process.env,
					VASCULAR_PG_DSN: "host=/var/run/postgresql dbname=vascular_test",
					VASCULAR_PULSE_SCHEMA: schema,
					VASCULAR_HOME: join(scratch, "home"),
				},
			});
			const parsed = JSON.parse(cliOut) as { ok: boolean; checked_rows: number };
			assert.equal(parsed.ok, true);
			assert.equal(parsed.checked_rows, 4);
		}

		// Layer 4: Ed25519 Signed WORM Checkpoint archive
		const { publicKey, privateKey } = generateWormKeyPair();
		const wormPath = join(scratch, "worm-checkpoints.ndjson");
		const cp = await writeSignedCheckpoint({
			pulse,
			privateKey,
			archivePath: wormPath,
			sealReadOnly: true,
		});
		assert.equal(cp.max_id, 4);
		assert.equal(statSync(wormPath).mode & 0o777, 0o444);

		const wormOk = await verifySignedCheckpointArchive({ archivePath: wormPath, publicKey, pulse });
		assert.equal(wormOk.ok, true);
		assert.equal(wormOk.checkpointsChecked, 1);

		// Simulate superuser disabling trigger and tampering with row #2
		await pool.query(`ALTER TABLE "${schema}".events DISABLE TRIGGER events_no_mutate`);
		await pool.query(
			`UPDATE "${schema}".events SET envelope = jsonb_set(envelope, '{payload,step}', '999'::jsonb) WHERE id = 2`,
		);
		await pool.query(`ALTER TABLE "${schema}".events ENABLE TRIGGER events_no_mutate`);

		// TS verifier immediately pinpoints tampered row #2
		const tampered = await pulse.verifyHashChain();
		assert.equal(tampered.ok, false);
		assert.equal(tampered.firstTamperedId, 2);

		// WORM verification also catches live DB tampering
		const wormTampered = await verifySignedCheckpointArchive({ archivePath: wormPath, publicKey, pulse });
		assert.equal(wormTampered.ok, false);

		// Rust CLI `vascular pulse verify` exits non-zero and pinpoints row #2
		if (existsSync(cliBin)) {
			let threw = false;
			try {
				execFileSync(cliBin, ["pulse", "verify"], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
					env: {
						...process.env,
						VASCULAR_PG_DSN: "host=/var/run/postgresql dbname=vascular_test",
						VASCULAR_PULSE_SCHEMA: schema,
						VASCULAR_HOME: join(scratch, "home"),
					},
				});
			} catch (err) {
				threw = true;
				const stderr = String((err as { stderr?: Buffer | string }).stderr ?? "");
				assert.ok(stderr.includes('"first_tampered_id": 2'), `expected tampered id 2 in stderr, got: ${stderr}`);
			}
			assert.equal(threw, true, "vascular pulse verify must exit non-zero on tampered ledger");
		}

		// Forging the external WORM file fails Ed25519 signature check
		const forgedPath = join(scratch, "forged.ndjson");
		writeFileSync(forgedPath, `${JSON.stringify({ ...cp, max_id: 999 })}\n`, "utf8");
		const forgedCheck = await verifySignedCheckpointArchive({ archivePath: forgedPath, publicKey });
		assert.equal(forgedCheck.ok, false);
		assert.match(forgedCheck.reason ?? "", /Ed25519 signature/);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("Option A: Rust heartd pulse.sock ingests 200 streamed TS spans with FIFO flush barrier and verified hash chain", async (t) => {
	if (!existsSync("/var/run/docker.sock")) {
		t.skip("requires /var/run/docker.sock (absent inside isolated sandbox)");
		return;
	}
	const heartdBin = resolve(process.cwd(), "../target/debug/heartd");
	if (!existsSync(heartdBin)) return;

	const schema = `p_rustsock_${Date.now().toString(36)}`;
	const scratch = mkdtempSync(join(tmpdir(), "vascular-rustsock-"));
	const home = join(scratch, "home");
	const heartdSock = join(home, "heartd.sock");
	const pulseSock = join(home, "pulse.sock");
	const pool = new pg.Pool({ host: "/var/run/postgresql", database: "vascular_test", max: 6 });

	const child = spawn(heartdBin, [], {
		env: {
			...process.env,
			VASCULAR_HOME: home,
			VASCULAR_PG_DSN: "host=/var/run/postgresql dbname=vascular_test",
			VASCULAR_PULSE_SCHEMA: schema,
			HEARTD_SOCKET: heartdSock,
			PULSE_SOCKET: pulseSock,
		},
		stdio: "ignore",
	});

	let pulse: PulseClient | null = null;
	try {
		// Wait for Rust heartd to create pulse.sock
		for (let i = 0; i < 100; i++) {
			if (existsSync(pulseSock)) break;
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.ok(existsSync(pulseSock), "Rust heartd must expose pulse.sock");

		pulse = new PulseClient({ pool, schema, home, pulseSocketPath: pulseSock });
		assert.equal(pulse.usesRustSocket, true);

		const runId = "run-rust-sock-1";
		const timer = new TraceTimer({ pulse, project: "vascular", runId });
		const root = timer.startSpan("goal.span", null, { goal_id: "g-sock" });
		for (let i = 0; i < 199; i++) {
			const s = timer.startSpan("tool.exec", root.spanId, { step: i });
			s.end({ step: i });
		}
		root.end({ ok: true });

		// FIFO flush barrier guarantees all 200 spans are committed before subsequent reads
		await pulse.flush();

		const stats = await pulse.fetchFlushStats();
		assert.equal(stats.eventsFlushed, 200);
		assert.ok(stats.batchesFlushed >= 1);
		assert.ok(stats.lastFlushUs > 0);

		const spans = await pulse.queryTraceSpansByRun(runId);
		assert.equal(spans.length, 200);

		// Verify cryptographic hash chain via Rust pulse.sock
		const verified = await pulse.verifyHashChain();
		assert.equal(verified.ok, true);
		assert.equal(verified.checkedRows, 200);
	} finally {
		if (pulse) await pulse.close();
		child.kill("SIGINT");
		await new Promise((r) => setTimeout(r, 200));
		if (!child.killed) child.kill("SIGKILL");
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pool.end().catch(() => {});
		rmSync(scratch, { recursive: true, force: true });
	}
});
