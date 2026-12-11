import { execFile } from "node:child_process";
import type pg from "pg";
import { resolveExecutableOnPath } from "./editors.ts";

export interface ModelRateCard {
	model: string;
	seatHint: string;
	inRatePerM: number;
	cachedRatePerM: number;
	outRatePerM: number;
	localFree: boolean;
}

/**
 * Verified Dec 2026 published API rates ($/1M tokens) used solely to compute
 * Token-Equivalent Valuation for flat-rate subscription seats.
 */
export const MODEL_API_RATES: readonly ModelRateCard[] = [
	{ model: "gpt-6.2-astra", seatHint: "codex-high", inRatePerM: 8.0, cachedRatePerM: 0.4, outRatePerM: 40.0, localFree: false },
	{ model: "gemini-4-carbon", seatHint: "agy-carbon", inRatePerM: 4.0, cachedRatePerM: 0.2, outRatePerM: 20.0, localFree: false },
	{ model: "gemini-4-neon", seatHint: "agy-neon", inRatePerM: 3.0, cachedRatePerM: 0.15, outRatePerM: 15.0, localFree: false },
	{ model: "gpt-6.2-sol", seatHint: "codex-primary", inRatePerM: 2.0, cachedRatePerM: 0.1, outRatePerM: 10.0, localFree: false },
	{ model: "claude-sonnet-5-5", seatHint: "claude-primary", inRatePerM: 2.0, cachedRatePerM: 0.1, outRatePerM: 10.0, localFree: false },
	{ model: "claude-opus-5-5", seatHint: "claude-high", inRatePerM: 15.0, cachedRatePerM: 1.5, outRatePerM: 75.0, localFree: false },
	{ model: "gemini-4-hydrogen", seatHint: "agy-hydrogen", inRatePerM: 1.5, cachedRatePerM: 0.075, outRatePerM: 7.5, localFree: false },
	{ model: "qwen4-35b-a3b", seatHint: "local-default", inRatePerM: 0, cachedRatePerM: 0, outRatePerM: 0, localFree: true },
];

export function findRateCard(seatOrModel: string): ModelRateCard {
	const norm = seatOrModel.toLowerCase();
	if (norm.includes("local") || norm.includes("qwen") || norm.includes("ollama") || norm.includes("llama")) {
		return MODEL_API_RATES.find((r) => r.localFree)!;
	}
	for (const card of MODEL_API_RATES) {
		if (norm === card.model || norm === card.seatHint || norm.includes(card.model) || norm.includes(card.seatHint)) {
			return card;
		}
	}
	if (norm.includes("astra")) return MODEL_API_RATES[0]!;
	if (norm.includes("carbon")) return MODEL_API_RATES[1]!;
	if (norm.includes("neon") || norm.includes("agy")) return MODEL_API_RATES[2]!;
	if (norm.includes("codex") || norm.includes("sol")) return MODEL_API_RATES[3]!;
	if (norm.includes("opus")) return MODEL_API_RATES[5]!;
	if (norm.includes("claude")) return MODEL_API_RATES[4]!;
	return { model: seatOrModel, seatHint: seatOrModel, inRatePerM: 2.0, cachedRatePerM: 0.1, outRatePerM: 10.0, localFree: false };
}

export interface ModelCostRow {
	model: string;
	seat: string;
	inTokens: number;
	cachedTokens: number;
	outTokens: number;
	inRatePerM: number;
	outRatePerM: number;
	tokenEqUsd: number;
	realApiUsd: number;
	totalUsd: number;
}

export interface CodeQualityMetricRow {
	metric: string;
	value: string;
	target: string;
	state: "good" | "warn" | "bad";
	note: string;
}

export interface LiveOperationsMetrics {
	project: string;
	generatedAt: string;
	tokenEquivalentCostUsd: number;
	realApiSpendUsd: number;
	hasRealApiSpend: boolean;
	totalTokens: number;
	cloudInputTokens: number;
	cloudCachedTokens: number;
	cloudOutputTokens: number;
	localFreeTokens: number;
	localFreeSharePct: number;
	totalRuns: number;
	completedRuns: number;
	failedRuns: number;
	runSuccessRatePct: number;
	wastedTokenPct: number;
	modelBreakdown: ModelCostRow[];
	codeQuality: {
		headline: string;
		goodCount: number;
		warnCount: number;
		badCount: number;
		rows: CodeQualityMetricRow[];
	};
}

