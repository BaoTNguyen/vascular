import { test } from "node:test";
import assert from "node:assert/strict";
import {
	editPlanDecision,
	executeMilestoneGraph,
	isPlanFullyApproved,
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
