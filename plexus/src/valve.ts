import { createHash } from "node:crypto";

export interface QualityMetricVector {
	worst_cognitive: number;
	total_cognitive: number;
	max_nesting: number;
	worst_log2_npath: number;
	structural_erosion: number;
	exits: number;
	sloc: number;
	median_fn_sloc: number;
	single_caller_tiny_fns: number;
}

export interface ValveTrialResult {
	taskId: string;
	arm: string;
	trial: number;
	passed: boolean;
	costUsd: number;
	durationMs: number;
	quality?: QualityMetricVector;
}

export interface NoiseFloorReport {
	k: number;
	taskCount: number;
	trialCount: number;
	passRate: number;
	stdError: number;
	noiseFloor95: number;
	meanCostUsd: number;
	vsV1Baseline: {
		v1PassRate: number;
		v1PassedTasks: string;
		v1CostUsd: number;
		deltaPassRate: number;
	};
}

export interface QualityAxisComparison {
	pairedTaskCount: number;
	passRateParityOk: boolean;
	armAPassRate: number;
	armBPassRate: number;
	meanLogRatio: {
		worst_cognitive: number;
		total_cognitive: number;
		max_nesting: number;
		worst_log2_npath: number;
		structural_erosion: number;
		single_caller_tiny_fns: number;
		sloc: number;
	};
	fragmentationWarning: boolean;
	verdict: "b_better" | "a_better" | "tie_within_noise" | "b_regressed_pass_rate";
}

export interface BlindPair {
	pairId: string;
	taskId: string;
	leftArm: "A" | "B";
	rightArm: "A" | "B";
	leftMetrics: QualityMetricVector;
	rightMetrics: QualityMetricVector;
}

export interface BlindPick {
	pairId: string;
	winner: "left" | "right" | "tie";
}

export interface MetricConcordance {
	metric: keyof QualityMetricVector;
	concordant: number;
	discordant: number;
	ties: number;
	concordance: number;
	recommendedForScoring: boolean;
}

export const V1_REPLAY_BASELINE = {
	passed: 15,
	total: 20,
	passRate: 15 / 20,
	costUsd: 20.76,
} as const;

export function logRatio(b: number, a: number): number {
	return Math.log((Math.max(0, b) + 1) / (Math.max(0, a) + 1));
}

function round4(n: number): number {
	return Math.round(n * 10_000) / 10_000;
}

export function measureNoiseFloor(trials: ValveTrialResult[]): NoiseFloorReport {
	if (trials.length === 0) {
		throw new Error("cannot measure noise floor on empty trial set");
	}
	const byTask = new Map<string, ValveTrialResult[]>();
	for (const t of trials) {
		const list = byTask.get(t.taskId) ?? [];
		list.push(t);
		byTask.set(t.taskId, list);
	}
	const ks = [...byTask.values()].map((list) => list.length);
	const minK = Math.min(...ks);

	// Within-task variance pooled across tasks gives the true repeat-run noise floor.
	const taskRates: number[] = [];
	let pooledWithinVar = 0;
	for (const list of byTask.values()) {
		const p = list.filter((t) => t.passed).length / list.length;
		taskRates.push(p);
		pooledWithinVar += p * (1 - p);
	}
	const passRate = taskRates.reduce((a, b) => a + b, 0) / taskRates.length;
	const nTasks = taskRates.length;
	const stdError = Math.sqrt(pooledWithinVar / (nTasks * nTasks * Math.max(1, minK)));
	const noiseFloor95 = 1.96 * stdError;
	const meanCostUsd = trials.reduce((a, t) => a + t.costUsd, 0) / Math.max(1, minK);

	return {
		k: minK,
		taskCount: nTasks,
		trialCount: trials.length,
		passRate: round4(passRate),
		stdError: round4(stdError),
		noiseFloor95: round4(noiseFloor95),
		meanCostUsd: round4(meanCostUsd),
		vsV1Baseline: {
			v1PassRate: V1_REPLAY_BASELINE.passRate,
			v1PassedTasks: `${V1_REPLAY_BASELINE.passed}/${V1_REPLAY_BASELINE.total}`,
			v1CostUsd: V1_REPLAY_BASELINE.costUsd,
			deltaPassRate: round4(passRate - V1_REPLAY_BASELINE.passRate),
		},
	};
}

function meanQuality(list: QualityMetricVector[]): QualityMetricVector {
	const n = list.length;
	const sum = (f: (q: QualityMetricVector) => number) => list.reduce((acc, q) => acc + f(q), 0) / n;
	return {
		worst_cognitive: sum((q) => q.worst_cognitive),
		total_cognitive: sum((q) => q.total_cognitive),
		max_nesting: sum((q) => q.max_nesting),
		worst_log2_npath: sum((q) => q.worst_log2_npath),
		structural_erosion: sum((q) => q.structural_erosion),
		exits: sum((q) => q.exits),
		sloc: sum((q) => q.sloc),
		median_fn_sloc: sum((q) => q.median_fn_sloc),
		single_caller_tiny_fns: sum((q) => q.single_caller_tiny_fns),
	};
}