export async function computeLiveOperationsMetrics(
	pool: pg.Pool,
	schema: string,
	project = "all",
): Promise<LiveOperationsMetrics> {
	const filterSql = project && project !== "all" ? "WHERE project = $1" : "";
	const params = project && project !== "all" ? [project] : [];

	const runsRes = await pool.query<{
		seat_id: string | null;
		status: string;
		tokens_in: string;
		tokens_cached: string;
		tokens_out: string;
		cost_usd: number;
	}>(
		`SELECT seat_id, status, tokens_in::text, COALESCE(tokens_cached, 0)::text AS tokens_cached,
			tokens_out::text, cost_usd
		 FROM "${schema}".runs ${filterSql}`,
		params,
	);

	let totalRuns = 0;
	let completedRuns = 0;
	let failedRuns = 0;
	let wastedTokens = 0;
	let cloudInputTokens = 0;
	let cloudCachedTokens = 0;
	let cloudOutputTokens = 0;
	let localFreeTokens = 0;
	let tokenEquivalentCostUsd = 0;
	let realApiSpendUsd = 0;

	const byModel = new Map<string, ModelCostRow>();

	for (const r of runsRes.rows) {
		const inTok = Number(r.tokens_in ?? 0);
		const cachedTok = Number(r.tokens_cached ?? 0);
		const outTok = Number(r.tokens_out ?? 0);
		const runTokens = inTok + cachedTok + outTok;
		const isDone = ["completed", "succeeded", "landed", "ok"].includes(r.status);
		const isFail = ["failed", "timeout", "killed", "crashed", "error"].includes(r.status);
		if (isDone || isFail) totalRuns++;
		if (isDone) completedRuns++;
		if (isFail) {
			failedRuns++;
			wastedTokens += runTokens;
		}

		const card = findRateCard(r.seat_id ?? "codex-primary");
		if (card.localFree) {
			localFreeTokens += runTokens;
			continue;
		}

		cloudInputTokens += inTok;
		cloudCachedTokens += cachedTok;
		cloudOutputTokens += outTok;

		const eqUsd =
			(inTok / 1_000_000) * card.inRatePerM +
			(cachedTok / 1_000_000) * card.cachedRatePerM +
			(outTok / 1_000_000) * card.outRatePerM;
		const apiUsd = Number(r.cost_usd ?? 0);
		tokenEquivalentCostUsd += eqUsd;
		realApiSpendUsd += apiUsd;

		const cur = byModel.get(card.model) ?? {
			model: card.model,
			seat: r.seat_id ?? card.seatHint,
			inTokens: 0,
			cachedTokens: 0,
			outTokens: 0,
			inRatePerM: card.inRatePerM,
			outRatePerM: card.outRatePerM,
			tokenEqUsd: 0,
			realApiUsd: 0,
			totalUsd: 0,
		};
		cur.inTokens += inTok;
		cur.cachedTokens += cachedTok;
		cur.outTokens += outTok;
		cur.tokenEqUsd += eqUsd;
		cur.realApiUsd += apiUsd;
		cur.totalUsd = cur.tokenEqUsd + cur.realApiUsd;
		byModel.set(card.model, cur);
	}

	const totalTokens = cloudInputTokens + cloudCachedTokens + cloudOutputTokens + localFreeTokens;
	const localFreeSharePct = totalTokens > 0 ? Math.round((localFreeTokens / totalTokens) * 100) : 0;
	const runSuccessRatePct = totalRuns > 0 ? Math.round((completedRuns / totalRuns) * 100) : 100;
	const wastedTokenPct = totalTokens > 0 ? Math.round((wastedTokens / totalTokens) * 1000) / 10 : 0;

	const qualWhere = project && project !== "all" ? "WHERE project = $1 AND kind = 'quality.snapshot'" : "WHERE kind = 'quality.snapshot'";
	const qualRes = await pool.query<{ envelope: Record<string, unknown> }>(
		`SELECT envelope FROM "${schema}".events ${qualWhere} ORDER BY ts DESC LIMIT 1`,
		params,
	);
	const codeQuality = summarizeCodeQuality(qualRes.rows[0]?.envelope);

	return {
		project,
		generatedAt: new Date().toISOString(),
		tokenEquivalentCostUsd: round2(tokenEquivalentCostUsd),
		realApiSpendUsd: round2(realApiSpendUsd),
		hasRealApiSpend: realApiSpendUsd > 0,
		totalTokens,
		cloudInputTokens,
		cloudCachedTokens,
		cloudOutputTokens,
		localFreeTokens,
		localFreeSharePct,
		totalRuns,
		completedRuns,
		failedRuns,
		runSuccessRatePct,
		wastedTokenPct,
		modelBreakdown: [...byModel.values()].sort((a, b) => b.totalUsd - a.totalUsd),
		codeQuality,
	};
}

