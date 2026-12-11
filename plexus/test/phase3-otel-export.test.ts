import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import type { Envelope } from "@vascular/contracts";
import {
	exportPulseEventsToOtlpJsonl,
	formatTraceparent,
	otlpToPulseEnvelopes,
	parseTraceparent,
	PulseClient,
	pulseEnvelopeToOtlp,
	TraceTimer,
	type OtlpExportLine,
} from "../src/index.ts";

function testPool(): pg.Pool {
	return new pg.Pool(
		process.env.VASCULAR_TEST_PG_URL
			? { connectionString: process.env.VASCULAR_TEST_PG_URL }
			: { host: "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test", max: 4 },
	);
}

test("Phase 3: W3C traceparent and lossless Pulse -> OTLP -> Pulse round-trip conformance", () => {
	const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
	const spanId = "00f067aa0ba902b7";
	const parentSpanId = "1111222233334444";

	const header = formatTraceparent(traceId, spanId, true);
	assert.equal(header, `00-${traceId}-${spanId}-01`);
	const parsed = parseTraceparent(header);
	assert.deepEqual(parsed, { version: "00", traceId, spanId, sampled: true });

	const fixtures: Envelope[] = [
		{
			ts: "2026-12-10T11:00:00.000Z",
			source: "plexus",
			kind: "sandbox.boot",
			id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			project: "vascular",
			run_id: "run-otel-1",
			trace_id: traceId,
			span_id: spanId,
			parent_span_id: parentSpanId,
			duration_ms: 42.5,
			manifest_hash: "sha256:manifest123",
			vascular_commit: "deadbeef",
			payload: { stage: "boot", duration_us: 42500, ok: true },
		},
		{
			ts: "2026-12-10T11:00:05.000Z",
			source: "heartd",
			kind: "run.failed",
			id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
			project: "alpha",
			run_id: "run-otel-2",
			trace_id: traceId,
			span_id: spanId,
			payload: { exit_code: 1, reason: "timeout" },
		},
	];

	for (const original of fixtures) {
		const otlp = pulseEnvelopeToOtlp(original, { redact: false });
		assert.equal(otlp.resourceLogs.length, 1);
		if (original.duration_ms) {
			assert.equal(otlp.resourceSpans?.length, 1, "timed event must derive an OTLP span");
			const span = otlp.resourceSpans![0]!.scopeSpans[0]!.spans[0]!;
			assert.equal(span.traceId, traceId);
			assert.equal(span.spanId, spanId);
			assert.equal(span.parentSpanId, parentSpanId);
			assert.ok(BigInt(span.endTimeUnixNano) > BigInt(span.startTimeUnixNano));
		}

		const roundTripped = otlpToPulseEnvelopes(otlp);
		assert.equal(roundTripped.length, 1);
		assert.deepEqual(roundTripped[0], original);
	}
});

test("Phase 3: OTel export redacts secrets, Bearer tokens, PEM keys, and Vascular canary tokens", () => {
	const scratch = mkdtempSync(join(tmpdir(), "vascular-p3-redact-"));
	try {
		const outPath = join(scratch, "out.otlp.jsonl");
		const sensitive: Envelope = {
			ts: "2026-12-10T11:05:00.000Z",
			source: "plexus",
			kind: "tool.exec",
			project: "alpha",
			run_id: "run-secret-1",
			payload: {
				api_key: "super-secret-value",
				stdout:
					"Connecting with Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig and sk-proj1234567890abcdef and VASCULAR_CANARY_998877",
				pem: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\n-----END PRIVATE KEY-----",
				safe_metric: 42,
			},
		};

		const res = exportPulseEventsToOtlpJsonl([sensitive], outPath);
		assert.equal(res.exportedCount, 1);
		assert.ok(res.redactedCount >= 4, `expected >=4 redactions, got ${res.redactedCount}`);

		const raw = readFileSync(outPath, "utf8");
		assert.ok(!raw.includes("super-secret-value"), "api_key leaked to OTLP JSONL");
		assert.ok(!raw.includes("eyJhbGciOiJIUzI1NiJ9"), "Bearer token leaked to OTLP JSONL");
		assert.ok(!raw.includes("sk-proj1234567890abcdef"), "API key leaked to OTLP JSONL");
		assert.ok(!raw.includes("VASCULAR_CANARY_998877"), "Canary token leaked to OTLP JSONL");
		assert.ok(!raw.includes("BEGIN PRIVATE KEY"), "PEM private key leaked to OTLP JSONL");
		assert.ok(raw.includes("[REDACTED]"));
		assert.ok(raw.includes("42"));
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("Phase 3: end-to-end Pulse Postgres spans export cleanly to OTLP JSONL", async () => {
	const schema = `p3_otel_${Date.now().toString(36)}`;
	const scratch = mkdtempSync(join(tmpdir(), "vascular-p3-e2e-"));
	const pool = testPool();
	const pulse = new PulseClient({ pool, schema, home: join(scratch, "home") });

	try {
		await pulse.ensureSchema();
		const runId = "run-p3-e2e";
		const timer = new TraceTimer({ pulse, project: "alpha", runId });
		const root = timer.startSpan("goal.span", null, { goal_id: "g-otel" });
		const child = timer.startSpan("arteries.retrieve", root.spanId, { hits: 3 });
		child.end({ ok: true });
		root.end({ ok: true });
		await pulse.flush();

		const events = await pulse.queryEventsByRun(runId);
		assert.equal(events.length, 2);

		const outPath = join(scratch, "pulse-export.otlp.jsonl");
		const stats = exportPulseEventsToOtlpJsonl(events, outPath);
		assert.equal(stats.exportedCount, 2);
		assert.equal(stats.spanCount, 2);

		const lines = readFileSync(outPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as OtlpExportLine);
		assert.equal(lines.length, 2);
		assert.ok(lines.every((l) => l.resourceLogs.length === 1 && l.resourceSpans?.length === 1));
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(scratch, { recursive: true, force: true });
	}
});
