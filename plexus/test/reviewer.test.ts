import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { PulseClient } from "../src/pulse.ts";
import {
	buildReviewerPacket,
	pickReviewerVendor,
	runCrossFamilyReview,
	selectSecurityReviewTargets,
	type QualityDiffInput,
} from "../src/reviewer.ts";

test("Stage 3.6 cross-family reviewer puts flagged complexity outliers first and catches seeded design flaw", async () => {
	assert.equal(pickReviewerVendor("claude-code"), "codex");
	assert.equal(pickReviewerVendor("codex"), "claude-code");

	const diff: QualityDiffInput = {
		base_ref: "main",
		changed_files: ["src/clean.rs", "src/auth.rs"],
		function_deltas: [
			{
				file: "src/clean.rs",
				name: "format_id",
				line: 10,
				delta_cognitive: 0,
				delta_cyclomatic: 0,
				delta_nesting: 0,
				delta_log2_npath: 0,
				after: { cognitive: 1, cyclomatic: 1, max_nesting: 0, npath_str: "1" },
			},
			{
				file: "src/auth.rs",
				name: "verify_token_bypass",
				line: 42,
				delta_cognitive: 18,
				delta_cyclomatic: 9,
				delta_nesting: 4,
				delta_log2_npath: 6.5,
				after: { cognitive: 22, cyclomatic: 12, max_nesting: 5, npath_str: "96" },
			},
		],
		new_outliers: [{ file: "src/auth.rs", name: "verify_token_bypass", line: 42, cognitive: 22 }],
		new_dead_functions: [{ file: "src/auth.rs", name: "unused_check", line: 90 }],
	};

	const packet = buildReviewerPacket("claude-code", diff);
	assert.equal(packet.reviewerVendor, "codex");
	assert.equal(packet.inspectionOrder[0]?.function, "verify_token_bypass");
	assert.equal(packet.inspectionOrder[0]?.priority, "outlier");

	const schema = `pulse_rev_${process.pid}_${Date.now().toString(36)}`;
	const home = mkdtempSync(join(tmpdir(), "plexus-rev-"));
	const pool = new pg.Pool({
		host: "/var/run/postgresql",
		database: process.env.PGDATABASE ?? "vascular_test",
		max: 2,
	});
	const pulse = new PulseClient({ pool, schema, home });
	try {
		await pulse.ensureSchema();
		const outcome = await runCrossFamilyReview({
			project: "vascular",
			runId: "run-rev-1",
			builderVendor: "claude-code",
			qualityDiff: diff,
			pulse,
			evaluate: async (pkt) => {
				// Reviewer inspects flagged outlier first and flags seeded design flaw.
				const first = pkt.inspectionOrder[0]!;
				return [
					{
						file: first.file,
						function: first.function,
						severity: "high",
						category: "auth_design_flaw",
						message: "Nested fallback bypasses signature verification",
					},
				];
			},
		});
		assert.equal(outcome.reviewerVendor, "codex");
		assert.equal(outcome.inspectedFirst?.function, "verify_token_bypass");
		assert.equal(outcome.passed, false);
		assert.equal(outcome.requiresHumanApproval, true);

		const events = await pulse.queryEventsByRun("run-rev-1");
		assert.equal(events.length, 1);
		assert.equal(events[0]?.kind, "review.verdict");

		// Stage 4.6 security reviewer target filter prioritizes enforcement & workflow paths.
		const secTargets = selectSecurityReviewTargets([
			"README.md",
			"crates/policy/src/lib.rs",
			"crates/heartd/src/broker.rs",
			".github/workflows/ci.yml",
		]);
		assert.deepEqual(secTargets, [
			"crates/policy/src/lib.rs",
			"crates/heartd/src/broker.rs",
			".github/workflows/ci.yml",
		]);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(home, { recursive: true, force: true });
	}
});
