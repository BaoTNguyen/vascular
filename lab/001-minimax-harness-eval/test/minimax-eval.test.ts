import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_CAPILLARIES_SKILLS_DIR, loadCapillariesSkills } from "../../../plexus/src/capillaries.ts";
import {
	extractProviderUsage,
	extractSseProviderUsage,
	loadGatewayLedgerJsonl,
	parseGatewayRouteContext,
	startMeteredGateway,
} from "../lib/metered-gateway.ts";
import {
	analyzeCoordinatorWorkerPairings,
	auditCapabilityHoldingCost,
	buildBudgetedSkillCatalog,
	computeCrossModelInteraction,
	computeFiniteBreakEvenReuses,
	computeHarnessGain,
	computeSuiteTokenLedger,
	convertBoundaryAttention,
	evaluateAttentionSensitivityGrid,
	evaluateQualityGate,
	FrozenPrefixWindow,
	rankCrossHarnessPareto,
	replaySkillCatalogMutations,
	simulateToolDeferralCurve,
	type AttentionRunLog,
	type PairedTaskObservation,
	type SkillDescriptor,
} from "../lib/minimax-eval.ts";

test("Section 2: token ledger uses ratio of totals, prices multi-model C_cost, and computes G_k / I_k", () => {
	const baseline = computeSuiteTokenLedger([
		{
			taskId: "t1",
			score: 1,
			requests: [
				{ model: "gemini-4-carbon", role: "solo", inputTokens: 100_000, cachedInputTokens: 80_000, outputTokens: 2_000 },
			],
		},
		{
			taskId: "t2",
			score: 0,
			executionFailed: true,
			requests: [
				{ model: "gemini-4-carbon", role: "solo", inputTokens: 100_000, cachedInputTokens: 80_000, outputTokens: 2_000 },
			],
		},
	]);

	// Rejected run adds 0 to W and full cost to denominator.
	assert.equal(baseline.acceptedWork, 1);
	assert.equal(baseline.meanQuality, 0.5);
	assert.equal(baseline.rawTokens, 204_000);
	// Per request: uncached 20k * 1 + cached 80k * 0.2 + out 2k * 4 = 20k + 16k + 8k = 44k -> 88k total.
	assert.equal(baseline.weightedTau, 88_000);
	assert.equal(baseline.tps, 204_000);

	const candidate = computeSuiteTokenLedger([
		{
			taskId: "t1",
			score: 1,
			requests: [
				{ model: "gemini-4-carbon", role: "coordinator", inputTokens: 10_000, cachedInputTokens: 8_000, outputTokens: 500 },
				{ model: "qwen4-35b-a3b", role: "worker", inputTokens: 50_000, cachedInputTokens: 45_000, outputTokens: 1_500 },
			],
		},
		{
			taskId: "t2",
			score: 1,
			requests: [
				{ model: "gemini-4-carbon", role: "coordinator", inputTokens: 10_000, cachedInputTokens: 8_000, outputTokens: 500 },
				{ model: "qwen4-35b-a3b", role: "worker", inputTokens: 50_000, cachedInputTokens: 45_000, outputTokens: 1_500 },
			],
		},
	]);

	assert.equal(candidate.acceptedWork, 2);
	assert.ok(candidate.workerTokenShare > 0.8);
	assert.ok(candidate.coordinatorTokenShare < 0.2);

	const gain = computeHarnessGain(candidate, baseline);
	assert.ok(gain.gTok > 1, `expected G_tok > 1, got ${gain.gTok}`);
	assert.ok(gain.gCost > 5, `expected large G_cost from local worker routing, got ${gain.gCost}`);
	assert.equal(computeCrossModelInteraction(1.87, 2.02), 0.9257);
});