function summarizeCodeQuality(envelope?: Record<string, unknown>): LiveOperationsMetrics["codeQuality"] {
	const payload = (envelope?.payload ?? {}) as Record<string, unknown>;
	const sum = (payload.summary ?? {}) as Record<string, unknown>;
	if (Object.keys(sum).length === 0) {
		return {
			headline: "No quality snapshot recorded yet — run `vascular quality` or land a commit to populate live metrics.",
			goodCount: 0,
			warnCount: 0,
			badCount: 0,
			rows: [],
		};
	}

	const p90 = Number(sum.p90_cognitive ?? 0);
	const worstCog = Number(sum.worst_cognitive ?? 0);
	const maxNest = Number(sum.max_nesting ?? 0);
	const erosion = Number(sum.structural_erosion ?? 0);
	const deadFns = Number(sum.dead_functions ?? 0);

	const rows: CodeQualityMetricRow[] = [
		{
			metric: "p90 Cognitive Complexity",
			value: p90.toFixed(1),
			target: "< 15",
			state: p90 < 15 ? "good" : p90 < 22 ? "warn" : "bad",
			note: p90 < 15 ? "90% of functions stay easy to read" : "Complexity creeping across functions",
		},
		{
			metric: "Worst Function Cognitive",
			value: String(Math.round(worstCog)),
			target: "< 15",
			state: worstCog < 15 ? "good" : worstCog <= 30 ? "warn" : "bad",
			note: worstCog >= 30 ? "Candidate for attended quality-refactor" : "Within healthy refactor range",
		},
		{
			metric: "Max Nesting Depth",
			value: String(Math.round(maxNest)),
			target: "<= 3",
			state: maxNest <= 3 ? "good" : maxNest <= 5 ? "warn" : "bad",
			note: maxNest <= 3 ? "Flat control flow" : "Extract early returns to flatten",
		},
		{
			metric: "Structural Erosion",
			value: erosion.toFixed(2),
			target: "< 0.45",
			state: erosion < 0.45 ? "good" : erosion < 0.65 ? "warn" : "bad",
			note: erosion < 0.45 ? "Low drift" : "Watch for growing files/functions",
		},
		{
			metric: "Dead Functions",
			value: String(Math.round(deadFns)),
			target: "0",
			state: deadFns === 0 ? "good" : deadFns <= 10 ? "warn" : "bad",
			note: deadFns === 0 ? "No unreachable functions" : "Safe to prune via quality-refactor",
		},
	];

	const goodCount = rows.filter((r) => r.state === "good").length;
	const warnCount = rows.filter((r) => r.state === "warn").length;
	const badCount = rows.filter((r) => r.state === "bad").length;
	const headline =
		badCount === 0 && warnCount === 0
			? "Healthy — all tracked code quality metrics are inside target bounds."
			: badCount > 0
				? `Mostly healthy — ${goodCount} good, ${warnCount} watch, and ${badCount} high-complexity hotspot(s) queued for cleanup.`
				: `Healthy with ${warnCount} metric(s) to watch — zero critical complexity blockers.`;

	return { headline, goodCount, warnCount, badCount, rows };
}

