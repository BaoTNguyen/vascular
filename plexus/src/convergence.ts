import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { FactorySeatConfig } from "./dispatcher.ts";

export type FailureClass = "sandbox_infra" | "infra" | "static" | "behavioral" | "unknown";

export interface ConvergenceAttemptRecord {
	iteration: number;
	seatId: string;
	tier: "low" | "mid" | "high";
	failureClass: FailureClass;
	signature: string;
	errorSummary: string;
	candidateCommit?: string | null;
}

export type ConvergenceDecision =
	| { action: "reroute_seat"; reason: string; excludeSeatId: string }
	| { action: "iterate_with_feedback"; reason: string }
	| { action: "escalate_tier"; reason: string }
	| { action: "stop"; reason: string };

/**
 * Verifier / sandbox infrastructure failures that are seat-independent:
 * retrying on another builder seat or escalating model tier will NEVER fix these.
 */
const SANDBOX_INFRA_PATTERNS: RegExp[] = [
	/sandbox infra failure/i,
	/exit=(?:125|137)\b/i,
	/signal:\s*9\b/i,
	/\bSIGKILL\b/,
	/cannot allocate memory/i,
	/read-only file system/i,
	/\bEROFS\b/,
	/no default toolchain configured/i,
	/\[sandbox-probe\]/i,
	/process didn't exit successfully:.*rustc/i,
];

const INFRA_PATTERNS: RegExp[] = [
	/authentication required/i,
	/please visit the url to log in/i,
	/econnrefused/i,
	/enotfound/i,
	/request timed out/i,
	/workspace routing discovery failed/i,
	/cannot find module/i,
	/host executable was not found/i,
	/profile:\s*data\//i,
	/permission denied/i,
	/sandbox.*faulted/i,
	/status=crashed/i,
	/status=superseded/i,
	/\bsuperseded\b/i,
	/401 unauthorized/i,
	/403 forbidden/i,
];

const STATIC_PATTERNS: RegExp[] = [
	/\berror TS\d+:/,
	/\berror\[E\d+\]:/,
	/\bSyntaxError:/,
	/\bTypeError:/,
	/\bReferenceError:/,
	/cannot find name/i,
	/is not assignable to type/i,
	/compile error/i,
	/build failed/i,
];

const BEHAVIORAL_PATTERNS: RegExp[] = [
	/assertionerror/i,
	/expected .* to (equal|be|match|contain)/i,
	/lymph blocking check failed/i,
	/oracle failed/i,
	/verify_cmd failed/i,
	/\btest.*failed\b/i,
	/builder produced empty diff/i,
];

/**
 * Deterministically classifies a failure message without using an LLM.
 */
export function classifyFailure(rawError: string): FailureClass {
	const text = (rawError ?? "").trim();
	if (!text) return "unknown";
	for (const re of SANDBOX_INFRA_PATTERNS) {
		if (re.test(text)) return "sandbox_infra";
	}
	for (const re of INFRA_PATTERNS) {
		if (re.test(text)) return "infra";
	}
	for (const re of STATIC_PATTERNS) {
		if (re.test(text)) return "static";
	}
	for (const re of BEHAVIORAL_PATTERNS) {
		if (re.test(text)) return "behavioral";
	}
	return "unknown";
}

/**
 * Normalizes noisy tokens (timestamps, hex hashes, temp paths, PIDs, line numbers)
 * and hashes the failure into a stable 12-char signature for progress detection.
 */
