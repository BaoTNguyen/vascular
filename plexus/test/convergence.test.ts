import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	buildIterationPrompt,
	checkSeatPreflight,
	classifyFailure,
	clearPreflightCache,
	decideNextAction,
	normalizeFailureSignature,
	type ConvergenceAttemptRecord,
} from "../src/convergence.ts";

test("classifyFailure separates infra, static, and behavioral errors deterministically", () => {
	assert.equal(classifyFailure("Authentication required. Please visit the URL to log in"), "infra");
	assert.equal(classifyFailure("connect ECONNREFUSED /tmp/heartd.sock"), "infra");
	assert.equal(classifyFailure("src/dispatcher.ts(610,12): error TS2322: Type 'string' is not assignable"), "static");
	assert.equal(classifyFailure("AssertionError: expected 1 to equal 2"), "behavioral");
	assert.equal(classifyFailure("lymph blocking check failed"), "behavioral");
});

test("normalizeFailureSignature strips timestamps/hashes and stays stable across runs", () => {
	const a = normalizeFailureSignature("2026-12-30T04:21:39.170Z error sha256:deadbeef12345678 pid=4212 failed");
	const b = normalizeFailureSignature("2026-12-30T09:55:01.001Z error sha256:cafebabe87654321 pid=9911 failed");
	const c = normalizeFailureSignature("2026-12-30T09:55:01.001Z completely different error");
	assert.equal(a, b);
	assert.notEqual(a, c);
});

test("decideNextAction reroutes on infra, iterates on new errors, and escalates on repeated signatures", () => {
	const infraRec: ConvergenceAttemptRecord = {
		iteration: 1,
		seatId: "agy-neon",
		tier: "mid",
		failureClass: "infra",
		signature: "aaa111",
		errorSummary: "Authentication required",
	};
	const d1 = decideNextAction({
		history: [],
		latest: infraRec,
		maxIterations: 5,
		hasHigherTier: true,
		hasAlternateSeatInTier: true,
	});
	assert.equal(d1.action, "reroute_seat");

	const err1: ConvergenceAttemptRecord = {
		iteration: 1,
		seatId: "codex-primary",
		tier: "mid",
		failureClass: "static",
		signature: "sig1",
		errorSummary: "error TS2322",
	};
	const d2 = decideNextAction({
		history: [],
		latest: err1,
		maxIterations: 5,
		hasHigherTier: true,
		hasAlternateSeatInTier: true,
	});
	assert.equal(d2.action, "iterate_with_feedback");

	const err1Repeat: ConvergenceAttemptRecord = {
		...err1,
		iteration: 2,
	};
	const d3 = decideNextAction({
		history: [err1],
		latest: err1Repeat,
		maxIterations: 5,
		hasHigherTier: true,
		hasAlternateSeatInTier: true,
	});
	assert.equal(d3.action, "escalate_tier");

	const d4 = decideNextAction({
		history: [err1],
		latest: err1Repeat,
		maxIterations: 5,
		hasHigherTier: false,
		hasAlternateSeatInTier: false,
	});
	assert.equal(d4.action, "stop");
});

test("buildIterationPrompt attaches verify_cmd oracle and prior failure feedback", () => {
	const prompt = buildIterationPrompt(
		"Fix login",
		[
			{
				iteration: 1,
				seatId: "codex-primary",
				tier: "mid",
				failureClass: "behavioral",
				signature: "abc123",
				errorSummary: "Expected 200 got 401",
			},
		],
		"npm test -- login.test.ts",
	);
	assert.match(prompt, /VERIFICATION ORACLE/);
	assert.match(prompt, /npm test -- login\.test\.ts/);
	assert.match(prompt, /Expected 200 got 401/);
});

test("checkSeatPreflight validates cloud seat credentials and caches results", () => {
	clearPreflightCache();
	const dir = mkdtempSync(join(tmpdir(), "vascular-preflight-"));
	try {
		const missing = checkSeatPreflight(
			{ seatId: "agy-neon", vendor: "agy", maxConcurrency: 2 },
			dir,
		);
		assert.equal(missing.ok, false);

		mkdirSync(join(dir, "seats", "codex-high"), { recursive: true });
		writeFileSync(join(dir, "seats", "codex-high", "auth.json"), '{"token":"ok"}');
		const ok = checkSeatPreflight(
			{ seatId: "codex-high", vendor: "codex", maxConcurrency: 2 },
			dir,
		);
		assert.equal(ok.ok, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
