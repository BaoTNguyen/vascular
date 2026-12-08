import { test } from "node:test";
import assert from "node:assert/strict";
import {
	compareArmsQuality,
	createBlindPairs,
	measureNoiseFloor,
	scoreMetricConcordance,
	type QualityMetricVector,
	type ValveTrialResult,
} from "../src/valve.ts";

function q(overrides: Partial<QualityMetricVector>): QualityMetricVector {
	return {
		worst_cognitive: 20,
		total_cognitive: 100,
		max_nesting: 4,
		worst_log2_npath: 10,
		structural_erosion: 0.4,
		exits: 15,
		sloc: 300,
		median_fn_sloc: 15,
		single_caller_tiny_fns: 1,
		...overrides,
	};
}

test("valve measures k>=3 noise floor and sits next to v1 15/20 baseline", () => {
	const trials: ValveTrialResult[] = [];
	for (let task = 1; task <= 5; task++) {
		for (let trial = 1; trial <= 3; trial++) {
			const passed = !(task === 5 && trial === 3); // 14/15 = 93.33%
			trials.push({
				taskId: `t${task}`,
				arm: "v2",
				trial,
				passed,
				costUsd: 0.5,
				durationMs: 1000,
			});
		}
	}
	const nf = measureNoiseFloor(trials);
	assert.equal(nf.k, 3);
	assert.equal(nf.taskCount, 5);
	assert.equal(nf.vsV1Baseline.v1PassedTasks, "15/20");
	assert.equal(nf.vsV1Baseline.v1CostUsd, 20.76);
	assert.ok(nf.noiseFloor95 > 0 && nf.noiseFloor95 < 0.2);
	assert.ok(nf.passRate > nf.vsV1Baseline.v1PassRate);
});

test("valve two-axis comparison rewards real complexity reduction and catches fake fragmentation", () => {
	// Real improvement (mirrors video Run A vs Run B: same pass rate, huge cognitive/nesting/npath drop).
	const armA: ValveTrialResult[] = [
		{ taskId: "chess", arm: "A", trial: 1, passed: true, costUsd: 1, durationMs: 100, quality: q({ worst_cognitive: 36, total_cognitive: 174, max_nesting: 6, worst_log2_npath: 11.35, structural_erosion: 0.65, exits: 19 }) },
	];
	const armB: ValveTrialResult[] = [
		{ taskId: "chess", arm: "B", trial: 1, passed: true, costUsd: 1, durationMs: 100, quality: q({ worst_cognitive: 21, total_cognitive: 93, max_nesting: 3, worst_log2_npath: 10.17, structural_erosion: 0.35, exits: 41 }) },
	];
	const cmp = compareArmsQuality(armA, armB);
	assert.equal(cmp.verdict, "b_better");
	assert.equal(cmp.fragmentationWarning, false);
	assert.ok(cmp.meanLogRatio.worst_cognitive < 0);
	assert.ok(cmp.meanLogRatio.total_cognitive < 0);

	// Fake hill-climbing: slices one function into tiny 1-caller wrappers (worst drops, total rises, tiny wrappers jump).
	const armBFake: ValveTrialResult[] = [
		{ taskId: "chess", arm: "B", trial: 1, passed: true, costUsd: 1, durationMs: 100, quality: q({ worst_cognitive: 12, total_cognitive: 185, max_nesting: 3, single_caller_tiny_fns: 12 }) },
	];
	const fakeCmp = compareArmsQuality(armA, armBFake);
	assert.equal(fakeCmp.fragmentationWarning, true);
	assert.equal(fakeCmp.verdict, "tie_within_noise");
});

test("valve blind side-by-side calibration verifies concordance and keeps exits diagnostic-only", () => {
	const raw = [1, 2, 3, 4, 5].map((i) => ({
		taskId: `task-${i}`,
		armA: q({ worst_cognitive: 30 + i, total_cognitive: 150, max_nesting: 5, exits: 10 }),
		armB: q({ worst_cognitive: 10 + i, total_cognitive: 70, max_nesting: 2, exits: 25 }),
	}));
	const blind = createBlindPairs(raw, "seed-42");
	// Operator blindly prefers the cleaner arm (armB) on every pair.
	const picks = blind.map((p) => ({
		pairId: p.pairId,
		winner: (p.leftArm === "B" ? "left" : "right") as "left" | "right",
	}));
	const scores = scoreMetricConcordance(blind, picks, 0.7);
	const cog = scores.find((s) => s.metric === "worst_cognitive")!;
	const exits = scores.find((s) => s.metric === "exits")!;
	assert.equal(cog.concordance, 1);
	assert.equal(cog.recommendedForScoring, true);
	assert.equal(exits.concordance, 0);
	assert.equal(exits.recommendedForScoring, false);
});