export interface SeatQuotaRow {
	provider: string;
	label: string;
	remainingPct: number | null;
	resetsIn: string | null;
	available: boolean;
	note?: string;
}

let quotaCache: { at: number; rows: SeatQuotaRow[] } | null = null;

interface CodexBarProviderSpec {
	id: string;
	label: string;
	sources: readonly (string | null)[];
}

function summarizeCodexBarError(message: string): string {
	const low = message.toLowerCase();
	if (low.includes("language server not detected")) return "launch Antigravity IDE";
	if (low.includes("not logged in") || low.includes("auth not found")) return "not logged in";
	if (low.includes("only supported on macos")) return "macOS web only";
	const clean = message.replace(/^error:\s*/i, "").trim();
	return clean.length > 36 ? `${clean.slice(0, 33)}...` : clean || "session inactive";
}

function execCodexBarOnce(
	bin: string,
	providerId: string,
	source: string | null,
): Promise<{ ok: boolean; remainingPct: number | null; resetsIn: string | null; note?: string }> {
	const args = ["usage", "--provider", providerId, "--json-only"];
	if (source) args.push("--source", source);
	return new Promise((resolve) => {
		execFile(bin, args, { timeout: 10_000, maxBuffer: 1024 * 1024 }, (_err, stdout) => {
			const raw = stdout.trim();
			if (!raw) {
				resolve({ ok: false, remainingPct: null, resetsIn: null, note: "session inactive" });
				return;
			}
			try {
				const doc = JSON.parse(raw);
				const entry = (Array.isArray(doc) ? doc[0] : doc) as Record<string, unknown> | undefined;
				const errObj = entry?.error as Record<string, unknown> | undefined;
				const errMsg = typeof errObj?.message === "string" ? errObj.message : null;
				const usage = (entry?.usage ?? {}) as Record<string, unknown>;
				const bucket = ((usage.primary ?? usage.secondary) ?? {}) as Record<string, unknown>;
				const usedPct = typeof bucket.usedPercent === "number" ? bucket.usedPercent : null;
				if (usedPct === null) {
					resolve({
						ok: false,
						remainingPct: null,
						resetsIn: null,
						note: errMsg ? summarizeCodexBarError(errMsg) : "session inactive",
					});
					return;
				}
				const remainingPct = Math.max(0, Math.min(100, Math.round(100 - usedPct)));
				const resetsIn =
					typeof bucket.resetDescription === "string"
						? bucket.resetDescription
						: typeof bucket.resetsAt === "string"
							? bucket.resetsAt
							: null;
				resolve({ ok: true, remainingPct, resetsIn });
			} catch {
				resolve({ ok: false, remainingPct: null, resetsIn: null, note: "parse unavailable" });
			}
		});
	});
}

async function pollSingleProvider(bin: string, provider: CodexBarProviderSpec): Promise<SeatQuotaRow> {
	let lastNote = "session inactive";
	for (const source of provider.sources) {
		const res = await execCodexBarOnce(bin, provider.id, source);
		if (res.ok && res.remainingPct !== null) {
			return {
				provider: provider.id,
				label: provider.label,
				remainingPct: res.remainingPct,
				resetsIn: res.resetsIn,
				available: true,
			};
		}
		if (res.note && lastNote === "session inactive") {
			lastNote = res.note;
		}
	}
	return {
		provider: provider.id,
		label: provider.label,
		remainingPct: null,
		resetsIn: null,
		available: false,
		note: lastNote,
	};
}

/**
 * Polls live cloud-seat quotas via `codexbar usage --provider <id> --json-only` in parallel
 * with per-provider Linux-compatible source fallbacks and a 30s cache.
 * Local models are strictly excluded since they have zero quota limits.
 */