test("Section 2.4 & Table 2: paired task-cluster bootstrap enforces non-inferiority quality gate", () => {
	// Non-inferior quality + lower tokens -> valid_optimization
	const nonInferiorPairs: PairedTaskObservation[] = Array.from({ length: 30 }, (_, i) => ({
		taskId: `task-${i}`,
		baselineScore: i < 24 ? 1 : 0,
		candidateScore: i < 24 ? 1 : 0,
		baselineResource: 10_000,
		candidateResource: 5_000,
	}));
	const v1 = evaluateQualityGate(nonInferiorPairs, { marginEpsilon: 0.05, replicates: 2000, seed: 42 });
	assert.equal(v1.verdict, "valid_optimization");
	assert.equal(v1.resourceDeltaPct, -50);

	// Inferior quality (drops 30 pts) + lower tokens -> cost_quality_tradeoff (NOT valid optimization)
	const inferiorPairs: PairedTaskObservation[] = Array.from({ length: 30 }, (_, i) => ({
		taskId: `task-${i}`,
		baselineScore: 1,
		candidateScore: i < 21 ? 1 : 0,
		baselineResource: 10_000,
		candidateResource: 4_000,
	}));
	const v2 = evaluateQualityGate(inferiorPairs, { marginEpsilon: 0.05, replicates: 2000, seed: 42 });
	assert.equal(v2.verdict, "cost_quality_tradeoff");
	assert.ok(v2.deltaQCi95[1] <= -0.05);

	// No pre-specified margin with lower resource and lo <= 0 -> inconclusive_gate
	const v3 = evaluateQualityGate(nonInferiorPairs, { marginEpsilon: null, replicates: 2000, seed: 42 });
	assert.equal(v3.verdict, "inconclusive_gate");

	// Superior quality + higher resource -> quality_cost_tradeoff
	const superiorCostlier: PairedTaskObservation[] = Array.from({ length: 30 }, (_, i) => ({
		taskId: `task-${i}`,
		baselineScore: i < 15 ? 1 : 0,
		candidateScore: i < 27 ? 1 : 0,
		baselineResource: 5_000,
		candidateResource: 9_000,
	}));
	const v4 = evaluateQualityGate(superiorCostlier, { marginEpsilon: 0.05, replicates: 2000, seed: 42 });
	assert.equal(v4.verdict, "quality_cost_tradeoff");
});

test("Section 3.2 & 3.4: prefix-window freeze preserves byte-identical prefixes on Vascular skills", () => {
	const rawSkills = loadCapillariesSkills(DEFAULT_CAPILLARIES_SKILLS_DIR);
	const bySkill = new Map<string, string>();
	for (const [rel, content] of Object.entries(rawSkills)) {
		const name = rel.split("/")[0]!;
		bySkill.set(name, `${bySkill.get(name) ?? ""}\n${content}`.trim());
	}
	const descriptors: SkillDescriptor[] = [...bySkill.entries()].map(([name, body]) => {
		const m = /^description:\s*(.+)$/m.exec(body);
		return { name, description: m?.[1]?.trim() ?? name, fullBody: body };
	});
	assert.ok(descriptors.length >= 10, "expected real Vascular skills");

	const replay = replaySkillCatalogMutations("# Vascular Core Prompt", descriptors);
	assert.equal(replay.length, 5);
	for (const row of replay) {
		assert.equal(row.freezeOnIdentical, true, `freeze-on broke prefix on ${row.scenario}`);
		if (row.scenario !== "No change") {
			assert.equal(row.freezeOffIdentical, false, `freeze-off should break prefix on ${row.scenario}`);
			assert.ok(row.freezeOffHistoryCacheMissWeightedTokens > 100_000);
			assert.ok(row.freezeOnNoticeTokens > 0 && row.freezeOnNoticeTokens < 500);
		}
	}

	// Compacting starts a fresh window picking up the mutated skill list.
	const win = new FrozenPrefixWindow("# Core", descriptors);
	const t1 = win.assembleTurn(true);
	win.updateSkills(descriptors.slice(0, -1));
	const t2 = win.assembleTurn(true);
	assert.equal(t1.systemPromptHash, t2.systemPromptHash);
	win.compact();
	const t3 = win.assembleTurn(true);
	assert.notEqual(t1.systemPromptHash, t3.systemPromptHash);

	// Budgeted skill catalog caps descriptions at min(2% window, 5000) tokens on 2000 synthetic skills.
	const synthetic: SkillDescriptor[] = Array.from({ length: 2000 }, (_, i) => ({
		name: `skill-${String(i).padStart(4, "0")}`,
		description: "Detailed workflow instructions for specialized engineering domain automation and auditing.",
		fullBody: "# Body",
		usageScore30d: 2000 - i,
	}));
	const catalog128k = buildBudgetedSkillCatalog(synthetic, { contextWindowTokens: 128_000 });
	assert.equal(catalog128k.totalSkills, 2000);
	assert.ok(catalog128k.nameOnlyCount > 1500);
	assert.ok(catalog128k.estimatedTokens < 12_000);

	// Tool deferral triggers past 64 tools (Figure 9).
	const servers = Array.from({ length: 20 }, (_, i) => ({
		serverName: `srv-${i + 1}`,
		toolCount: 5,
		schemaTokens: 1_500,
	}));
	const curve = simulateToolDeferralCurve(servers, { contextWindowTokens: 512_000 });
	assert.equal(curve[11]!.deferredModeActive, false); // 60 tools, 18k tokens
	assert.equal(curve[12]!.deferredModeActive, true); // 65 tools > 64 cap
	assert.ok(curve[19]!.toolSearchTokens < 2_500);
});

