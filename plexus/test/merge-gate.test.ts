import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateCircuitBreaker } from "../src/land.ts";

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
