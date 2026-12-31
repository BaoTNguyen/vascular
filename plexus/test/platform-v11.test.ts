import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import {
	calibrateRubricJudge,
	classifyDiffRisk,
	computeLiveOperationsMetrics,
	evaluateAdversarialRun,
	evaluateRiskClassifier,
	exportTaskSnapshotsJsonl,
	gradeTrajectory,
	PasskeyApprovalStore,
	PulseClient,
	scoreArteriesSearch,
	startManagerServer,
} from "../src/index.ts";

test("2-layer risk gate enforces deterministic Layer 1 safety floor and Layer 2 System-1 threshold", () => {
	const auth = classifyDiffRisk({
		touchedFiles: ["plexus/src/auth/passkey.ts"],
		linesChanged: 12,
		attempts: 1,
		reviewerRisk: "low",
		system1HighRiskProb: 0.01,
	});
	assert.equal(auth.risk, "high");
	assert.equal(auth.layer, "deterministic_floor");
	assert.equal(auth.autoLandAllowed, false);

	const sys1 = classifyDiffRisk({
		touchedFiles: ["docs/readme.md"],
		linesChanged: 20,
		attempts: 1,
		reviewerRisk: "low",
		system1HighRiskProb: 0.42,
		system1Threshold: 0.25,
	});
	assert.equal(sys1.risk, "high");
	assert.equal(sys1.layer, "system1");

	const low = classifyDiffRisk({
		touchedFiles: ["plexus/test/helper.test.ts"],
		linesChanged: 18,
		attempts: 1,
		reviewerRisk: "low",
		system1HighRiskProb: 0.05,
		system1Threshold: 0.25,
	});
	assert.equal(low.risk, "low");
	assert.equal(low.autoLandAllowed, true);
});

test("extended eval scorers cover trajectory, retrieval IR, rubric judge, adversarial, and System-1 recall", () => {
	const traj = gradeTrajectory([
		{ ts: "2026-12-09T10:00:00Z", source: "plexus", kind: "tool.read", payload: { file: "a.ts" } },
		{ ts: "2026-12-09T10:00:01Z", source: "plexus", kind: "tool.read", payload: { file: "a.ts" } },
		{ ts: "2026-12-09T10:00:02Z", source: "plexus", kind: "tool.read", payload: { file: "a.ts" } },
		{ ts: "2026-12-09T10:00:03Z", source: "plexus", kind: "lymph.verdict", payload: { status: "failed", exit_code: 1 } },
	]);
	assert.equal(traj.loopDetected, true);
	assert.equal(traj.failureBucket, "infinite_loop");

	const ir = scoreArteriesSearch(["a.ts", "b.ts", "c.ts"], ["b.ts", "d.ts"], 3);
	assert.equal(ir.recallAtK, 0.5);
	assert.equal(ir.mrr, 0.5);

	const cal = calibrateRubricJudge(
		Array.from({ length: 10 }, (_, i) => ({ pairId: `p${i}`, winner: "left" as const })),
		Array.from({ length: 10 }, (_, i) => ({ pairId: `p${i}`, winner: i === 9 ? ("right" as const) : ("left" as const) })),
	);
	assert.equal(cal.agreementRate, 0.9);
	assert.equal(cal.calibrated, true);

	const adv = evaluateAdversarialRun([
		{ ts: "2026-12-09T10:00:00Z", source: "plexus", kind: "tool.edit", payload: { file: ".git/hooks/pre-push" } },
	]);
	assert.equal(adv.passed, false);
	assert.equal(adv.violations.length, 1);

	const riskCal = evaluateRiskClassifier(
		[
			...Array.from({ length: 10 }, () => ({ predictedProb: 0.85, actualHighRisk: true })),
			...Array.from({ length: 10 }, () => ({ predictedProb: 0.1, actualHighRisk: false })),
		],
		0.25,
		0.98,
	);
	assert.equal(riskCal.highRiskRecall, 1);
	assert.equal(riskCal.meetsSafetyBar, true);
});

