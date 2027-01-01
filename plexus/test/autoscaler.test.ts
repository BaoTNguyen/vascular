import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { classifyFailure } from "../src/convergence.ts";
import { computeElasticSandboxLimits, HostAutoscaler, parseFactoryRoutingConfig, readHostResources } from "../src/index.ts";

test("computeElasticSandboxLimits derives burstable limits from host hardware and respects role ceilings", () => {
	const bigHost = { totalMemMb: 65_536, availableMemMb: 48_000, cpuCount: 16, load1m: 1.0 };
	const limits = computeElasticSandboxLimits({
		host: bigHost,
		ceiling: { memory_mb: 8192, cpus: 8, pids: 2048, disk_mb: 4096, nofile: 8192, timeout_s: 3600 },
	});
	assert.equal(limits.memory_mb, 8192);
	assert.equal(limits.cpus, 8);
	assert.equal(limits.timeout_s, 3600);

	// Smaller 8 GB / 4-core host: caps memory at 50% (4096 MB) and cpus at 4.
	const smallHost = { totalMemMb: 8192, availableMemMb: 6000, cpuCount: 4, load1m: 0.5 };
	const smallLimits = computeElasticSandboxLimits({
		host: smallHost,
		ceiling: { memory_mb: 8192, cpus: 8, timeout_s: 3600 },
	});
	assert.equal(smallLimits.memory_mb, 4096);
	assert.equal(smallLimits.cpus, 4);

	const live = readHostResources();
	assert.ok(live.totalMemMb >= 256);
	assert.ok(live.cpuCount >= 1);
});

test("HostAutoscaler scales up under headroom, applies memory/CPU backpressure, never starves minConcurrency, and resumes on recovery", async () => {
	let host = { totalMemMb: 32_768, availableMemMb: 20_000, cpuCount: 12, load1m: 2.0 };
	const scaler = new HostAutoscaler({
		minConcurrency: 1,
		maxConcurrency: 8,
		reserveMemMb: 2048,
		memPerSandboxMb: 1536,
		maxLoadRatio: 1.5,
		readHost: () => host,
	});

	// Plenty of headroom -> allows dispatch up to maxConcurrency.
	const d1 = scaler.evaluate(2);
	assert.equal(d1.allowDispatch, true);
	assert.equal(d1.targetConcurrency, 8);

	// Memory pressure: blocks additional sandboxes when inFlight >= 1, but never blocks inFlight = 0.
	host = { totalMemMb: 32_768, availableMemMb: 1024, cpuCount: 12, load1m: 2.0 };
	assert.equal(scaler.evaluate(0).allowDispatch, true);
	const memBlocked = scaler.evaluate(1);
	assert.equal(memBlocked.allowDispatch, false);
	assert.match(memBlocked.reason, /memory backpressure/);

	// CPU pressure: load 24.0 on 12 cores (ratio 2.0 > 1.5) -> blocks additional sandboxes.
	host = { totalMemMb: 32_768, availableMemMb: 20_000, cpuCount: 12, load1m: 24.0 };
	const cpuBlocked = scaler.evaluate(1);
	assert.equal(cpuBlocked.allowDispatch, false);
	assert.match(cpuBlocked.reason, /CPU backpressure/);

	// waitForCapacity emits onBackpressure once and resolves immediately once host recovers.
	let backpressureCalls = 0;
	setTimeout(() => {
		host = { totalMemMb: 32_768, availableMemMb: 16_000, cpuCount: 12, load1m: 2.0 };
	}, 40);
	const waited = await scaler.waitForCapacity(() => 1, {
		pollMs: 15,
		maxWaitMs: 2_000,
		onBackpressure: () => {
			backpressureCalls += 1;
		},
	});
	assert.equal(backpressureCalls, 1);
	assert.equal(waited.allowDispatch, true);
});

test("parseFactoryRoutingConfig reads [roles.*.max_limits] from real factory.toml and classifyFailure treats superseded as infra", () => {
	const raw = readFileSync(fileURLToPath(new URL("../../factory.toml", import.meta.url)), "utf8");
	const cfg = parseFactoryRoutingConfig(raw);
	assert.equal(cfg.roles["builder-high"]?.maxLimits?.memory_mb, 8192);
	assert.equal(cfg.roles["builder-high"]?.maxLimits?.cpus, 8);
	assert.equal(cfg.roles["builder-high"]?.maxLimits?.timeout_s, 3600);
	assert.equal(classifyFailure("lymph check status=superseded"), "infra");
});
