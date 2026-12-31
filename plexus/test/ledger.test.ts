import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { LedgerClient } from "../src/ledger.ts";

test("Stage 3.4 TS ledger hides proposed entries until accepted and renders decisions.md", async () => {
	const schema = `ledger_ts_${process.pid}_${Date.now().toString(36)}`;
	const pool = new pg.Pool({
		host: "/var/run/postgresql",
		database: process.env.PGDATABASE ?? "vascular_test",
		max: 2,
	});
	const ledger = new LedgerClient(pool, schema);
	try {
		await ledger.ensureSchema();
		const id = await ledger.propose({
			project: "vascular",
			scope: "security",
			title: "Keep heartd minimal TCB",
			rationale: "No orchestration or LLM code in heartd.",
			authorRunId: "run-9",
		});

		assert.deepEqual(await ledger.listAccepted("vascular"), []);
		const mdBefore = await ledger.renderDecisionsMd("vascular");
		assert.equal(mdBefore.includes("Keep heartd minimal TCB"), false);

		await ledger.accept(id);
		const accepted = await ledger.listAccepted("vascular");
		assert.equal(accepted.length, 1);
		assert.equal(accepted[0]?.id, id);
		const mdAfter = await ledger.renderDecisionsMd("vascular");
		assert.equal(mdAfter.includes("Keep heartd minimal TCB"), true);

		// Multi-project "all" query aggregates across projects.
		const id2 = await ledger.propose({
			project: "jarvis-cua",
			scope: "runtime",
			title: "Use local tests",
			rationale: "Keep tests deterministic.",
		});
		assert.equal((await ledger.listProposed("all")).length, 1);
		await ledger.accept(id2);
		assert.equal((await ledger.listAccepted("all")).length, 2);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pool.end();
	}
});
