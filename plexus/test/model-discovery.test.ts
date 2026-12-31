import assert from "node:assert/strict";
import test from "node:test";
import { parseFactoryRoutingConfig } from "../src/dispatcher.ts";
import { parseNativeClaudeUsage, parseNativeCodexUsage } from "../src/metrics.ts";
import {
	ModelDiscoveryService,
	parseAgyModelsOutput,
	parseCodexModelsCache,
	stripEffortSuffix,
} from "../src/model-discovery.ts";

test("parseCodexModelsCache extracts visible Codex models and skips hidden ones", () => {
	const sample = JSON.stringify({
		models: [
			{ slug: "gpt-6.3-astra", visibility: "list" },
			{ slug: "gpt-6.2-sol", visibility: "list" },
			{ slug: "gpt-reserve", visibility: "hide" },
			{ slug: "codex-auto-review", visibility: "hide" },
			{ slug: "gpt-6.3-astra", visibility: "list" },
		],
	});
	assert.deepEqual(parseCodexModelsCache(sample), [
		{ model: "gpt-6.3-astra", vendor: "codex" },
		{ model: "gpt-6.2-sol", vendor: "codex" },
	]);
});

test("stripEffortSuffix removes low/medium/high/xhigh suffixes cleanly", () => {
	assert.equal(stripEffortSuffix("gemini-4-neon-medium"), "gemini-4-neon");
	assert.equal(stripEffortSuffix("gemini-4-neon-xhigh"), "gemini-4-neon");
	assert.equal(stripEffortSuffix("claude-opus-5-5-high"), "claude-opus-5-5");
	assert.equal(stripEffortSuffix("qwen4-35b-a3b"), "qwen4-35b-a3b");
});

test("parseAgyModelsOutput deduplicates effort levels and excludes orchestrator models", () => {
	const sample = [
		"Fetching available models...",
		"gemini-4-neon-high\tGemini Neon (High)",
		"gemini-4-neon-medium\tGemini Neon (Medium)",
		"gemini-4-neon-low\tGemini Neon (Low)",
		"gemini-helium-xhigh\tGemini Helium (XHigh)",
		"gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
		"claude-opus-5-5-high\tClaude Opus 5.5 (High)",
		"claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
	].join("\n");

	const parsed = parseAgyModelsOutput(sample);
	assert.deepEqual(parsed, [
		{ model: "gemini-4-neon", vendor: "agy" },
		{ model: "gemini-helium", vendor: "agy" },
		{ model: "claude-opus-5-5", vendor: "claude-code" },
	]);
});

test("ModelDiscoveryService merges live llama-swap and agy models with factory.toml pinned defaults", async () => {
	const routing = parseFactoryRoutingConfig(`
[seats.agy-neon]
vendor = "agy"
model = "gemini-4-neon"
[seats.local]
vendor = "local"
model = "qwen4-35b-a3b"
[roles.chief]
fallback_chain = ["agy-neon", "local"]
`);
	const svc = new ModelDiscoveryService({
		routing,
		probeLocal: async () => [
			{ model: "qwen4-35b-a3b", loaded: true, endpoint: "http://127.0.0.1:8001/v1" },
			{ model: "nemotron-3.5-lightning-30b-a3b", loaded: false, endpoint: "http://127.0.0.1:8001/v1" },
		],
		probeAgy: async () => [
			{ model: "gemini-4-neon", vendor: "agy" },
			{ model: "gemini-helium", vendor: "agy" },
		],
	});

	const snap = await svc.refreshNow();
	assert.equal(snap.models[0]?.model, "gemini-4-neon");
	assert.equal(snap.models[0]?.isDefault, true);
	assert.equal(snap.models[1]?.model, "qwen4-35b-a3b");
	assert.equal(snap.models[1]?.loaded, true);
	assert.ok(snap.models.some((m) => m.model === "gemini-helium" && m.source === "agy-cli"));
	assert.ok(snap.models.some((m) => m.model === "nemotron-3.5-lightning-30b-a3b" && m.source === "llama-swap"));
	// No duplicate gemini-4-neon or qwen4-35b-a3b
	assert.equal(snap.models.filter((m) => m.model === "gemini-4-neon").length, 1);
	assert.equal(snap.models.filter((m) => m.model === "qwen4-35b-a3b").length, 1);
});

test("parseNativeClaudeUsage and parseNativeCodexUsage parse live vendor shapes without codexbar", () => {
	const claude = parseNativeClaudeUsage({
		five_hour: { utilization: 12, resets_at: "2026-12-29T06:00:00Z" },
	});
	assert.equal(claude.available, true);
	assert.equal(claude.remainingPct, 88);
	assert.ok(claude.resetsIn);

	const codex = parseNativeCodexUsage({
		rate_limit: {
			primary_window: { used_percent: 2, reset_after_seconds: 3600 },
		},
	});
	assert.equal(codex.available, true);
	assert.equal(codex.remainingPct, 98);
	assert.ok(codex.resetsIn);
});