test("Section 4.2–4.4: 45-point attention sensitivity grid, 4-file hash dedup, and 90/10 pairing", () => {
	const repeatedFile = { path: "report.md", content: "A".repeat(4_000) };
	const control: AttentionRunLog = {
		armLabel: "G4 (Single, Frontier)",
		concurrencyK: 3,
		sessionSwitches: 36,
		solverRawTokens: 50_000_000,
		tasks: Array.from({ length: 6 }, (_, i) => ({
			taskId: `t-${i}`,
			acceptedBinary: i < 5,
			shownAssistantMessages: ["Verbose single-session step log ".repeat(200)],
			followUpUserMessages: ["Please verify the edge case and re-run tests."],
			inspectedFiles: [
				repeatedFile,
				repeatedFile, // Duplicate hash must NOT be billed twice!
				{ path: "a.ts", content: "B".repeat(1200) },
				{ path: "b.ts", content: "C".repeat(1200) },
				{ path: "c.ts", content: "D".repeat(1200) },
				{ path: "d.ts", content: "E".repeat(1200) }, // 5th unique file exceeds 4-file quota!
			],
		})),
	};

	const candidate: AttentionRunLog = {
		armLabel: "G6 (Vascular Chief Coordinator)",
		concurrencyK: 3,
		sessionSwitches: 0,
		solverRawTokens: 35_000_000,
		tasks: Array.from({ length: 6 }, (_, i) => ({
			taskId: `t-${i}`,
			acceptedBinary: i < 5,
			shownAssistantMessages: ["Consolidated report: all checks passed, 1 file modified."],
			followUpUserMessages: [],
			inspectedFiles: [{ path: "report.md", content: "Short summary" }],
		})),
	};

	const ctrlAtt = convertBoundaryAttention(control);
	const candAtt = convertBoundaryAttention(candidate);
	assert.equal(candAtt.writePlusSwitchMin, 0);
	assert.ok(ctrlAtt.writePlusSwitchMin > 0);
	assert.equal(candAtt.gamma, 1);
	assert.ok(ctrlAtt.gamma < 1);

	const grid = evaluateAttentionSensitivityGrid(candidate, control);
	assert.equal(grid.gridPointsEvaluated, 45);
	assert.equal(grid.directionStableBelowOne, true);
	assert.ok(grid.exampleARatio < 0.5);
	assert.ok(grid.gAttDeltaPct > 100);

	// Section 4.4 pairing Pareto frontier
	const makeLedger = (coordModel: string, workerModel: string, score: number) =>
		computeSuiteTokenLedger([
			{
				taskId: "t1",
				score,
				requests: [
					{ model: coordModel, role: "coordinator", inputTokens: 100_000, cachedInputTokens: 90_000, outputTokens: 2_000 },
					{ model: workerModel, role: "worker", inputTokens: 900_000, cachedInputTokens: 850_000, outputTokens: 18_000 },
				],
			},
		]);

	const pairings = analyzeCoordinatorWorkerPairings(
		[
			{ label: "Frontier+Local", coordinatorModel: "gemini-4-neon", workerModel: "qwen4-35b-a3b", ledger: makeLedger("gemini-4-neon", "qwen4-35b-a3b", 0.88) },
			{ label: "Frontier+Mid", coordinatorModel: "gemini-4-neon", workerModel: "gemini-4-hydrogen", ledger: makeLedger("gemini-4-neon", "gemini-4-hydrogen", 0.90) },
			{ label: "Frontier+Frontier", coordinatorModel: "gemini-4-carbon", workerModel: "gemini-4-carbon", ledger: makeLedger("gemini-4-carbon", "gemini-4-carbon", 0.91) },
		],
		"Frontier+Frontier",
	);
	assert.ok(pairings[0]!.relativeCostRatio < 0.25);
	assert.equal(pairings[0]!.onParetoFrontier, true);
});

