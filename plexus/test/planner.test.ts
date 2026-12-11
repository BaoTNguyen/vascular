import { createServer } from "node:http";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	classifyPlanMilestones,
	createSystem1HttpClassifier,
	editPlanDecision,
	escalateTier,
	executeMilestoneGraph,
	isPlanFullyApproved,
	roleForTier,
	selectCrossFamilyReviewerSeat,
	type PlanCard,
} from "../src/planner.ts";

test("Stage 3.3 editing decision D2 invalidates D3+ while preserving D1", () => {
	const initial: PlanCard = {
		planId: "plan-1",
		decisions: [
			{
				id: "D1",
				title: "Session store",
				choice: "Postgres",
				rationale: "Single store",
				dependsOn: [],
				alternatives: [{ option: "SQLite", whyNot: "Lock contention" }],
				status: "accepted",
			},
			{
				id: "D2",
				title: "Worker topology",
				choice: "One per project",
				rationale: "Simple",
				dependsOn: ["D1"],
				alternatives: [{ option: "Shared pool", whyNot: "More routing" }],
				status: "accepted",
			},
			{
				id: "D3",
				title: "Queue keying",
				choice: "Per worker",
				rationale: "Matches D2",
				dependsOn: ["D2"],
				alternatives: [],
				status: "accepted",
			},
		],
	};
	assert.equal(isPlanFullyApproved(initial), true);

	const revised = editPlanDecision(initial, "D2", "Shared pool", (later) => ({
		choice: `${later.choice} (regenerated for Shared pool)`,
	}));
	assert.equal(revised.decisions[0]?.status, "accepted");
	assert.equal(revised.decisions[1]?.status, "edited");
	assert.equal(revised.decisions[2]?.status, "unread");
	assert.match(revised.decisions[2]!.choice, /Shared pool/);
	assert.equal(isPlanFullyApproved(revised), false);
});

test("Stage 3.3 milestone 3 receives milestone 2 landed commit and upstream summary", async () => {
	const seenBases: Record<string, string[]> = {};
	const results = await executeMilestoneGraph(
		[
			{ id: "m3", title: "Step 3", spec: "Build on M2", dependsOn: ["m2"] },
			{ id: "m1", title: "Step 1", spec: "Foundation", dependsOn: [] },
			{ id: "m2", title: "Step 2", spec: "Build on M1", dependsOn: ["m1"] },
		],
		async (node, upstream) => {
			seenBases[node.id] = upstream.map((u) => u.commitSha);
			const parentSha = upstream.at(-1)?.commitSha ?? "base000";
			return {
				milestoneId: node.id,
				commitSha: `commit-${node.id}-on-${parentSha}`,
				summary: `landed ${node.id}`,
			};
		},
	);
	assert.deepEqual(seenBases.m1, []);
	assert.deepEqual(seenBases.m2, ["commit-m1-on-base000"]);
	assert.deepEqual(seenBases.m3, ["commit-m2-on-commit-m1-on-base000"]);
	assert.equal(results.get("m3")?.commitSha, "commit-m3-on-commit-m2-on-commit-m1-on-base000");
});

test("executeMilestoneGraph runs independent milestones concurrently while respecting edges", async () => {
	let active = 0;
	let peak = 0;
	const res = await executeMilestoneGraph(
		[
			{ id: "a", title: "A", spec: "a", dependsOn: [] },
			{ id: "b", title: "B", spec: "b", dependsOn: [] },
			{ id: "c", title: "C", spec: "c", dependsOn: [] },
			{ id: "d", title: "D", spec: "d", dependsOn: ["a", "b", "c"] },
		],
		async (node, upstream) => {
			active++;
			peak = Math.max(peak, active);
			await new Promise((r) => setTimeout(r, 40));
			active--;
			return {
				milestoneId: node.id,
				commitSha: `sha-${node.id}-${upstream.length}`,
				summary: "ok",
			};
		},
		4,
	);
	assert.equal(peak, 3, "independent milestones a,b,c must run in parallel");
	assert.equal(res.get("d")?.commitSha, "sha-d-3");
});

test("System-1 milestone classifier supports Laya/GLiNER HTTP endpoint, heuristic fallback, and escalation", async () => {
	// 1. Deterministic heuristic fallback when no local System-1 HTTP server is reachable.
	const offline = createSystem1HttpClassifier({
		endpoint: "http://127.0.0.1:1/unreachable",
		kind: "gliner",
		timeoutMs: 80,
	});
	const { nodes } = await classifyPlanMilestones(
		[
			{ id: "m1", title: "Sandbox security isolation", spec: "Enforce seccomp & egress architecture", dependsOn: [] },
			{ id: "m2", title: "Add API route", spec: "Wire /api/status JSON response", dependsOn: ["m1"] },
			{ id: "m3", title: "Update README typo", spec: "Fix typo and docstring formatting", dependsOn: [] },
			{ id: "m4", title: "Pinned by operator", spec: "Manual override", dependsOn: [], tier: "high" },
		],
		offline,
	);
	assert.equal(nodes[0]?.tier, "high");
	assert.equal(nodes[1]?.tier, "mid");
	assert.equal(nodes[2]?.tier, "low");
	assert.equal(nodes[3]?.tier, "high");
	assert.equal(nodes[3]?.tierSource, "operator");

	// 2. Live mock System-1 Laya endpoint classification.
	const srv = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ label: "low", confidence: 0.91, reason: "laya typed-decision" }));
	});
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	const addr = srv.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;
	try {
		const laya = createSystem1HttpClassifier({
			endpoint: `http://127.0.0.1:${port}/decide`,
			kind: "laya",
		});
		const out = await classifyPlanMilestones(
			[{ id: "x1", title: "Small tweak", spec: "Rename helper", dependsOn: [] }],
			laya,
		);
		assert.equal(out.nodes[0]?.tier, "low");
		assert.equal(out.nodes[0]?.tierSource, "system1-laya");
		assert.equal(out.nodes[0]?.tierConfidence, 0.91);
	} finally {
		await new Promise<void>((r) => srv.close(() => r()));
	}

	// 3. Escalation ladder + role mapping + cross-family reviewer routing.
	assert.equal(roleForTier("low"), "builder-low");
	assert.equal(roleForTier("mid"), "builder-mid");
	assert.equal(roleForTier("high"), "builder-high");
	assert.equal(escalateTier("low"), "mid");
	assert.equal(escalateTier("mid"), "high");
	assert.equal(escalateTier("high"), null);
	assert.deepEqual(selectCrossFamilyReviewerSeat("agy"), ["codex-high", "claude-primary"]);
	assert.deepEqual(selectCrossFamilyReviewerSeat("codex"), ["claude-primary", "claude-high"]);
	assert.deepEqual(selectCrossFamilyReviewerSeat("claude-code"), ["codex-high", "codex-primary"]);
	assert.deepEqual(selectCrossFamilyReviewerSeat("local"), ["codex-high", "claude-primary"]);
});