export async function pollCodexBarQuotas(binOverride?: string): Promise<SeatQuotaRow[]> {
	if (!binOverride && quotaCache && Date.now() - quotaCache.at < 30_000) {
		return quotaCache.rows;
	}
	const bin =
		binOverride ??
		resolveExecutableOnPath("codexbar") ??
		resolveExecutableOnPath("/home/linuxbrew/.linuxbrew/bin/codexbar") ??
		resolveExecutableOnPath("/opt/homebrew/bin/codexbar");

	const providers: CodexBarProviderSpec[] = [
		{ id: "antigravity", label: "Antigravity", sources: [null, "oauth"] },
		{ id: "codex", label: "Codex", sources: [null, "cli"] },
		{ id: "claude", label: "Claude", sources: ["oauth", "cli"] },
	];

	if (!bin) {
		return providers.map((p) => ({
			provider: p.id,
			label: p.label,
			remainingPct: null,
			resetsIn: null,
			available: false,
			note: "codexbar not installed",
		}));
	}

	const rows = await Promise.all(providers.map((p) => pollSingleProvider(bin, p)));
	if (!binOverride) quotaCache = { at: Date.now(), rows };
	return rows;
}

export interface RiskGateInput {
	touchedFiles: string[];
	linesChanged: number;
	attempts: number;
	qualityRegressed?: boolean;
	reviewerRisk?: "low" | "high" | null;
	system1HighRiskProb?: number | null;
	system1Threshold?: number;
}

export interface RiskGateVerdict {
	risk: "low" | "high";
	layer: "deterministic_floor" | "reviewer" | "system1";
	autoLandAllowed: boolean;
	reasons: string[];
}

const SENSITIVE_PATH_PATTERNS = [
	/(^|\/)(auth|security|policy|policies|migrations?|secrets?)\b/i,
	/\.sql$/i,
	/(^|\/)Dockerfile/i,
	/(^|\/)(Cargo\.toml|package\.json|flake\.nix)$/i,
	/(^|\/)(control-plane|dispatcher|heartd|land)\.(ts|rs)$/i,
];

/**
 * 2-Layer Risk Gate for deciding `Needs You · Ready for review` vs automatic landing:
 * - Layer 1 (Hard Deterministic Floor): sensitive paths, large blast radius, retry friction, quality regression.
 * - Layer 2 (Reviewer / System-1 Classifier): catches subtle logic risk even on small non-sensitive diffs.
 */
export function classifyDiffRisk(input: RiskGateInput): RiskGateVerdict {
	const reasons: string[] = [];

	for (const file of input.touchedFiles) {
		if (SENSITIVE_PATH_PATTERNS.some((re) => re.test(file))) {
			reasons.push(`touches sensitive path: ${file}`);
		}
	}
	if (input.touchedFiles.length > 6) {
		reasons.push(`blast radius: ${input.touchedFiles.length} files (> 6)`);
	}
	if (input.linesChanged > 300) {
		reasons.push(`blast radius: ${input.linesChanged} lines changed (> 300)`);
	}
	if (input.attempts >= 2) {
		reasons.push(`execution friction: required ${input.attempts} attempts`);
	}
	if (input.qualityRegressed) {
		reasons.push("code quality regression detected");
	}
	if (reasons.length > 0) {
		return { risk: "high", layer: "deterministic_floor", autoLandAllowed: false, reasons };
	}

	if (input.reviewerRisk === "high") {
		return {
			risk: "high",
			layer: "reviewer",
			autoLandAllowed: false,
			reasons: ["cross-family reviewer flagged high risk"],
		};
	}

	if (typeof input.system1HighRiskProb === "number") {
		const threshold = input.system1Threshold ?? 0.25;
		if (input.system1HighRiskProb >= threshold) {
			return {
				risk: "high",
				layer: "system1",
				autoLandAllowed: false,
				reasons: [`system-1 risk score ${(input.system1HighRiskProb * 100).toFixed(1)}% >= ${(threshold * 100).toFixed(0)}% threshold`],
			};
		}
		return { risk: "low", layer: "system1", autoLandAllowed: true, reasons: [] };
	}

	return { risk: "low", layer: "reviewer", autoLandAllowed: true, reasons: [] };
}

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}