test("Section 5.3 & 6.5: holding-cost break-even reduction and 8-harness Pareto frontier", () => {
	// MiniMax paper reference example: 285 inline tokens vs 12 deferred tokens -> ~23.75x lower r_c*
	const audit = auditCapabilityHoldingCost(
		[{ name: "mcp-tool-1", inlineContent: "x".repeat(285 * 4), deferredLine: "x".repeat(12 * 4) }],
		{ alphaC: 0.2, assumedPerReuseSavingTokens: 1_000 },
	);
	assert.equal(audit.overallThresholdReductionFold, 23.75);
	assert.equal(audit.capabilities[0]!.inlineBreakEvenEveryNRequests, 18);
	assert.equal(audit.capabilities[0]!.deferredBreakEvenEveryNRequests, 417);

	const finite = computeFiniteBreakEvenReuses({
		buildCost: 5_000,
		upkeepCost: 1_000,
		perReuseSaving: 1_000,
		holdingCostTokens: 12,
		reuseRateRc: 0.05,
	});
	assert.equal(finite.canBreakEven, true);
	assert.ok(finite.breakEvenReusesNcStar !== null && finite.breakEvenReusesNcStar < 7);

	// Section 6.5 Table 15 Pareto frontier reproduction
	const ranked = rankCrossHarnessPareto([
		{ harness: "claude-code", version: "2.1.280", scorePct: 58.18, rawTokensPerTask: 48.23, weightedTauPerTask: 11.16, cacheHitRate: 0.977 },
		{ harness: "omp", version: "18.2.7", scorePct: 57.64, rawTokensPerTask: 23.82, weightedTauPerTask: 6.14, cacheHitRate: 0.945 },
		{ harness: "minimax-code", version: "0.8.0", scorePct: 57.59, rawTokensPerTask: 20.68, weightedTauPerTask: 5.01, cacheHitRate: 0.964 },
		{ harness: "opencode", version: "1.18.32", scorePct: 56.96, rawTokensPerTask: 25.70, weightedTauPerTask: 6.04, cacheHitRate: 0.96 },
		{ harness: "codex", version: "0.153.4", scorePct: 56.90, rawTokensPerTask: 21.31, weightedTauPerTask: 5.03, cacheHitRate: 0.96 },
		{ harness: "pi", version: "0.80.7", scorePct: 54.19, rawTokensPerTask: 17.35, weightedTauPerTask: 4.21, cacheHitRate: 0.95 },
	]);
	const frontierNames = ranked.filter((r) => r.onParetoFrontierRaw).map((r) => r.harness).sort();
	assert.deepEqual(frontierNames, ["claude-code", "minimax-code", "omp", "pi"]);
});

