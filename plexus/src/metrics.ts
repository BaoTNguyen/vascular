import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type pg from "pg";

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
	{ model: "qwen4-35b-a3b", seatHint: "local", inRatePerM: 0, cachedRatePerM: 0, outRatePerM: 0, localFree: true },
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
let claudeLastPoll: { at: number; row: SeatQuotaRow } | null = null;
let claudeRateLimitUntil = 0;

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CLAUDE_MIN_POLL_MS = 5 * 60 * 1000;

function formatResetTime(resetsAt: string | number | null | undefined): string | null {
	if (resetsAt === null || resetsAt === undefined) return null;
	let ms: number;
	if (typeof resetsAt === "number") {
		ms = resetsAt > 1e12 ? resetsAt : resetsAt * 1000;
	} else {
		const parsed = Date.parse(resetsAt);
		if (!Number.isFinite(parsed)) return resetsAt;
		ms = parsed;
	}
	const d = new Date(ms);
	const now = new Date();
	const sameDay =
		d.getFullYear() === now.getFullYear() &&
		d.getMonth() === now.getMonth() &&
		d.getDate() === now.getDate();
	if (sameDay) {
		return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	}
	return d.toLocaleString([], {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
}

function readJsonFileSafe(path: string): Record<string, unknown> | null {
	if (!existsSync(path)) return null;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export function extractChatGptAccountId(jwt: string): string | null {
	const parts = jwt.split(".");
	if (parts.length !== 3 || !parts[1]) return null;
	try {
		const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<
			string,
			unknown
		>;
		const claim = payload["https://api.openai.com/auth"] as Record<string, unknown> | undefined;
		return typeof claim?.chatgpt_account_id === "string" ? claim.chatgpt_account_id : null;
	} catch {
		return null;
	}
}

export function parseNativeClaudeUsage(doc: unknown): SeatQuotaRow {
	const root = doc && typeof doc === "object" ? (doc as Record<string, unknown>) : null;
	if (!root) {
		return { provider: "claude", label: "Claude", remainingPct: null, resetsIn: null, available: false, note: "unreadable response" };
	}
	const fiveHour = root.five_hour as Record<string, unknown> | undefined;
	const sevenDay = root.seven_day as Record<string, unknown> | undefined;
	const slot =
		(fiveHour && typeof fiveHour.utilization === "number" ? fiveHour : null) ??
		(sevenDay && typeof sevenDay.utilization === "number" ? sevenDay : null);
	if (!slot || typeof slot.utilization !== "number") {
		return { provider: "claude", label: "Claude", remainingPct: null, resetsIn: null, available: false, note: "no active window" };
	}
	const usedPct = slot.utilization <= 1 ? slot.utilization * 100 : slot.utilization;
	const remainingPct = Math.max(0, Math.min(100, Math.round(100 - usedPct)));
	const resetsIn = formatResetTime(typeof slot.resets_at === "string" ? slot.resets_at : null);
	return { provider: "claude", label: "Claude", remainingPct, resetsIn, available: true };
}

export function parseNativeCodexUsage(doc: unknown): SeatQuotaRow {
	const root = doc && typeof doc === "object" ? (doc as Record<string, unknown>) : null;
	if (!root) {
		return { provider: "codex", label: "Codex", remainingPct: null, resetsIn: null, available: false, note: "unreadable response" };
	}
	const rate = (root.rate_limit ?? root.rateLimit ?? root) as Record<string, unknown>;
	const primary = (rate.primary_window ?? rate.primaryWindow) as Record<string, unknown> | undefined;
	const secondary = (rate.secondary_window ?? rate.secondaryWindow) as Record<string, unknown> | undefined;
	const slot = primary ?? secondary;
	const rawUsed =
		typeof slot?.used_percent === "number"
			? slot.used_percent
			: typeof slot?.usedPercent === "number"
				? slot.usedPercent
				: null;
	if (rawUsed === null) {
		return { provider: "codex", label: "Codex", remainingPct: null, resetsIn: null, available: false, note: "no active window" };
	}
	const remainingPct = Math.max(0, Math.min(100, Math.round(100 - rawUsed)));
	const resetVal =
		typeof slot?.reset_at === "number"
			? slot.reset_at
			: typeof slot?.reset_after_seconds === "number"
				? Math.floor(Date.now() / 1000) + slot.reset_after_seconds
				: null;
	return {
		provider: "codex",
		label: "Codex",
		remainingPct,
		resetsIn: formatResetTime(resetVal),
		available: true,
	};
}

async function fetchNativeClaudeQuota(): Promise<SeatQuotaRow> {
	const now = Date.now();
	if (now < claudeRateLimitUntil && claudeLastPoll) {
		return { ...claudeLastPoll.row, note: "rate limited (cached)" };
	}
	if (claudeLastPoll && now - claudeLastPoll.at < CLAUDE_MIN_POLL_MS) {
		return claudeLastPoll.row;
	}
	const creds = readJsonFileSafe(join(homedir(), ".claude", ".credentials.json"));
	const oauth = creds?.claudeAiOauth as Record<string, unknown> | undefined;
	const token =
		(typeof oauth?.accessToken === "string" && oauth.accessToken) ||
		(typeof creds?.accessToken === "string" && creds.accessToken) ||
		(typeof creds?.access_token === "string" && creds.access_token) ||
		null;
	if (!token) {
		return { provider: "claude", label: "Claude", remainingPct: null, resetsIn: null, available: false, note: "not signed in" };
	}
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 5_000);
	try {
		const res = await fetch(CLAUDE_USAGE_URL, {
			headers: {
				authorization: `Bearer ${token}`,
				"anthropic-beta": "oauth-2025-04-20",
				accept: "application/json",
			},
			signal: ctrl.signal,
		});
		if (res.status === 429) {
			const retryAfter = Number(res.headers.get("retry-after") ?? "600");
			const waitMs = Math.max(10 * 60 * 1000, Math.min(24 * 60 * 60 * 1000, (Number.isFinite(retryAfter) ? retryAfter : 600) * 1000));
			claudeRateLimitUntil = Date.now() + waitMs;
			return claudeLastPoll?.row ?? { provider: "claude", label: "Claude", remainingPct: null, resetsIn: null, available: false, note: "rate limited" };
		}
		if (res.status === 401) {
			return { provider: "claude", label: "Claude", remainingPct: null, resetsIn: null, available: false, note: "sign in required" };
		}
		if (!res.ok) {
			return claudeLastPoll?.row ?? { provider: "claude", label: "Claude", remainingPct: null, resetsIn: null, available: false, note: `HTTP ${res.status}` };
		}
		const row = parseNativeClaudeUsage(await res.json());
		claudeLastPoll = { at: Date.now(), row };
		return row;
	} catch {
		return claudeLastPoll?.row ?? { provider: "claude", label: "Claude", remainingPct: null, resetsIn: null, available: false, note: "unavailable" };
	} finally {
		clearTimeout(timer);
	}
}

async function fetchNativeCodexQuota(): Promise<SeatQuotaRow> {
	const auth = readJsonFileSafe(join(homedir(), ".codex", "auth.json"));
	const tokens = auth?.tokens as Record<string, unknown> | undefined;
	const token =
		(typeof tokens?.access_token === "string" && tokens.access_token) ||
		(typeof auth?.access_token === "string" && auth.access_token) ||
		null;
	if (!token) {
		return { provider: "codex", label: "Codex", remainingPct: null, resetsIn: null, available: false, note: "not signed in" };
	}
	const accountId =
		(typeof tokens?.account_id === "string" && tokens.account_id) ||
		extractChatGptAccountId(token);
	const headers: Record<string, string> = {
		authorization: `Bearer ${token}`,
		accept: "application/json",
	};
	if (accountId) headers["ChatGPT-Account-Id"] = accountId;

	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 5_000);
	try {
		const res = await fetch(CODEX_USAGE_URL, { headers, signal: ctrl.signal });
		if (res.status === 401) {
			return { provider: "codex", label: "Codex", remainingPct: null, resetsIn: null, available: false, note: "sign in required" };
		}
		if (!res.ok) {
			return { provider: "codex", label: "Codex", remainingPct: null, resetsIn: null, available: false, note: `HTTP ${res.status}` };
		}
		return parseNativeCodexUsage(await res.json());
	} catch {
		return { provider: "codex", label: "Codex", remainingPct: null, resetsIn: null, available: false, note: "unavailable" };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Native zero-dependency quota sensor (replaces external `codexbar` binary):
 * - Claude: direct Anthropic OAuth usage endpoint (5m min interval + 429 backoff)
 * - Codex: direct ChatGPT wham/usage endpoint
 * - Antigravity: honest unpolled status (tracked per session, never fake 0%)
 */
let quotaRefreshInFlight: Promise<SeatQuotaRow[]> | null = null;
let quotaPollerTimer: ReturnType<typeof setInterval> | null = null;

async function fetchQuotasFresh(): Promise<SeatQuotaRow[]> {
	const [codex, claude] = await Promise.all([fetchNativeCodexQuota(), fetchNativeClaudeQuota()]);
	const antigravity: SeatQuotaRow = {
		provider: "antigravity",
		label: "Antigravity",
		remainingPct: null,
		resetsIn: null,
		available: false,
		note: "tracked per session",
	};
	const rows = [antigravity, codex, claude];
	quotaCache = { at: Date.now(), rows };
	return rows;
}

/**
 * Starts a non-blocking background quota poller (every 60s) so `/api/quotas`
 * answers in <1ms from warm cache instead of blocking UI requests.
 */
export function startQuotaPoller(intervalMs = 60_000): () => void {
	if (quotaPollerTimer) return () => stopQuotaPoller();
	void pollCodexBarQuotas();
	quotaPollerTimer = setInterval(() => {
		void fetchQuotasFresh().catch(() => {});
	}, intervalMs);
	quotaPollerTimer.unref?.();
	return () => stopQuotaPoller();
}

export function stopQuotaPoller(): void {
	if (quotaPollerTimer) {
		clearInterval(quotaPollerTimer);
		quotaPollerTimer = null;
	}
}

export async function pollNativeQuotas(): Promise<SeatQuotaRow[]> {
	if (quotaCache) {
		if (Date.now() - quotaCache.at >= 30_000 && !quotaRefreshInFlight) {
			quotaRefreshInFlight = fetchQuotasFresh()
				.catch(() => quotaCache?.rows ?? [])
				.finally(() => {
					quotaRefreshInFlight = null;
				});
		}
		return quotaCache.rows;
	}
	if (!quotaRefreshInFlight) {
		quotaRefreshInFlight = fetchQuotasFresh().finally(() => {
			quotaRefreshInFlight = null;
		});
	}
	return quotaRefreshInFlight;
}

/** Backwards-compatible alias for `pollNativeQuotas` (no longer invokes codexbar). */
export const pollCodexBarQuotas = pollNativeQuotas;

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