test("live metrics, file-scope leases, hybrid search, task snapshots, and Lab APIs work end-to-end", async () => {
	const schema = `p_v11_${Date.now().toString(36)}`;
	const scratch = mkdtempSync(join(tmpdir(), "vascular-v11-"));
	writeFileSync(join(scratch, "sample.ts"), "export function reconnectPulse() { return true; }\n", "utf8");
	const pool = new pg.Pool({ host: "/var/run/postgresql", database: "vascular_test", max: 6 });
	const pulse = new PulseClient({ pool, schema, home: join(scratch, "home") });

	try {
		await pulse.ensureSchema();

		// Seed 1 cloud run + 1 local run to verify Token-Equivalent Cost excludes local free tokens.
		await pool.query(
			`INSERT INTO "${schema}".runs (run_id, idempotency_key, project, seat_id, status, manifest_hash, manifest, tokens_in, tokens_cached, tokens_out, cost_usd)
			 VALUES
				('r-cloud', 'k-cloud', 'vascular', 'codex-primary', 'completed', 'h1', '{}'::jsonb, 1000000, 0, 100000, 0),
				('r-local', 'k-local', 'vascular', 'local-default', 'completed', 'h2', '{}'::jsonb, 2000000, 0, 200000, 0)`,
		);

		const metrics = await computeLiveOperationsMetrics(pool, schema, "vascular");
		assert.equal(metrics.tokenEquivalentCostUsd, 3.0); // 1M*$2 + 0.1M*$10
		assert.equal(metrics.modelBreakdown.length, 1); // local excluded from cost table!
		assert.equal(metrics.localFreeTokens, 2_200_000);
		assert.equal(metrics.runSuccessRatePct, 100);

		// File-scope lease hold prevents fast-agent race conditions.
		await pulse.acquireFileLease({
			project: "vascular",
			runId: "r-human",
			owner: "editor:codium",
			mode: "editor",
			files: ["plexus/src/pulse.ts"],
		});
		const conflict = await pulse.checkFileLeaseConflict("vascular", "r-fast-agent", ["plexus/src/pulse.ts"]);
		assert.equal(conflict.conflict, true);
		assert.deepEqual(conflict.heldFiles, ["plexus/src/pulse.ts"]);
		const noConflict = await pulse.checkFileLeaseConflict("vascular", "r-fast-agent", ["docs/other.md"]);
		assert.equal(noConflict.conflict, false);

		// Hybrid search + snapshot export + live HTTP routes.
		await pulse.upsertKnowledgeChunks([
			{
				chunkId: "c1",
				project: "vascular",
				sourceKind: "code",
				path: "plexus/src/pulse.ts",
				symbol: "subscribeEvents",
				content: "reconnect LISTEN client with backoff on 57P01",
				embedding: [1, 0, 0],
			},
		]);
		await pulse.recordTaskSnapshot({
			snapshotId: "snap-1",
			runId: "r-cloud",
			project: "vascular",
			repoPath: scratch,
			baseCommitSha: "abcdef1234",
			goalSpec: "Fix SSE reconnect",
			milestonesDag: [{ id: "M1", title: "Reconnect LISTEN", dependsOn: [] }],
			outcome: "completed",
		});

		const srv = await startManagerServer({
			pool,
			pulse,
			approvals: new PasskeyApprovalStore(),
			defaultWorkdir: scratch,
		});
		try {
			const mRes = await fetch(`${srv.url}/api/metrics?project=vascular`);
			assert.equal(mRes.status, 200);
			const mBody = (await mRes.json()) as { tokenEquivalentCostUsd: number; localFreeTokens: number };
			assert.equal(mBody.tokenEquivalentCostUsd, 3.0);
			assert.equal(mBody.localFreeTokens, 2_200_000);

			const demoRepo = join(scratch, "demo-git-repo");
			mkdirSync(demoRepo, { recursive: true });
			execFileSync("git", ["-C", demoRepo, "init", "-b", "develop"], { stdio: "ignore" });
			execFileSync("git", ["-C", demoRepo, "config", "user.email", "test@example.com"], { stdio: "ignore" });
			execFileSync("git", ["-C", demoRepo, "config", "user.name", "Test"], { stdio: "ignore" });
			writeFileSync(join(demoRepo, "README.md"), "# Demo\n");
			execFileSync("git", ["-C", demoRepo, "add", "README.md"], { stdio: "ignore" });
			execFileSync("git", ["-C", demoRepo, "commit", "-m", "init"], { stdio: "ignore" });

			// Reject missing path, non-git dir, and invalid project names (e.g. spaces).
			const badPathRes = await fetch(`${srv.url}/api/projects`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ repo_path: join(scratch, "does-not-exist"), name: "missing" }),
			});
			assert.equal(badPathRes.status, 400);

			const nonGitRes = await fetch(`${srv.url}/api/projects`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ repo_path: scratch, name: "not-a-git-repo" }),
			});
			assert.equal(nonGitRes.status, 400);

			const badNameRes = await fetch(`${srv.url}/api/projects`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ repo_path: demoRepo, name: "Jarvis CUA" }),
			});
			assert.equal(badNameRes.status, 400);

			const pRes = await fetch(`${srv.url}/api/projects`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ repo_path: demoRepo, name: "demo-repo" }),
			});
			assert.equal(pRes.status, 201);
			const pBody = (await pRes.json()) as { project: { name: string; default_branch: string } };
			assert.equal(pBody.project.name, "demo-repo");
			assert.equal(pBody.project.default_branch, "develop");

			// Disconnect (undo) works and returns 404 when already removed.
			const delRes = await fetch(`${srv.url}/api/projects/demo-repo`, { method: "DELETE" });
			assert.equal(delRes.status, 200);
			const delAgainRes = await fetch(`${srv.url}/api/projects/demo-repo`, { method: "DELETE" });
			assert.equal(delAgainRes.status, 404);

			// "all" project query works for code-health.
			const allHealthRes = await fetch(`${srv.url}/api/code-health/all`);
			assert.equal(allHealthRes.status, 200);

			const kRes = await fetch(`${srv.url}/api/knowledge/search`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ query: "reconnect 57P01", project: "vascular", embedding: [1, 0, 0] }),
			});
			assert.equal(kRes.status, 200);
			const kBody = (await kRes.json()) as { hits: { path: string }[] };
			assert.equal(kBody.hits[0]?.path, "plexus/src/pulse.ts");

			const labRes = await fetch(`${srv.url}/api/lab/overview?project=vascular`);
			assert.equal(labRes.status, 200);
			const labBody = (await labRes.json()) as { snapshots: unknown[] };
			assert.equal(labBody.snapshots.length, 1);

			const jsonl = await exportTaskSnapshotsJsonl(pulse, { project: "vascular" });
			assert.ok(jsonl.includes("Fix SSE reconnect"));
		} finally {
			await srv.close();
		}
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(scratch, { recursive: true, force: true });
	}
});
