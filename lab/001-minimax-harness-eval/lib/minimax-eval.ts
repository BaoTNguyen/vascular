import { createHash } from "node:crypto";
import { findRateCard, type ModelRateCard } from "../../../plexus/src/metrics.ts";

export interface TokenCostWeights {
	alphaU: number;
	alphaC: number;
	alphaO: number;
}

export const DEFAULT_TOKEN_WEIGHTS: TokenCostWeights = {
	alphaU: 1.0,
	alphaC: 0.2,
	alphaO: 4.0,
};

export const DEFAULT_NON_INFERIORITY_MARGIN = 0.05;

export interface AttentionRates {
	readTokPerMin: number;
	writeTokPerMin: number;
	switchLagSec: number;
	lambda?: number;
	phi?: number;
}

export const EXAMPLE_A_ATTENTION_RATES: Required<AttentionRates> = {
	readTokPerMin: 300,
	writeTokPerMin: 30,
	switchLagSec: 5,
	lambda: 1,
	phi: 1,
};

export const ATTENTION_SENSITIVITY_GRID = {
	readRates: [200, 300, 500] as const,
	writeRates: [20, 30, 60] as const,
	switchLagsSec: [0, 5, 15, 30, 60] as const,
};

/**
 * Deterministic token estimator matching MiniMax Code Technical Report Appendix B.4
 * ("counting four ASCII characters per estimated token").
 */