export function normalizeFailureSignature(rawError: string): string {
	const normalized = (rawError ?? "")
		.toLowerCase()
		.replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?/g, "<ts>")
		.replace(/sha256:[0-9a-f]{8,64}/g, "<sha>")
		.replace(/\b[0-9a-f]{12,64}\b/g, "<hex>")
		.replace(/\/tmp\/[^\s:'"]+/g, "<tmp>")
		.replace(/\bpid[=:\s]+\d+\b/g, "pid=<n>")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 600);
	return createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

/**
 * Deterministic finite-state transition for a milestone convergence loop.
 */
export function decideNextAction(input: {
	history: ConvergenceAttemptRecord[];
	latest: ConvergenceAttemptRecord;
	maxIterations: number;
	hasHigherTier: boolean;
	hasAlternateSeatInTier: boolean;
}): ConvergenceDecision {
	const { history, latest, maxIterations, hasHigherTier, hasAlternateSeatInTier } = input;

	// 0. Seat-independent sandbox/verifier infra failure: stop immediately (never burn a2/a3 retries).
	if (latest.failureClass === "sandbox_infra") {
		return {
			action: "stop",
			reason: `sandbox/verifier infra failure (${latest.signature}): ${latest.errorSummary}`,
		};
	}

	// 1. Seat-specific infrastructure/auth/harness failure: never burn a code-iteration retry on the same broken seat.
	if (latest.failureClass === "infra") {
		if (hasAlternateSeatInTier) {
			return {
				action: "reroute_seat",
				excludeSeatId: latest.seatId,
				reason: `infra failure on ${latest.seatId} (${latest.signature}); rerouting to alternate seat`,
			};
		}
		if (hasHigherTier) {
			return {
				action: "escalate_tier",
				reason: `infra failure on ${latest.seatId} with no alternate seat in tier ${latest.tier}`,
			};
		}
		return {
			action: "stop",
			reason: `infra failure on ${latest.seatId}: ${latest.errorSummary}`,
		};
	}

	// 2. Hard iteration budget cap.
	if (latest.iteration >= maxIterations) {
		return {
			action: "stop",
			reason: `reached max convergence iterations (${maxIterations}): ${latest.errorSummary}`,
		};
	}

	// 3. Same failure signature repeated -> not making progress on current seat/tier.
	const priorSameSig = history.filter((h) => h.signature === latest.signature).length;
	if (priorSameSig >= 1) {
		if (hasHigherTier) {
			return {
				action: "escalate_tier",
				reason: `failure signature ${latest.signature} repeated; escalating tier`,
			};
		}
		return {
			action: "stop",
			reason: `same failure repeated (${latest.signature}) with no higher tier: ${latest.errorSummary}`,
		};
	}

	// 4. New failure signature -> peeling the onion (monotonic progress); iterate with exact feedback.
	return {
		action: "iterate_with_feedback",
		reason: `new ${latest.failureClass} failure (${latest.signature}); feeding error output into iteration ${latest.iteration + 1}`,
	};
}

/**
 * Builds the error-carrying prompt for iteration N+1 so the worker fixes the next layer
 * instead of repeating previous mistakes.
 */
export function buildIterationPrompt(
	baseSpec: string,
	history: ConvergenceAttemptRecord[],
	verifyCmd?: string,
): string {
	const parts: string[] = [baseSpec];
	if (verifyCmd?.trim()) {
		parts.push(
			`VERIFICATION ORACLE (must exit 0 before finishing):\n\`\`\`sh\n${verifyCmd.trim()}\n\`\`\``,
		);
	}
	if (history.length > 0) {
		const recent = history.slice(-3);
		const lines = recent.map(
			(h) =>
				`- Iteration ${h.iteration} (${h.seatId}, ${h.failureClass}, sig=${h.signature}): ${h.errorSummary.slice(0, 600)}`,
		);
		parts.push(
			[
				"PREVIOUS ATTEMPTS & ORACLE FAILURES (do not repeat these; fix the remaining failure while keeping earlier fixes intact):",
				...lines,
			].join("\n"),
		);
	}
	return parts.join("\n\n");
}

export interface SeatPreflightResult {
	ok: boolean;
	reason?: string;
	checkedAt: number;
}

const preflightCache = new Map<string, SeatPreflightResult>();
const PREFLIGHT_TTL_MS = 60_000;

export function clearPreflightCache(): void {
	preflightCache.clear();
}

/**
 * Fast, cached seat health preflight. Prevents wasting goal attempts on unauthenticated
 * cloud seats (e.g. missing sandbox credential file) or unreachable endpoints.
 */
export function checkSeatPreflight(
	seat: FactorySeatConfig,
	vascularHome: string,
	now = Date.now(),
): SeatPreflightResult {
	const cacheKey = `${vascularHome}::${seat.seatId}::${seat.vendor}`;
	const cached = preflightCache.get(cacheKey);
	if (cached && now - cached.checkedAt < PREFLIGHT_TTL_MS) {
		return cached;
	}

	const save = (ok: boolean, reason?: string): SeatPreflightResult => {
		const res: SeatPreflightResult = { ok, reason, checkedAt: now };
		preflightCache.set(cacheKey, res);
		return res;
	};

	// Built-in command/local seats do not need cloud seat credential files.
	if (seat.vendor === "command" || seat.vendor === "local" || seat.vendor === "pi") {
		return save(true);
	}

	const seatDir = join(vascularHome, "seats", seat.seatId);
	const credCandidates =
		seat.vendor === "codex"
			? ["auth.json", ".credentials.json"]
			: seat.vendor === "claude-code"
				? [".credentials.json"]
				: ["credentials.json", ".credentials.json", "auth.json"];

	const hasCred = credCandidates.some((file) => {
		const p = join(seatDir, file);
		try {
			return existsSync(p) && statSync(p).isFile() && statSync(p).size > 0;
		} catch {
			return false;
		}
	});

	if (!hasCred) {
		return save(
			false,
			`seat ${seat.seatId} (${seat.vendor}) has no sandbox credential file in ${seatDir}`,
		);
	}
	return save(true);
}