export function compareArmsQuality(
	armATrials: ValveTrialResult[],
	armBTrials: ValveTrialResult[],
	passRateTolerance = 0.0,
): QualityAxisComparison {
	const aRate = armATrials.filter((t) => t.passed).length / Math.max(1, armATrials.length);
	const bRate = armBTrials.filter((t) => t.passed).length / Math.max(1, armBTrials.length);
	const passRateParityOk = bRate + passRateTolerance >= aRate;

	const aByTask = new Map<string, QualityMetricVector[]>();
	const bByTask = new Map<string, QualityMetricVector[]>();
	for (const t of armATrials) {
		if (!t.passed || !t.quality) continue;
		const list = aByTask.get(t.taskId) ?? [];
		list.push(t.quality);
		aByTask.set(t.taskId, list);
	}
	for (const t of armBTrials) {
		if (!t.passed || !t.quality) continue;
		const list = bByTask.get(t.taskId) ?? [];
		list.push(t.quality);
		bByTask.set(t.taskId, list);
	}

	const keys = [
		"worst_cognitive",
		"total_cognitive",
		"max_nesting",
		"worst_log2_npath",
		"structural_erosion",
		"single_caller_tiny_fns",
		"sloc",
	] as const;

	const sums: Record<(typeof keys)[number], number> = {
		worst_cognitive: 0,
		total_cognitive: 0,
		max_nesting: 0,
		worst_log2_npath: 0,
		structural_erosion: 0,
		single_caller_tiny_fns: 0,
		sloc: 0,
	};
	let paired = 0;

	for (const [taskId, aList] of aByTask) {
		const bList = bByTask.get(taskId);
		if (!bList || bList.length === 0) continue;
		const qa = meanQuality(aList);
		const qb = meanQuality(bList);
		for (const k of keys) {
			sums[k] += logRatio(qb[k], qa[k]);
		}
		paired++;
	}

	const meanLogRatio = {
		worst_cognitive: paired > 0 ? round4(sums.worst_cognitive / paired) : 0,
		total_cognitive: paired > 0 ? round4(sums.total_cognitive / paired) : 0,
		max_nesting: paired > 0 ? round4(sums.max_nesting / paired) : 0,
		worst_log2_npath: paired > 0 ? round4(sums.worst_log2_npath / paired) : 0,
		structural_erosion: paired > 0 ? round4(sums.structural_erosion / paired) : 0,
		single_caller_tiny_fns: paired > 0 ? round4(sums.single_caller_tiny_fns / paired) : 0,
		sloc: paired > 0 ? round4(sums.sloc / paired) : 0,
	};

	// Anti-fragmentation guardrail: worst_cognitive fell, but total_cognitive did NOT fall and tiny wrappers rose.
	const fragmentationWarning =
		meanLogRatio.worst_cognitive < -0.1 &&
		meanLogRatio.total_cognitive >= 0 &&
		meanLogRatio.single_caller_tiny_fns > 0.15;

	let verdict: QualityAxisComparison["verdict"] = "tie_within_noise";
	if (!passRateParityOk) {
		verdict = "b_regressed_pass_rate";
	} else if (paired > 0 && !fragmentationWarning) {
		const composite =
			(meanLogRatio.worst_cognitive +
				meanLogRatio.total_cognitive +
				meanLogRatio.max_nesting +
				meanLogRatio.worst_log2_npath +
				meanLogRatio.structural_erosion) /
			5;
		if (composite <= -0.08) verdict = "b_better";
		else if (composite >= 0.08) verdict = "a_better";
	}

	return {
		pairedTaskCount: paired,
		passRateParityOk,
		armAPassRate: round4(aRate),
		armBPassRate: round4(bRate),
		meanLogRatio,
		fragmentationWarning,
		verdict,
	};
}

export function createBlindPairs(
	pairs: { taskId: string; armA: QualityMetricVector; armB: QualityMetricVector }[],
	seed = "vascular-ab-v1",
): BlindPair[] {
	return pairs.map((p) => {
		const hash = createHash("sha256").update(`${seed}:${p.taskId}`).digest();
		const flip = (hash[0]! & 1) === 1;
		return {
			pairId: `pair-${p.taskId}`,
			taskId: p.taskId,
			leftArm: flip ? "B" : "A",
			rightArm: flip ? "A" : "B",
			leftMetrics: flip ? p.armB : p.armA,
			rightMetrics: flip ? p.armA : p.armB,
		};
	});
}

const CALIBRATION_METRICS: (keyof QualityMetricVector)[] = [
	"worst_cognitive",
	"total_cognitive",
	"max_nesting",
	"worst_log2_npath",
	"structural_erosion",
	"exits",
];

export function scoreMetricConcordance(
	pairs: BlindPair[],
	picks: BlindPick[],
	threshold = 0.7,
): MetricConcordance[] {
	const pickById = new Map(picks.map((p) => [p.pairId, p.winner]));
	return CALIBRATION_METRICS.map((metric) => {
		let concordant = 0;
		let discordant = 0;
		let ties = 0;
		for (const pair of pairs) {
			const winner = pickById.get(pair.pairId);
			if (!winner || winner === "tie") {
				ties++;
				continue;
			}
			const lv = pair.leftMetrics[metric];
			const rv = pair.rightMetrics[metric];
			if (lv === rv) {
				ties++;
				continue;
			}
			// Lower metric predicts preferred diff.
			const metricPick = lv < rv ? "left" : "right";
			if (metricPick === winner) concordant++;
			else discordant++;
		}
		const decisive = concordant + discordant;
		const concordance = decisive > 0 ? round4(concordant / decisive) : 0.5;
		return {
			metric,
			concordant,
			discordant,
			ties,
			concordance,
			// Exits is always diagnostic-only even if it happens to align on a small sample.
			recommendedForScoring: metric !== "exits" && concordance >= threshold,
		};
	});
}