export function estimateTokens(text: string): number {
	if (!text) return 0;
	return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

function round4(n: number): number {
	return Math.round(n * 10_000) / 10_000;
}

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

// ============================================================================
// Section 2: Unified Efficiency Modeling & Non-Inferiority Quality Gate
// ============================================================================

export interface ModelRequestUsage {
	model: string;
	role?: "coordinator" | "worker" | "solo";
	inputTokens: number;
	cachedInputTokens: number;
	outputTokens: number;
	rateCard?: ModelRateCard;
}

export interface TaskRunRecord {
	taskId: string;
	/** Normalized verifier score q(x; s) in [0, 1]. Execution failures must be scored 0. */
	score: number;
	/** Binary acceptance a(x; s) in {0, 1}. Defaults to 1[score >= 1] if omitted. */
	accepted?: boolean;
	/** Task weight w(x) > 0. Defaults to 1 per Section 2.1. */
	weight?: number;
	requests: ModelRequestUsage[];
	retries?: number;
	executionFailed?: boolean;
}

export interface SuiteTokenLedger {
	runCount: number;
	acceptedWork: number;
	meanQuality: number;
	passRate: number;
	totalRequests: number;
	totalRetries: number;
	totalInputTokens: number;
	totalUncachedInputTokens: number;
	totalCachedInputTokens: number;
	totalOutputTokens: number;
	rawTokens: number;
	weightedTau: number;
	cacheHitRate: number;
	multiModelCostUsd: number;
	/** Token efficiency eta_tok = W / tau (Eq. 3), scaled per 1M weighted tokens. */
	etaTokPerM: number;
	/** Raw-token efficiency eta_raw = W / rawTokens, scaled per 1M raw tokens. */
	etaRawPerM: number;
	/** Cost efficiency eta_cost = W / C_cost (Eq. 4), accepted tasks per USD. */
	etaCostPerUsd: number;
	/** Eq. (18): raw tokens per accepted run (null if W == 0). */
	tps: number | null;
	/** Eq. (18): requests per accepted run (null if W == 0). */
	rps: number | null;
	/** Eq. (18): retries per accepted run (null if W == 0). */
	rtps: number | null;
	rawTokensPerTask: number;
	weightedTauPerTask: number;
	coordinatorTokenShare: number;
	workerTokenShare: number;
}

export function computeSuiteTokenLedger(
	runs: TaskRunRecord[],
	opts?: {
		weights?: TokenCostWeights;
		sharedRequests?: ModelRequestUsage[];
		rateCardResolver?: (model: string) => ModelRateCard;
	},
): SuiteTokenLedger {
	const w = opts?.weights ?? DEFAULT_TOKEN_WEIGHTS;
	const resolveRate = opts?.rateCardResolver ?? findRateCard;

	let acceptedWork = 0;
	let scoreSum = 0;
	let acceptedCount = 0;
	let totalRequests = 0;
	let totalRetries = 0;
	let totalInput = 0;
	let totalUncached = 0;
	let totalCached = 0;
	let totalOutput = 0;
	let weightedTau = 0;
	let costUsd = 0;
	let coordTokens = 0;
	let workerTokens = 0;

	const accumulateRequest = (req: ModelRequestUsage) => {
		const input = Math.max(0, req.inputTokens);
		const cached = Math.max(0, Math.min(input, req.cachedInputTokens));
		const uncached = input - cached;
		const output = Math.max(0, req.outputTokens);
		const reqRaw = input + output;

		totalRequests++;
		totalInput += input;
		totalCached += cached;
		totalUncached += uncached;
		totalOutput += output;
		weightedTau += w.alphaU * uncached + w.alphaC * cached + w.alphaO * output;

		const card = req.rateCard ?? resolveRate(req.model);
		costUsd +=
			(uncached / 1_000_000) * card.inRatePerM +
			(cached / 1_000_000) * card.cachedRatePerM +
			(output / 1_000_000) * card.outRatePerM;

		if (req.role === "coordinator") coordTokens += reqRaw;
		else if (req.role === "worker") workerTokens += reqRaw;
	};

	for (const run of runs) {
		const q = run.executionFailed ? 0 : Math.max(0, Math.min(1, run.score));
		const a = run.executionFailed ? false : (run.accepted ?? q >= 1);
		const weight = run.weight ?? 1;
		scoreSum += q;
		if (a) {
			acceptedCount++;
			acceptedWork += weight;
		}
		totalRetries += Math.max(0, run.retries ?? 0);
		for (const req of run.requests) accumulateRequest(req);
	}
	for (const shared of opts?.sharedRequests ?? []) {
		accumulateRequest(shared);
	}

	const rawTokens = totalInput + totalOutput;
	const n = runs.length;
	const cacheHitRate = totalInput > 0 ? totalCached / totalInput : 0;
	const delegatedTotal = coordTokens + workerTokens;

	return {
		runCount: n,
		acceptedWork: round4(acceptedWork),
		meanQuality: n > 0 ? round4(scoreSum / n) : 0,
		passRate: n > 0 ? round4(acceptedCount / n) : 0,
		totalRequests,
		totalRetries,
		totalInputTokens: totalInput,
		totalUncachedInputTokens: totalUncached,
		totalCachedInputTokens: totalCached,
		totalOutputTokens: totalOutput,
		rawTokens,
		weightedTau: round2(weightedTau),
		cacheHitRate: round4(cacheHitRate),
		multiModelCostUsd: round4(costUsd),
		etaTokPerM: weightedTau > 0 ? round4((acceptedWork / weightedTau) * 1_000_000) : 0,
		etaRawPerM: rawTokens > 0 ? round4((acceptedWork / rawTokens) * 1_000_000) : 0,
		etaCostPerUsd: costUsd > 0 ? round4(acceptedWork / costUsd) : 0,
		tps: acceptedWork > 0 ? Math.round(rawTokens / acceptedWork) : null,
		rps: acceptedWork > 0 ? round2(totalRequests / acceptedWork) : null,
		rtps: acceptedWork > 0 ? round2(totalRetries / acceptedWork) : null,
		rawTokensPerTask: n > 0 ? Math.round(rawTokens / n) : 0,
		weightedTauPerTask: n > 0 ? Math.round(weightedTau / n) : 0,
		coordinatorTokenShare: delegatedTotal > 0 ? round4(coordTokens / delegatedTotal) : 0,
		workerTokenShare: delegatedTotal > 0 ? round4(workerTokens / delegatedTotal) : 0,
	};
}

export interface HarnessGainReport {
	gTok: number;
	gRaw: number;
	gCost: number;
	deltaQuality: number;
	rawTokenRatio: number;
	weightedTauRatio: number;
	costRatio: number;
}

/**
 * Eq. (2): Harness gain ratio G_k(h1 | h0; m) = eta_k(m, h1) / eta_k(m, h0).
 */
export function computeHarnessGain(
	candidate: SuiteTokenLedger,
	baseline: SuiteTokenLedger,
): HarnessGainReport {
	return {
		gTok: baseline.etaTokPerM > 0 ? round4(candidate.etaTokPerM / baseline.etaTokPerM) : 0,
		gRaw: baseline.etaRawPerM > 0 ? round4(candidate.etaRawPerM / baseline.etaRawPerM) : 0,
		gCost: baseline.etaCostPerUsd > 0 ? round4(candidate.etaCostPerUsd / baseline.etaCostPerUsd) : 0,
		deltaQuality: round4(candidate.meanQuality - baseline.meanQuality),
		rawTokenRatio: baseline.rawTokens > 0 ? round4(candidate.rawTokens / baseline.rawTokens) : 1,
		weightedTauRatio: baseline.weightedTau > 0 ? round4(candidate.weightedTau / baseline.weightedTau) : 1,
		costRatio: baseline.multiModelCostUsd > 0 ? round4(candidate.multiModelCostUsd / baseline.multiModelCostUsd) : 1,
	};
}

/**
 * Eq. (2): Cross-model interaction I_k = G_k(h1 | h0; m_new) / G_k(h1 | h0; m_old).
 */
export function computeCrossModelInteraction(gNew: number, gOld: number): number {
	return gOld > 0 ? round4(gNew / gOld) : 0;
}

export interface PairedTaskObservation {
	taskId: string;
	baselineScore: number;
	candidateScore: number;
	baselineResource: number;
	candidateResource: number;
}

export type QualityGateVerdict =
	| "valid_optimization"
	| "quality_cost_tradeoff"
	| "cost_quality_tradeoff"
	| "inconclusive_gate"
	| "not_an_optimization";

export interface QualityGateReport {
	taskClusterCount: number;
	replicates: number;
	marginEpsilon: number | null;
	deltaQ: number;
	deltaQCi95: [number, number];
	resourceRatio: number;
	resourceRatioCi95: [number, number];
	resourceDeltaPct: number;
	verdict: QualityGateVerdict;
	reason: string;
}

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function percentile(sorted: number[], p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
	return sorted[idx]!;
}

/**
 * Section 2.4 & Table 2: Paired task-cluster bootstrap non-inferiority quality gate.
 * Clusters repeated runs by taskId before resampling so multi-epoch correlations stay intact.
 */
export function evaluateQualityGate(
	pairs: PairedTaskObservation[],
	opts?: {
		marginEpsilon?: number | null;
		replicates?: number;
		seed?: number;
	},
): QualityGateReport {
	const margin = opts?.marginEpsilon === undefined ? DEFAULT_NON_INFERIORITY_MARGIN : opts.marginEpsilon;
	const replicates = opts?.replicates ?? 10_000;
	const seed = opts?.seed ?? 20261112;

	// Group by taskId so each task is one bootstrap cluster (Appendix B.2).
	const byTask = new Map<
		string,
		{ baseQ: number; candQ: number; baseR: number; candR: number; n: number }
	>();
	for (const p of pairs) {
		const cur = byTask.get(p.taskId) ?? { baseQ: 0, candQ: 0, baseR: 0, candR: 0, n: 0 };
		cur.baseQ += p.baselineScore;
		cur.candQ += p.candidateScore;
		cur.baseR += p.baselineResource;
		cur.candR += p.candidateResource;
		cur.n++;
		byTask.set(p.taskId, cur);
	}
	const clusters = [...byTask.values()];
	const m = clusters.length;
	if (m === 0) {
		return {
			taskClusterCount: 0,
			replicates,
			marginEpsilon: margin,
			deltaQ: 0,
			deltaQCi95: [0, 0],
			resourceRatio: 1,
			resourceRatioCi95: [1, 1],
			resourceDeltaPct: 0,
			verdict: "inconclusive_gate",
			reason: "No paired task observations provided.",
		};
	}

	let totalBaseQ = 0;
	let totalCandQ = 0;
	let totalBaseR = 0;
	let totalCandR = 0;
	let totalN = 0;
	for (const c of clusters) {
		totalBaseQ += c.baseQ;
		totalCandQ += c.candQ;
		totalBaseR += c.baseR;
		totalCandR += c.candR;
		totalN += c.n;
	}
	const deltaQ = (totalCandQ - totalBaseQ) / totalN;
	const resourceRatio = totalBaseR > 0 ? totalCandR / totalBaseR : 1;

	const rng = mulberry32(seed);
	const bootDeltaQ = new Array<number>(replicates);
	const bootRatio = new Array<number>(replicates);

	for (let r = 0; r < replicates; r++) {
		let bBaseQ = 0;
		let bCandQ = 0;
		let bBaseR = 0;
		let bCandR = 0;
		let bN = 0;
		for (let i = 0; i < m; i++) {
			const c = clusters[Math.floor(rng() * m)]!;
			bBaseQ += c.baseQ;
			bCandQ += c.candQ;
			bBaseR += c.baseR;
			bCandR += c.candR;
			bN += c.n;
		}
		bootDeltaQ[r] = (bCandQ - bBaseQ) / bN;
		bootRatio[r] = bBaseR > 0 ? bCandR / bBaseR : 1;
	}

	bootDeltaQ.sort((a, b) => a - b);
	bootRatio.sort((a, b) => a - b);

	const qLo = percentile(bootDeltaQ, 0.025);
	const qHi = percentile(bootDeltaQ, 0.975);
	const rLo = percentile(bootRatio, 0.025);
	const rHi = percentile(bootRatio, 0.975);

	const resourceLower = resourceRatio < 1;
	const resourceHigher = resourceRatio > 1;
	const { verdict, reason } = classifyTable2Verdict(qLo, qHi, margin, resourceLower, resourceHigher);

	return {
		taskClusterCount: m,
		replicates,
		marginEpsilon: margin,
		deltaQ: round4(deltaQ),
		deltaQCi95: [round4(qLo), round4(qHi)],
		resourceRatio: round4(resourceRatio),
		resourceRatioCi95: [round4(rLo), round4(rHi)],
		resourceDeltaPct: round2((resourceRatio - 1) * 100),
		verdict,
		reason,
	};
}

function classifyTable2Verdict(
	lo: number,
	hi: number,
	margin: number | null,
	resourceLower: boolean,
	resourceHigher: boolean,
): { verdict: QualityGateVerdict; reason: string } {
	if (lo > 0) {
		if (!resourceHigher) {
			return { verdict: "valid_optimization", reason: "Superior quality (lower 95% CI > 0) with non-higher resource spend." };
		}
		return { verdict: "quality_cost_tradeoff", reason: "Superior quality (lower 95% CI > 0) at higher resource spend." };
	}
	if (!resourceLower) {
		return { verdict: "not_an_optimization", reason: "Quality not superior and resource spend not lower." };
	}
	if (margin === null) {
		return {
			verdict: "inconclusive_gate",
			reason: "Lower resource spend with lower 95% CI <= 0 and no pre-specified non-inferiority margin.",
		};
	}
	if (lo > -margin) {
		return {
			verdict: "valid_optimization",
			reason: `Non-inferior quality (lower 95% CI ${round4(lo)} > -${margin}) with lower resource spend.`,
		};
	}
	if (hi <= -margin) {
		return {
			verdict: "cost_quality_tradeoff",
			reason: `Inferior quality (upper 95% CI ${round4(hi)} <= -${margin}); cost-quality trade-off only.`,
		};
	}
	return {
		verdict: "inconclusive_gate",
		reason: `95% CI [${round4(lo)}, ${round4(hi)}] crosses non-inferiority margin -${margin}.`,
	};
}

// ============================================================================
// Section 3.2 & 3.4: Tool Deferral, Skill Budget, and Prefix-Window Freeze
// ============================================================================

export interface SkillDescriptor {
	name: string;
	description: string;
	fullBody: string;
	usageScore30d?: number;
	coreGuide?: boolean;
}

export interface BudgetedSkillCatalog {
	rendered: string;
	estimatedTokens: number;
	totalSkills: number;
	fullDescriptionCount: number;
	nameOnlyCount: number;
	budgetTokens: number;
}

/**
 * Section 3.4 & Appendix D.1: Build <available_skills> catalog bounded by
 * min(2% of context window, 5,000) tokens for descriptions, while listing every
 * enabled skill by name so marginal holding cost is capped to its name.
 */
export function buildBudgetedSkillCatalog(
	skills: SkillDescriptor[],
	opts?: { contextWindowTokens?: number; maxDescriptionChars?: number },
): BudgetedSkillCatalog {
	const windowTok = opts?.contextWindowTokens ?? 512_000;
	const maxDescChars = opts?.maxDescriptionChars ?? 1024;
	const budgetTokens = Math.min(Math.floor(windowTok * 0.02), 5_000);

	const ranked = [...skills].sort((a, b) => {
		if (Boolean(a.coreGuide) !== Boolean(b.coreGuide)) return a.coreGuide ? -1 : 1;
		const diff = (b.usageScore30d ?? 0) - (a.usageScore30d ?? 0);
		if (diff !== 0) return diff;
		return a.name.localeCompare(b.name);
	});

	let descTokensUsed = 0;
	let fullDescriptionCount = 0;
	let nameOnlyCount = 0;
	const lines: string[] = ["<available_skills>"];

	for (const s of ranked) {
		const trimmedDesc = s.description.replace(/\s+/g, " ").trim().slice(0, maxDescChars);
		const fullLine = `- ${s.name}: ${trimmedDesc}`;
		const nameOnlyLine = `- ${s.name}`;
		const fullCost = estimateTokens(fullLine);

		if (s.coreGuide || descTokensUsed + fullCost <= budgetTokens) {
			lines.push(fullLine);
			if (!s.coreGuide) descTokensUsed += fullCost;
			fullDescriptionCount++;
		} else {
			lines.push(nameOnlyLine);
			nameOnlyCount++;
		}
	}
	lines.push("</available_skills>");

	const rendered = lines.join("\n");
	return {
		rendered,
		estimatedTokens: estimateTokens(rendered),
		totalSkills: skills.length,
		fullDescriptionCount,
		nameOnlyCount,
		budgetTokens,
	};
}

export interface PrefixAssemblyTurn {
	systemPrompt: string;
	systemPromptHash: string;
	trailingNotice: string;
	noticeTokens: number;
}

/**
 * Section 3.4 & Figure 8: Compaction-window prefix freezer.
 * Freezes system prompt, tool declarations, and <available_skills> on the first
 * request of a compaction window; mid-window mutations emit trailing user-message
 * availability notices until compact() rebuilds the window.
 */
export class FrozenPrefixWindow {
	readonly #baseSystemPrompt: string;
	readonly #windowTokens: number;
	#frozenSystemPrompt: string | null = null;
	#frozenSkills = new Map<string, SkillDescriptor>();
	#currentSkills = new Map<string, SkillDescriptor>();

	constructor(baseSystemPrompt: string, initialSkills: SkillDescriptor[], contextWindowTokens = 512_000) {
		this.#baseSystemPrompt = baseSystemPrompt;
		this.#windowTokens = contextWindowTokens;
		for (const s of initialSkills) this.#currentSkills.set(s.name, { ...s });
	}

	updateSkills(nextSkills: SkillDescriptor[]): void {
		this.#currentSkills.clear();
		for (const s of nextSkills) this.#currentSkills.set(s.name, { ...s });
	}

	compact(): void {
		this.#frozenSystemPrompt = null;
		this.#frozenSkills.clear();
	}

	assembleTurn(freezeEnabled: boolean): PrefixAssemblyTurn {
		const currentList = [...this.#currentSkills.values()];
		if (!freezeEnabled) {
			const catalog = buildBudgetedSkillCatalog(currentList, { contextWindowTokens: this.#windowTokens });
			const systemPrompt = `${this.#baseSystemPrompt}\n\n${catalog.rendered}`;
			return {
				systemPrompt,
				systemPromptHash: sha256Hex(systemPrompt),
				trailingNotice: "",
				noticeTokens: 0,
			};
		}

		if (this.#frozenSystemPrompt === null) {
			const catalog = buildBudgetedSkillCatalog(currentList, { contextWindowTokens: this.#windowTokens });
			this.#frozenSystemPrompt = `${this.#baseSystemPrompt}\n\n${catalog.rendered}`;
			this.#frozenSkills.clear();
			for (const s of currentList) this.#frozenSkills.set(s.name, { ...s });
			return {
				systemPrompt: this.#frozenSystemPrompt,
				systemPromptHash: sha256Hex(this.#frozenSystemPrompt),
				trailingNotice: "",
				noticeTokens: 0,
			};
		}

		const notice = this.#buildDeltaNotice();
		return {
			systemPrompt: this.#frozenSystemPrompt,
			systemPromptHash: sha256Hex(this.#frozenSystemPrompt),
			trailingNotice: notice,
			noticeTokens: estimateTokens(notice),
		};
	}

	#buildDeltaNotice(): string {
		const added: string[] = [];
		const removed: string[] = [];
		const updated: string[] = [];

		for (const [name, cur] of this.#currentSkills) {
			const prev = this.#frozenSkills.get(name);
			if (!prev) {
				added.push(`+ ${name}: ${cur.description.slice(0, 160)}`);
			} else if (prev.description !== cur.description || prev.fullBody !== cur.fullBody) {
				updated.push(`~ ${name}: ${cur.description.slice(0, 160)}`);
			}
		}
		for (const name of this.#frozenSkills.keys()) {
			if (!this.#currentSkills.has(name)) {
				removed.push(`- ${name} (unavailable until next compaction)`);
			}
		}
		if (added.length === 0 && removed.length === 0 && updated.length === 0) return "";
		return [
			"<window_catalog_notice>",
			...added,
			...updated,
			...removed,
			"</window_catalog_notice>",
		].join("\n");
	}
}

export interface PrefixReplayScenarioRow {
	scenario: string;
	freezeOffIdentical: boolean;
	freezeOffFirstDiffToken: number | null;
	freezeOffPromptTokensAfterDiff: number;
	freezeOffHistoryCacheMissWeightedTokens: number;
	freezeOnIdentical: boolean;
	freezeOnNoticeTokens: number;
}

function firstDifferingCharIndex(a: string, b: string): number {
	const len = Math.min(a.length, b.length);
	for (let i = 0; i < len; i++) {
		if (a.charCodeAt(i) !== b.charCodeAt(i)) return i;
	}
	return a.length === b.length ? -1 : len;
}

/**
 * Reproduces Table 5 (Section 3.4): Request-assembly replay after mid-window skill mutations.
 */
export function replaySkillCatalogMutations(
	baseSystemPrompt: string,
	initialSkills: SkillDescriptor[],
	opts?: {
		contextWindowTokens?: number;
		historyTokensForPenalty?: number;
		alphaC?: number;
	},
): PrefixReplayScenarioRow[] {
	const windowTok = opts?.contextWindowTokens ?? 512_000;
	const historyTok = opts?.historyTokensForPenalty ?? 150_000;
	const alphaC = opts?.alphaC ?? DEFAULT_TOKEN_WEIGHTS.alphaC;
	const missPenaltyPerTok = 1 - alphaC;

	const firstSkill = initialSkills[0];
	const lastSkill = initialSkills.at(-1);

	const scenarios: { name: string; mutate: (list: SkillDescriptor[]) => SkillDescriptor[] }[] = [
		{
			name: "Add one skill",
			mutate: (list) => [
				...list,
				{
					name: "aaa-new-audit-skill",
					description: "Audit prefix cache stability and context holding costs before landing.",
					fullBody: "# New Audit Skill\nVerify cache stability.\n",
					usageScore30d: 100,
				},
			],
		},
		{
			name: "Remove one skill",
			mutate: (list) => (lastSkill ? list.filter((s) => s.name !== lastSkill.name) : list),
		},
		{
			name: "Edit one description",
			mutate: (list) =>
				list.map((s) =>
					lastSkill && s.name === lastSkill.name
						? { ...s, description: `${s.description} Updated guidance for strict verification.` }
						: s,
				),
		},
		{
			name: "Install a plugin with five skills",
			mutate: (list) => [
				...list,
				...Array.from({ length: 5 }, (_, i) => ({
					name: `aaa-plugin-skill-${i + 1}`,
					description: `Plugin workflow skill #${i + 1} for automated verification and diagnostics.`,
					fullBody: `# Plugin Skill ${i + 1}\nRun deterministic verification.\n`,
					usageScore30d: 120 - i,
				})),
			],
		},
		{
			name: "No change",
			mutate: (list) => list.map((s) => ({ ...s })),
		},
	];

	return scenarios.map((sc) => {
		const offWin = new FrozenPrefixWindow(baseSystemPrompt, initialSkills, windowTok);
		const onWin = new FrozenPrefixWindow(baseSystemPrompt, initialSkills, windowTok);

		const offT1 = offWin.assembleTurn(false);
		const onT1 = onWin.assembleTurn(true);

		const mutated = sc.mutate(initialSkills);
		offWin.updateSkills(mutated);
		onWin.updateSkills(mutated);

		const offT2 = offWin.assembleTurn(false);
		const onT2 = onWin.assembleTurn(true);

		const offIdentical = offT1.systemPromptHash === offT2.systemPromptHash;
		const onIdentical = onT1.systemPromptHash === onT2.systemPromptHash;

		const diffIdx = firstDifferingCharIndex(offT1.systemPrompt, offT2.systemPrompt);
		const firstDiffTok = diffIdx === -1 ? null : estimateTokens(offT1.systemPrompt.slice(0, diffIdx));
		const afterDiffTok = diffIdx === -1 ? 0 : estimateTokens(offT2.systemPrompt.slice(diffIdx));
		const missWeighted = offIdentical ? 0 : Math.round((afterDiffTok + historyTok) * missPenaltyPerTok);

		return {
			scenario: sc.name,
			freezeOffIdentical: offIdentical,
			freezeOffFirstDiffToken: firstDiffTok,
			freezeOffPromptTokensAfterDiff: afterDiffTok,
			freezeOffHistoryCacheMissWeightedTokens: missWeighted,
			freezeOnIdentical: onIdentical,
			freezeOnNoticeTokens: onT2.noticeTokens,
		};
	});
}

export interface ToolDeferralPoint {
	serverCount: number;
	toolCount: number;
	inlineTokens: number;
	deferredModeActive: boolean;
	toolSearchTokens: number;
}

/**
 * Section 3.2 & Figure 9: Tool Search deferral threshold curve.
 * Extension tools stay inline while count <= 64 and schema tokens <= min(27,500, 0.15 * window);
 * beyond either cap, all extension tools defer behind a <= 2,000-token catalog + 2 discovery tools.
 */
export function simulateToolDeferralCurve(
	servers: { serverName: string; toolCount: number; schemaTokens: number }[],
	opts?: { contextWindowTokens?: number; maxInlineTools?: number; fixedBudgetTokens?: number },
): ToolDeferralPoint[] {
	const windowTok = opts?.contextWindowTokens ?? 512_000;
	const maxInlineTools = opts?.maxInlineTools ?? 64;
	const budgetCap = Math.min(opts?.fixedBudgetTokens ?? 27_500, Math.floor(0.15 * windowTok));
	const discoveryToolsOverhead = 420;

	let cumTools = 0;
	let cumTokens = 0;
	const points: ToolDeferralPoint[] = [];

	for (let i = 0; i < servers.length; i++) {
		const srv = servers[i]!;
		cumTools += srv.toolCount;
		cumTokens += srv.schemaTokens;
		const deferred = cumTools > maxInlineTools || cumTokens > budgetCap;
		const catalogTok = Math.min(2_000, (i + 1) * 48 + Math.min(cumTools, 80) * 6);
		points.push({
			serverCount: i + 1,
			toolCount: cumTools,
			inlineTokens: cumTokens,
			deferredModeActive: deferred,
			toolSearchTokens: deferred ? discoveryToolsOverhead + catalogTok : cumTokens,
		});
	}
	return points;
}

// ============================================================================
// Section 4.2 - 4.4: Attention Conversion, 45-Point Grid & 90/10 Pairing
// ============================================================================

export interface InspectedDeliverableFile {
	path: string;
	content: string;
}

export interface AttentionTaskLog {
	taskId: string;
	/** Binary acceptance (for binary tasks counted in W). */
	acceptedBinary?: boolean;
	/** Continuous score in [0, 1] (e.g., GDPval / rubric score). */
	continuousScore?: number;
	/** Public assistant messages shown to user in this task or coordinator thread. */
	shownAssistantMessages: string[];
	/** Follow-up user messages sent AFTER the shared initial prompt. */
	followUpUserMessages: string[];
	/** Deliverable files inspected by the user (subject to 4-file quota + content-hash dedup). */
	inspectedFiles?: InspectedDeliverableFile[];
}

export interface AttentionRunLog {
	armLabel: string;
	concurrencyK: number;
	tasks: AttentionTaskLog[];
	/** Multi-task summary text booked to A_recap (0 in Coordinator/Batch per Section 4.2). */
	multiTaskRecapMessages?: string[];
	/** Number of session-return switches n_sw (0 in Coordinator/Batch single-thread arms). */
	sessionSwitches: number;
	/** Optional total raw/weighted solver tokens for propagation density rho^task (Eq. 9). */
	solverRawTokens?: number;
	solverWeightedTau?: number;
}

export interface AttentionMetrics {
	armLabel: string;
	concurrencyK: number;
	binaryAcceptedW: number;
	binaryTotal: number;
	continuousMeanQ: number | null;
	firstReadTokensOvis: number;
	recapTokensOrec: number;
	followUpWriteTokensMu: number;
	sessionSwitches: number;
	aReadMin: number;
	aWriteMin: number;
	aRecapMin: number;
	totalAttentionMinA: number;
	writePlusSwitchMin: number;
	/** On-task share gamma = 1 - A_recap / A (Eq. 6). */
	gamma: number;
	/** On-task return Y = W / (A_read + A_write) in tasks/min (Eq. 6). */
	onTaskReturnY: number;
	/** Attention efficiency E = W / A = gamma * Y in tasks/min (Eq. 6). */
	attentionEfficiencyE: number;
	/** Hourly throughput E_hr = 60 * E in binary tasks/hour (Table 8). */
	hourlyThroughputEhr: number;
	/** Eq. (9): weighted solver tokens per on-task human minute. */
	rhoTaskTokensPerMin: number | null;
	rawSolverTokensM: number | null;
	rawTokensPerAcceptedM: number | null;
}

/**
 * Section 4.2, Eq. (14), Table 8 & Table 28:
 * Converts run boundary text + session switches into attention minutes with
 * 4-file per-task deliverable inspection quota and cross-submission hash deduplication.
 */
export function convertBoundaryAttention(
	run: AttentionRunLog,
	rates: AttentionRates = EXAMPLE_A_ATTENTION_RATES,
): AttentionMetrics {
	const lambda = rates.lambda ?? 1;
	const phi = rates.phi ?? 1;
	const rBarMin = rates.switchLagSec / 60;

	let binaryW = 0;
	let binaryTotal = 0;
	let contSum = 0;
	let contCount = 0;
	let totalOvis = 0;
	let totalMu = 0;

	for (const task of run.tasks) {
		if (task.acceptedBinary !== undefined) {
			binaryTotal++;
			if (task.acceptedBinary) binaryW++;
		}
		if (task.continuousScore !== undefined) {
			contCount++;
			contSum += task.continuousScore;
		}

		for (const msg of task.shownAssistantMessages) {
			totalOvis += estimateTokens(msg);
		}
		for (const msg of task.followUpUserMessages) {
			totalMu += estimateTokens(msg);
		}

		// Per-task 4-file inspection quota with SHA-256 content-hash deduplication.
		const seenHashes = new Set<string>();
		let inspectedCount = 0;
		for (const file of task.inspectedFiles ?? []) {
			if (inspectedCount >= 4) break;
			const h = sha256Hex(file.content);
			if (seenHashes.has(h)) continue;
			seenHashes.add(h);
			inspectedCount++;
			totalOvis += estimateTokens(file.content);
		}
	}

	let totalOrec = 0;
	for (const msg of run.multiTaskRecapMessages ?? []) {
		totalOrec += estimateTokens(msg);
	}

	const aRead = (phi * lambda * totalOvis) / rates.readTokPerMin;
	const aWrite = (lambda * totalMu) / rates.writeTokPerMin;
	const aRecap = (phi * lambda * totalOrec) / rates.readTokPerMin + run.sessionSwitches * rBarMin;
	const aTask = aRead + aWrite;
	const totalA = aTask + aRecap;

	const gamma = totalA > 0 ? 1 - aRecap / totalA : 1;
	const onTaskReturnY = aTask > 0 ? binaryW / aTask : 0;
	const efficiencyE = totalA > 0 ? binaryW / totalA : 0;
	const eHr = 60 * efficiencyE;

	const rawM = run.solverRawTokens !== undefined ? round4(run.solverRawTokens / 1_000_000) : null;
	const rawPerWM =
		run.solverRawTokens !== undefined && binaryW > 0
			? round4(run.solverRawTokens / 1_000_000 / binaryW)
			: null;
	const rhoTask =
		run.solverWeightedTau !== undefined && aTask > 0
			? Math.round(run.solverWeightedTau / aTask)
			: null;

	return {
		armLabel: run.armLabel,
		concurrencyK: run.concurrencyK,
		binaryAcceptedW: binaryW,
		binaryTotal,
		continuousMeanQ: contCount > 0 ? round4(contSum / contCount) : null,
		firstReadTokensOvis: totalOvis,
		recapTokensOrec: totalOrec,
		followUpWriteTokensMu: totalMu,
		sessionSwitches: run.sessionSwitches,
		aReadMin: round2(aRead),
		aWriteMin: round2(aWrite),
		aRecapMin: round2(aRecap),
		totalAttentionMinA: round2(totalA),
		writePlusSwitchMin: round2(totalA - aRead),
		gamma: round4(gamma),
		onTaskReturnY: round4(onTaskReturnY),
		attentionEfficiencyE: round4(efficiencyE),
		hourlyThroughputEhr: round4(eHr),
		rhoTaskTokensPerMin: rhoTask,
		rawSolverTokensM: rawM,
		rawTokensPerAcceptedM: rawPerWM,
	};
}

export interface AttentionSensitivityComparison {
	controlLabel: string;
	candidateLabel: string;
	concurrencyK: number;
	exampleARatio: number;
	gridMinRatio: number;
	gridMaxRatio: number;
	gridPointsEvaluated: number;
	directionStableBelowOne: boolean;
	deltaW: number;
	deltaContinuousQ: number | null;
	/** Eq. (7): G_att - 1 (%) under Example A. */
	gAttDeltaPct: number;
	amplificationGammaRatio: number;
	retentionYRatio: number;
}

/**
 * Section 4.2–4.3 & Table 26: Evaluates pairwise attention ratio A_cand / A_ctrl across
 * all 45 combinations of read rate x write rate x session-return switch lag.
 */
export function evaluateAttentionSensitivityGrid(
	candidate: AttentionRunLog,
	control: AttentionRunLog,
): AttentionSensitivityComparison {
	const candExA = convertBoundaryAttention(candidate, EXAMPLE_A_ATTENTION_RATES);
	const ctrlExA = convertBoundaryAttention(control, EXAMPLE_A_ATTENTION_RATES);

	const exampleARatio = ctrlExA.totalAttentionMinA > 0
		? candExA.totalAttentionMinA / ctrlExA.totalAttentionMinA
		: 1;

	let minRatio = Number.POSITIVE_INFINITY;
	let maxRatio = Number.NEGATIVE_INFINITY;
	let points = 0;

	for (const readTokPerMin of ATTENTION_SENSITIVITY_GRID.readRates) {
		for (const writeTokPerMin of ATTENTION_SENSITIVITY_GRID.writeRates) {
			for (const switchLagSec of ATTENTION_SENSITIVITY_GRID.switchLagsSec) {
				const r = { readTokPerMin, writeTokPerMin, switchLagSec, lambda: 1, phi: 1 };
				const ca = convertBoundaryAttention(candidate, r).totalAttentionMinA;
				const ct = convertBoundaryAttention(control, r).totalAttentionMinA;
				const ratio = ct > 0 ? ca / ct : 1;
				if (ratio < minRatio) minRatio = ratio;
				if (ratio > maxRatio) maxRatio = ratio;
				points++;
			}
		}
	}

	const gAtt = ctrlExA.attentionEfficiencyE > 0
		? candExA.attentionEfficiencyE / ctrlExA.attentionEfficiencyE
		: 1;
	const gammaRatio = ctrlExA.gamma > 0 ? candExA.gamma / ctrlExA.gamma : 1;
	const yRatio = ctrlExA.onTaskReturnY > 0 ? candExA.onTaskReturnY / ctrlExA.onTaskReturnY : 1;

	return {
		controlLabel: control.armLabel,
		candidateLabel: candidate.armLabel,
		concurrencyK: candidate.concurrencyK,
		exampleARatio: round4(exampleARatio),
		gridMinRatio: round4(minRatio),
		gridMaxRatio: round4(maxRatio),
		gridPointsEvaluated: points,
		directionStableBelowOne: maxRatio < 1,
		deltaW: candExA.binaryAcceptedW - ctrlExA.binaryAcceptedW,
		deltaContinuousQ:
			candExA.continuousMeanQ !== null && ctrlExA.continuousMeanQ !== null
				? round4(candExA.continuousMeanQ - ctrlExA.continuousMeanQ)
				: null,
		gAttDeltaPct: round2((gAtt - 1) * 100),
		amplificationGammaRatio: round4(gammaRatio),
		retentionYRatio: round4(yRatio),
	};
}

export interface CoordinatorWorkerPairingInput {
	label: string;
	coordinatorModel: string;
	workerModel: string;
	ledger: SuiteTokenLedger;
}

export interface CoordinatorWorkerPairingRow {
	label: string;
	coordinatorModel: string;
	workerModel: string;
	relativeCostRatio: number;
	costPerTaskUsd: number;
	meanQualityQ: number;
	coordinatorTokenShare: number;
	workerTokenShare: number;
	onParetoFrontier: boolean;
}

/**
 * Section 4.4, Table 10 & Figure 22: Compares coordinator-worker model pairings
 * normalized against a reference all-frontier arm (1.00x).
 */
export function analyzeCoordinatorWorkerPairings(
	pairings: CoordinatorWorkerPairingInput[],
	referenceLabel: string,
): CoordinatorWorkerPairingRow[] {
	const ref = pairings.find((p) => p.label === referenceLabel) ?? pairings.at(-1);
	const refCostPerTask =
		ref && ref.ledger.runCount > 0 ? ref.ledger.multiModelCostUsd / ref.ledger.runCount : 1;

	const rows: CoordinatorWorkerPairingRow[] = pairings.map((p) => {
		const costPerTask = p.ledger.runCount > 0 ? p.ledger.multiModelCostUsd / p.ledger.runCount : 0;
		return {
			label: p.label,
			coordinatorModel: p.coordinatorModel,
			workerModel: p.workerModel,
			relativeCostRatio: refCostPerTask > 0 ? round4(costPerTask / refCostPerTask) : 0,
			costPerTaskUsd: round4(costPerTask),
			meanQualityQ: p.ledger.meanQuality,
			coordinatorTokenShare: p.ledger.coordinatorTokenShare,
			workerTokenShare: p.ledger.workerTokenShare,
			onParetoFrontier: false,
		};
	});

	// Mark upper-left non-dominated Pareto points (lower cost, higher quality).
	for (const row of rows) {
		const dominated = rows.some(
			(other) =>
				other.label !== row.label &&
				other.costPerTaskUsd <= row.costPerTaskUsd &&
				other.meanQualityQ >= row.meanQualityQ &&
				(other.costPerTaskUsd < row.costPerTaskUsd || other.meanQualityQ > row.meanQualityQ),
		);
		row.onParetoFrontier = !dominated;
	}
	return rows.sort((a, b) => a.costPerTaskUsd - b.costPerTaskUsd);
}

// ============================================================================
// Section 5.3: Leverage Efficiency & Context Holding-Cost Paradox
// ============================================================================

export interface CapabilityHoldingCostRow {
	name: string;
	inlineTokensHc: number;
	deferredTokensHc: number;
	inlineReuseThresholdRcStar: number;
	deferredReuseThresholdRcStar: number;
	thresholdReductionFold: number;
	/** Hypothetical 1-in-N requests needed to break even (inline vs deferred). */
	inlineBreakEvenEveryNRequests: number;
	deferredBreakEvenEveryNRequests: number;
}

export interface HoldingCostAuditReport {
	capabilityCount: number;
	totalInlineTokens: number;
	totalDeferredTokens: number;
	meanInlineTokensPerCapability: number;
	meanDeferredTokensPerCapability: number;
	overallThresholdReductionFold: number;
	assumedAlphaC: number;
	assumedDeltaBarTokens: number;
	capabilities: CapabilityHoldingCostRow[];
}

/**
 * Section 5.3, Eqs. (15)-(17) & Table 11:
 * Computes context holding cost h_c and asymptotic break-even reuse threshold
 * r_c* = (alpha_c * h_c) / Delta_bar for inline vs deferred capability catalogs.
 */
export function auditCapabilityHoldingCost(
	capabilities: { name: string; inlineContent: string; deferredLine?: string }[],
	opts?: { alphaC?: number; assumedPerReuseSavingTokens?: number },
): HoldingCostAuditReport {
	const alphaC = opts?.alphaC ?? DEFAULT_TOKEN_WEIGHTS.alphaC;
	const deltaBar = opts?.assumedPerReuseSavingTokens ?? 1_000;

	let totalInline = 0;
	let totalDeferred = 0;

	const rows: CapabilityHoldingCostRow[] = capabilities.map((cap) => {
		const inlineHc = estimateTokens(cap.inlineContent);
		const deferredHc = estimateTokens(cap.deferredLine ?? `- ${cap.name}`);
		totalInline += inlineHc;
		totalDeferred += deferredHc;

		const inlineRcStar = (alphaC * inlineHc) / deltaBar;
		const deferredRcStar = (alphaC * deferredHc) / deltaBar;
		const fold = deferredRcStar > 0 ? inlineRcStar / deferredRcStar : 1;

		return {
			name: cap.name,
			inlineTokensHc: inlineHc,
			deferredTokensHc: deferredHc,
			inlineReuseThresholdRcStar: round4(inlineRcStar),
			deferredReuseThresholdRcStar: round4(deferredRcStar),
			thresholdReductionFold: round2(fold),
			inlineBreakEvenEveryNRequests: inlineRcStar > 0 ? Math.max(1, Math.round(1 / inlineRcStar)) : 0,
			deferredBreakEvenEveryNRequests: deferredRcStar > 0 ? Math.max(1, Math.round(1 / deferredRcStar)) : 0,
		};
	});

	const n = capabilities.length;
	const meanInline = n > 0 ? totalInline / n : 0;
	const meanDeferred = n > 0 ? totalDeferred / n : 0;

	return {
		capabilityCount: n,
		totalInlineTokens: totalInline,
		totalDeferredTokens: totalDeferred,
		meanInlineTokensPerCapability: round2(meanInline),
		meanDeferredTokensPerCapability: round2(meanDeferred),
		overallThresholdReductionFold: meanDeferred > 0 ? round2(meanInline / meanDeferred) : 1,
		assumedAlphaC: alphaC,
		assumedDeltaBarTokens: deltaBar,
		capabilities: rows.sort((a, b) => b.inlineTokensHc - a.inlineTokensHc),
	};
}

/**
 * Eq. (8) & (16): Finite break-even reuse count n_c* = (B_c + M_upkeep) / (Delta_bar - alpha_c * h_c / r_c).
 * Returns null if reuse rate r_c does not exceed the asymptotic threshold r_c*.
 */
export function computeFiniteBreakEvenReuses(input: {
	buildCost: number;
	upkeepCost: number;
	perReuseSaving: number;
	holdingCostTokens: number;
	reuseRateRc: number;
	alphaC?: number;
}): {
	asymptoticThresholdRcStar: number;
	canBreakEven: boolean;
	breakEvenReusesNcStar: number | null;
} {
	const alphaC = input.alphaC ?? DEFAULT_TOKEN_WEIGHTS.alphaC;
	const rcStar = input.perReuseSaving > 0 ? (alphaC * input.holdingCostTokens) / input.perReuseSaving : Infinity;
	if (input.reuseRateRc <= rcStar) {
		return {
			asymptoticThresholdRcStar: round4(rcStar),
			canBreakEven: false,
			breakEvenReusesNcStar: null,
		};
	}
	const netSavingPerReuse = input.perReuseSaving - (alphaC * input.holdingCostTokens) / input.reuseRateRc;
	return {
		asymptoticThresholdRcStar: round4(rcStar),
		canBreakEven: true,
		breakEvenReusesNcStar: round2((input.buildCost + input.upkeepCost) / netSavingPerReuse),
	};
}

// ============================================================================
// Section 6.5: Cross-Harness Pareto Frontier
// ============================================================================

export interface CrossHarnessEntry {
	harness: string;
	version: string;
	scorePct: number;
	rawTokensPerTask: number;
	weightedTauPerTask: number;
	cacheHitRate: number;
}

export interface CrossHarnessRankedEntry extends CrossHarnessEntry {
	onParetoFrontierRaw: boolean;
	onParetoFrontierWeighted: boolean;
}

/**
 * Section 6.5, Table 15 & Figure 26: Identifies harnesses on the observed Pareto frontier
 * (no other harness scores higher with fewer raw or weighted candidate tokens).
 */
export function rankCrossHarnessPareto(entries: CrossHarnessEntry[]): CrossHarnessRankedEntry[] {
	return entries
		.map((entry) => {
			const dominatedRaw = entries.some(
				(o) =>
					o.harness !== entry.harness &&
					o.rawTokensPerTask <= entry.rawTokensPerTask &&
					o.scorePct >= entry.scorePct &&
					(o.rawTokensPerTask < entry.rawTokensPerTask || o.scorePct > entry.scorePct),
			);
			const dominatedWeighted = entries.some(
				(o) =>
					o.harness !== entry.harness &&
					o.weightedTauPerTask <= entry.weightedTauPerTask &&
					o.scorePct >= entry.scorePct &&
					(o.weightedTauPerTask < entry.weightedTauPerTask || o.scorePct > entry.scorePct),
			);
			return {
				...entry,
				onParetoFrontierRaw: !dominatedRaw,
				onParetoFrontierWeighted: !dominatedWeighted,
			};
		})
		.sort((a, b) => b.scorePct - a.scorePct || a.weightedTauPerTask - b.weightedTauPerTask);
}