test("Control #1: Metered Model Gateway enforces pinned controls, logs OpenAI/Anthropic cache hits, and excludes judge calls", async () => {
	// Parse URL prefix and header routing cleanly
	const parsed = parseGatewayRouteContext(
		"/arm/vascular/task/swe-01/attempt/2/role/worker/v1/chat/completions",
		{},
	);
	assert.equal(parsed.harness, "vascular");
	assert.equal(parsed.taskId, "swe-01");
	assert.equal(parsed.attempt, 2);
	assert.equal(parsed.role, "worker");
	assert.equal(parsed.callKind, "solver");
	assert.equal(parsed.upstreamPath, "/v1/chat/completions");

	// Extract Anthropic cache_read_input_tokens accurately
	const anth = extractProviderUsage(
		{
			model: "claude-sonnet-5-5",
			usage: { input_tokens: 1_200, cache_read_input_tokens: 18_000, cache_creation_input_tokens: 500, output_tokens: 300 },
		},
		"fallback",
	);
	assert.equal(anth.protocol, "anthropic");
	assert.equal(anth.inputTokens, 19_700);
	assert.equal(anth.cacheReadTokens, 18_000);
	assert.equal(anth.uncachedInputTokens, 1_700);
	assert.equal(anth.outputTokens, 300);

	// Spin up mock upstream server to verify pinning + metering + judge exclusion end-to-end
	let lastForwardedBody: Record<string, unknown> = {};
	const upstream = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(Buffer.from(c));
		lastForwardedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
		const payload = JSON.stringify({
			id: "cmpl-1",
			model: lastForwardedBody.model,
			choices: [{ message: { role: "assistant", content: "ok" } }],
			usage: { prompt_tokens: 2_000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 1_500 } },
		});
		res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
		res.end(payload);
	});
	await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
	const upAddr = upstream.address();
	assert.ok(upAddr && typeof upAddr !== "string");

	const dir = mkdtempSync(join(tmpdir(), "vascular-gw-test-"));
	const ledgerPath = join(dir, "ledger.jsonl");
	const gw = await startMeteredGateway({
		upstreamBaseUrl: `http://127.0.0.1:${upAddr.port}`,
		ledgerPath,
		controls: { pinnedModel: "pinned-m4", maxOutputTokens: 256 },
	});

	try {
		// 1. Solver call via armBaseUrl (unmodified harness pattern)
		const solverUrl = `${gw.armBaseUrl({ harness: "vascular", taskId: "t1", attempt: 1, role: "worker" })}/chat/completions`;
		const r1 = await fetch(solverUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "other-model", max_tokens: 9999, messages: [{ role: "user", content: "hi" }] }),
		});
		assert.equal(r1.status, 200);
		assert.equal(lastForwardedBody.model, "pinned-m4", "gateway must enforce pinned model");
		assert.equal(lastForwardedBody.max_tokens, 256, "gateway must enforce max_output_tokens cap");

		// 2. Judge call (must be logged to JSONL but excluded from candidate totals)
		const judgeUrl = `${gw.armBaseUrl({ harness: "vascular", taskId: "t1", attempt: 1, role: "solo", callKind: "judge" })}/chat/completions`;
		const r2 = await fetch(judgeUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "judge-model", messages: [{ role: "user", content: "grade" }] }),
		});
		assert.equal(r2.status, 200);

		const allRecords = loadGatewayLedgerJsonl(ledgerPath);
		assert.equal(allRecords.length, 2);
		assert.equal(allRecords[0]!.cacheReadTokens, 1_500);
		assert.equal(allRecords[0]!.uncachedInputTokens, 500);
		assert.equal(allRecords[1]!.excludedFromCandidateTotals, true);

		const candidateOnly = gw.getCandidateUsage({ harness: "vascular" });
		assert.equal(candidateOnly.length, 1);
		assert.equal(candidateOnly[0]!.cachedInputTokens, 1_500);

		// 3. SSE streaming extraction (Anthropic & OpenAI chunks)
		const anthSse = [
			`event: message_start`,
			`data: {"type":"message_start","message":{"model":"qwen4-35b-a3b","usage":{"input_tokens":400,"cache_read_input_tokens":1600,"output_tokens":1}}}`,
			``,
			`event: message_delta`,
			`data: {"type":"message_delta","usage":{"output_tokens":85}}`,
		].join("\n");
		const parsedAnthSse = extractSseProviderUsage(anthSse, "fallback", true);
		assert.equal(parsedAnthSse.protocol, "anthropic");
		assert.equal(parsedAnthSse.inputTokens, 2000);
		assert.equal(parsedAnthSse.cacheReadTokens, 1600);
		assert.equal(parsedAnthSse.outputTokens, 85);

		const oaiSse = [
			`data: {"model":"qwen4-35b-a3b","choices":[{"delta":{"content":"hi"}}]}`,
			`data: {"model":"qwen4-35b-a3b","choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":900}}}`,
			`data: [DONE]`,
		].join("\n");
		const parsedOaiSse = extractSseProviderUsage(oaiSse, "fallback", false);
		assert.equal(parsedOaiSse.inputTokens, 1200);
		assert.equal(parsedOaiSse.cacheReadTokens, 900);
		assert.equal(parsedOaiSse.outputTokens, 40);
	} finally {
		await gw.close();
		await new Promise<void>((r) => upstream.close(() => r()));
		rmSync(dir, { recursive: true, force: true });
	}
});
