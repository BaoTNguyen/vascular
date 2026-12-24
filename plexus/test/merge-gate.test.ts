import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateCircuitBreaker, evaluateMergeGate } from "../src/land.ts";

describe("evaluateMergeGate", () => {
	it("auto-merges internal refactors and bugfixes when CI and review pass", () => {
		const res = evaluateMergeGate({
			touchedFiles: ["plexus/src/pulse.ts", "plexus/test/pulse.test.ts"],
			ciPassed: true,
			crossFamilyReviewPassed: true,
		});
		assert.equal(res.action, "auto_merge");
	});

	it("asks before merge on visual/UX taste changes", () => {
		const res = evaluateMergeGate({
			touchedFiles: ["web/src/lib/views/OpsView.svelte"],
			ciPassed: true,
			crossFamilyReviewPassed: true,
		});
		assert.equal(res.action, "ask_before_merge");
		assert.deepEqual(res.triggers, ["taste_ux"]);
	});

	it("asks before merge on external/irreversible boundaries, trade-offs, and human obligations", () => {
		const res = evaluateMergeGate({
			touchedFiles: ["contracts/ts/src/envelope.ts"],
			ciPassed: true,
			crossFamilyReviewPassed: true,
			deviatedFromPlan: true,
			humanObligations: ["Rotate webhook secret in staging"],
		});
		assert.equal(res.action, "ask_before_merge");
		assert.deepEqual(res.triggers, [
			"external_or_irreversible",
			"unresolved_tradeoff",
			"human_obligation",
		]);
	});

	it("holds merge when CI or cross-family review has not passed", () => {
		const res = evaluateMergeGate({
			touchedFiles: ["plexus/src/pulse.ts"],
			ciPassed: false,
			crossFamilyReviewPassed: true,
		});
		assert.equal(res.action, "hold_verification");
	});
});

describe("evaluateCircuitBreaker", () => {
	it("trips on >= 15m stall", () => {
		const res = evaluateCircuitBreaker({
			minutesSinceLastProgress: 16,
			consecutiveVerificationFailures: 0,
		});
		assert.equal(res.tripped, true);
		assert.equal(res.kind, "stalled");
	});

	it("trips on 2 consecutive verification failures", () => {
		const res = evaluateCircuitBreaker({
			minutesSinceLastProgress: 2,
			consecutiveVerificationFailures: 2,
		});
		assert.equal(res.tripped, true);
		assert.equal(res.kind, "verification_failed");
	});

	it("stays quiet for healthy runs", () => {
		const res = evaluateCircuitBreaker({
			minutesSinceLastProgress: 4,
			consecutiveVerificationFailures: 1,
		});
		assert.equal(res.tripped, false);
	});
});
