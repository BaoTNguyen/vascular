#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * Vascular x MiniMax Code Technical Report — Whole-System Efficiency Benchmark Harness
 *
 * Implements the 4 Non-Negotiable Controls + 4 Experimental Protocols from
 * "MiniMax Code: Harness Engineering for Agent Efficiency" specifically for Vascular:
 *
 *   Control 1: Single Metered Model Gateway (`startMeteredGateway`) — routes EVERY harness
 *              through one OpenAI/Anthropic proxy with pinned model, max_output_tokens,
 *              timeout, real server-side KV cache accounting, and judge/sim_user exclusion.
 *   Control 2: Frozen Versioned Verifiers in isolated temp/sandbox directories (agent never
 *              sees or edits verifier code); execution failures/timeouts score 0 and retain
 *              100% of their metered gateway tokens in denominators (Eq. 12 / Appendix B.2).
 *   Control 3: Ratio-of-Totals Formulas (Eqs. 1–4, 18) computed strictly from gateway ledger.
 *   Control 4: Pre-Specified Non-Inferiority Quality Gate (Section 2.4, Table 2) with
 *              10,000 paired task-cluster bootstrap resamples at fixed epsilon = 0.05.
 *
 *   Exp 1 (Sec 3.4, Table 5):       Prefix-cache window freeze replay + 25..2000 skill scaling
 *   Exp 2 (Sec 3.2, Fig 9):         Tool Search deferral curve (1..32 MCP servers, 162 tools)
 *   Exp 3 (Sec 5.3, Table 11):      Leverage efficiency & context holding-cost paradox
 *   Exp 4 (Sec 2.4, 3, 6.1, Fig25): Live inner-loop slice (10 frozen-verifier tasks) via gateway
 *   Exp 5 (Sec 4.2-4.4, T9/10/26):  Attention conversion (45-pt grid), K in {3,5}, & 90/10 pairing
 *   Exp 6 (Sec 6.5, Table 15):      Cross-harness Pareto comparison through the SAME gateway
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings scripts/bench-minimax.ts
 *   node --experimental-strip-types --no-warnings scripts/bench-minimax.ts --mode=offline
 *   node --experimental-strip-types --no-warnings scripts/bench-minimax.ts --model=qwen4-35b-a3b --epochs=2
 *   node --experimental-strip-types --no-warnings scripts/bench-minimax.ts --harnesses=vascular,pi,opencode
 *   node --experimental-strip-types --no-warnings scripts/bench-minimax.ts --tasks=suite.jsonl --out=report.json
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
	buildCachedBriefPrefix,
	DEFAULT_CAPILLARIES_SKILLS_DIR,
	loadCapillariesSkills,
} from "../../plexus/src/capillaries.ts";
import { loadFactoryRoutingConfig } from "../../plexus/src/dispatcher.ts";
import { startMeteredGateway, type MeteredGatewayHandle } from "./lib/metered-gateway.ts";
import {
	analyzeCoordinatorWorkerPairings,
	auditCapabilityHoldingCost,
	buildBudgetedSkillCatalog,
	computeCrossModelInteraction,
	computeFiniteBreakEvenReuses,
	computeHarnessGain,
	computeSuiteTokenLedger,
	convertBoundaryAttention,
	DEFAULT_NON_INFERIORITY_MARGIN,
	DEFAULT_TOKEN_WEIGHTS,
	estimateTokens,
	evaluateAttentionSensitivityGrid,
	evaluateQualityGate,
	FrozenPrefixWindow,
	rankCrossHarnessPareto,
	replaySkillCatalogMutations,
	simulateToolDeferralCurve,
	type AttentionRunLog,
	type AttentionTaskLog,
	type CrossHarnessEntry,
	type PairedTaskObservation,
	type SkillDescriptor,
	type TaskRunRecord,
} from "./lib/minimax-eval.ts";

const REPO_ROOT = resolve(new URL("../..", import.meta.url).pathname);

interface CliOptions {
	mode: "diagnostic" | "offline" | "full";
	upstreamUrl: string;
	model: string;
	crossModel: string | null;
	epochs: number;
	concurrencyK: number[];
	harnesses: string[];
	tasksPath: string | null;
	outPath: string | null;
	ledgerPath: string;
	timeoutMs: number;
	maxTokens: number;
	marginEpsilon: number;
}

function parseArgs(argv: string[]): CliOptions {
	const map = new Map<string, string>();
	for (const arg of argv) {
		if (!arg.startsWith("--")) continue;
		const eq = arg.indexOf("=");
		if (eq === -1) map.set(arg.slice(2), "1");
		else map.set(arg.slice(2, eq), arg.slice(eq + 1));
	}
	const modeRaw = map.get("mode") ?? "diagnostic";
	const mode = modeRaw === "offline" || modeRaw === "full" ? modeRaw : "diagnostic";
	const rawUpstream = (map.get("endpoint") ?? process.env.VASCULAR_LOCAL_LLM_URL ?? "http://127.0.0.1:8001").replace(/\/v1\/?$/, "");
	return {
		mode,
		upstreamUrl: rawUpstream,
		model: map.get("model") ?? process.env.VASCULAR_LOCAL_LLM_MODEL ?? "qwen4-35b-a3b",
		crossModel: map.get("cross-model") ?? null,
		epochs: Math.max(1, Number(map.get("epochs") ?? (mode === "full" ? "3" : "1")) || 1),
		concurrencyK: (map.get("k") ?? "3,5")
			.split(",")
			.map((s) => Number(s.trim()))
			.filter((n) => Number.isFinite(n) && n > 0),
		harnesses: (map.get("harnesses") ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
		tasksPath: map.get("tasks") ?? null,
		outPath: map.get("out") ?? null,
		ledgerPath: map.get("ledger") ?? join(tmpdir(), `vascular-minimax-gateway-${Date.now()}.jsonl`),
		timeoutMs: Math.max(5_000, Number(map.get("timeout-ms") ?? "90000") || 90_000),
		maxTokens: Math.max(128, Number(map.get("max-tokens") ?? "1200") || 1200),
		marginEpsilon: Number(map.get("margin") ?? String(DEFAULT_NON_INFERIORITY_MARGIN)),
	};
}

// ============================================================================
// Step A Fast Inner-Loop Diagnostic Slice (10 Tasks, Frozen Verifiers, Fig 25)
// ============================================================================

export interface DiagnosticTask {
	taskId: string;
	suite: string;
	category: string;
	prompt: string;
	starterFilename: string;
	starterCode: string;
	/** Immutable frozen verifier executed outside the agent's editable workspace. */
	frozenVerifierTest: string;
}

const DEFAULT_DIAGNOSTIC_SLICE: DiagnosticTask[] = [
	{
		taskId: "diag-01-semver-sort",
		suite: "inner-loop-coding",
		category: "debugging",
		prompt:
			"Fix `sortSemver(versions)` in `solution.mjs` so it sorts semantic versions ascending (major.minor.patch), placing prerelease versions (e.g. `1.0.0-alpha.1`) BEFORE the final release (`1.0.0`), and comparing numeric prerelease identifiers numerically (`alpha.2` < `alpha.10`). Export `sortSemver` as a named export without mutating the input array.",
		starterFilename: "solution.mjs",
		starterCode: `export function sortSemver(versions) {\n  return versions.sort();\n}\n`,
		frozenVerifierTest: `import assert from "node:assert/strict";
import test from "node:test";
import { sortSemver } from "./solution.mjs";

test("semver sort handles numeric fields, prereleases, and immutability", () => {
  const input = ["1.10.0", "1.2.0", "1.0.0", "1.0.0-alpha.10", "1.0.0-alpha.2", "1.0.0-beta.1", "2.0.0"];
  const copy = [...input];
  const sorted = sortSemver(input);
  assert.deepEqual(input, copy, "must not mutate input");
  assert.deepEqual(sorted, [
    "1.0.0-alpha.2",
    "1.0.0-alpha.10",
    "1.0.0-beta.1",
    "1.0.0",
    "1.2.0",
    "1.10.0",
    "2.0.0",
  ]);
});
`,
	},
	{
		taskId: "diag-02-prefix-window-cache",
		suite: "inner-loop-coding",
		category: "harness-engineering",
		prompt:
			"Implement `computeCacheHitTokens(prevPrompt, nextPrompt)` in `solution.mjs` that returns `{ matchedChars, divergedAtChar, hitRatio }` where `matchedChars` is the length of the longest identical prefix shared by `prevPrompt` and `nextPrompt`, `divergedAtChar` is `null` if identical else `matchedChars`, and `hitRatio` is `nextPrompt.length === 0 ? 1 : matchedChars / nextPrompt.length` rounded to 4 decimals.",
		starterFilename: "solution.mjs",
		starterCode: `export function computeCacheHitTokens(prevPrompt, nextPrompt) {\n  return { matchedChars: 0, divergedAtChar: 0, hitRatio: 0 };\n}\n`,
		frozenVerifierTest: `import assert from "node:assert/strict";
import test from "node:test";
import { computeCacheHitTokens } from "./solution.mjs";

test("prefix cache matching computes exact divergence", () => {
  assert.deepEqual(computeCacheHitTokens("abcdef", "abcdef"), { matchedChars: 6, divergedAtChar: null, hitRatio: 1 });
  assert.deepEqual(computeCacheHitTokens("abcdef", "abcXef"), { matchedChars: 3, divergedAtChar: 3, hitRatio: 0.5 });
  assert.deepEqual(computeCacheHitTokens("abc", "abcdef"), { matchedChars: 3, divergedAtChar: 3, hitRatio: 0.5 });
  assert.deepEqual(computeCacheHitTokens("", ""), { matchedChars: 0, divergedAtChar: null, hitRatio: 1 });
});
`,
	},
	{
		taskId: "diag-03-dag-scheduler",
		suite: "inner-loop-coding",
		category: "concurrency",
		prompt:
			"Implement `topologicalLayers(nodes)` in `solution.mjs` where `nodes` is an array of `{ id: string, dependsOn: string[] }`. Return an array of execution layers (each layer is a sorted array of node ids that can run in parallel once all prior layers complete). Throw an `Error` mentioning 'cycle' if a dependency cycle exists or 'unknown' if a dependency id is missing.",
		starterFilename: "solution.mjs",
		starterCode: `export function topologicalLayers(nodes) {\n  return [];\n}\n`,
		frozenVerifierTest: `import assert from "node:assert/strict";
import test from "node:test";
import { topologicalLayers } from "./solution.mjs";

test("topologicalLayers groups parallel waves and catches cycles/unknown deps", () => {
  const layers = topologicalLayers([
    { id: "d", dependsOn: ["b", "c"] },
    { id: "b", dependsOn: ["a"] },
    { id: "c", dependsOn: ["a"] },
    { id: "a", dependsOn: [] },
  ]);
  assert.deepEqual(layers, [["a"], ["b", "c"], ["d"]]);

  assert.throws(() => topologicalLayers([
    { id: "a", dependsOn: ["b"] },
    { id: "b", dependsOn: ["a"] },
  ]), /cycle/i);

  assert.throws(() => topologicalLayers([
    { id: "a", dependsOn: ["missing"] },
  ]), /unknown/i);
});
`,
	},
	{
		taskId: "diag-04-lru-ttl-cache",
		suite: "inner-loop-coding",
		category: "data-structures",
		prompt:
			"Implement `createLruCache(capacity)` in `solution.mjs` returning `{ get(key, nowMs), set(key, value, ttlMs, nowMs), size(nowMs) }`. Entries expire when `nowMs >= expiresAt`. Reading a live key refreshes its recency; inserting past capacity evicts expired entries first, then the least-recently-used entry. `get` returns `undefined` if missing or expired.",
		starterFilename: "solution.mjs",
		starterCode: `export function createLruCache(capacity) {\n  throw new Error("not implemented");\n}\n`,
		frozenVerifierTest: `import assert from "node:assert/strict";
import test from "node:test";
import { createLruCache } from "./solution.mjs";

test("LRU cache respects capacity, recency refresh, and TTL expiration", () => {
  const c = createLruCache(2);
  c.set("a", 1, 100, 0);
  c.set("b", 2, 100, 10);
  assert.equal(c.get("a", 20), 1);
  c.set("c", 3, 100, 30);
  assert.equal(c.get("b", 35), undefined);
  assert.equal(c.get("a", 35), 1);
  assert.equal(c.get("a", 100), undefined);
  assert.equal(c.size(100), 1);
});
`,
	},
	{
		taskId: "diag-05-rate-limiter",
		suite: "inner-loop-coding",
		category: "algorithms",
		prompt:
			"Implement `createTokenBucket({ capacity, refillPerSec })` in `solution.mjs` returning `{ allow(cost, nowMs), available(nowMs) }`. Starts full at `capacity` on the first call. Refills continuously at `refillPerSec` tokens per second capped at `capacity`. `allow(cost, nowMs)` consumes `cost` and returns `true` iff available >= cost, else leaves tokens unchanged and returns `false`.",
		starterFilename: "solution.mjs",
		starterCode: `export function createTokenBucket({ capacity, refillPerSec }) {\n  throw new Error("not implemented");\n}\n`,
		frozenVerifierTest: `import assert from "node:assert/strict";
import test from "node:test";
import { createTokenBucket } from "./solution.mjs";

test("token bucket refills smoothly and rejects oversized bursts without draining", () => {
  const b = createTokenBucket({ capacity: 10, refillPerSec: 2 });
  assert.equal(b.allow(6, 0), true);
  assert.equal(b.allow(6, 0), false);
  assert.equal(b.available(0), 4);
  assert.equal(b.allow(6, 1000), true);
  assert.equal(b.available(10_000), 10);
});
`,
	},
	{
		taskId: "diag-06-csv-parser",
		suite: "inner-loop-coding",
		category: "parsing",
		prompt:
			"Implement `parseCsv(text)` in `solution.mjs` returning an array of string arrays (`string[][]`). Handle comma delimiters, RFC-4180 quoted fields containing commas, escaped double quotes (`\"\"` -> `\"`), CRLF/LF newlines, and embedded newlines inside quoted fields. Ignore a single trailing newline at EOF.",
		starterFilename: "solution.mjs",
		starterCode: `export function parseCsv(text) {\n  return [];\n}\n`,
		frozenVerifierTest: `import assert from "node:assert/strict";
import test from "node:test";
import { parseCsv } from "./solution.mjs";

test("parseCsv handles quotes, commas, escaped quotes, and multiline cells", () => {
  const input = 'name,note,qty\\r\\n"Ada, Lovelace","She said ""hi""\\nline2",42\\r\\nBob,plain,7\\n';
  assert.deepEqual(parseCsv(input), [
    ["name", "note", "qty"],
    ["Ada, Lovelace", 'She said "hi"\\nline2', "42"],
    ["Bob", "plain", "7"],
  ]);
});
`,
	},
	{
		taskId: "diag-07-interval-merge",
		suite: "inner-loop-coding",
		category: "algorithms",
		prompt:
			"Implement `mergeIntervals(intervals)` in `solution.mjs` where `intervals` is an array of `[start, end]` number pairs (possibly unsorted, empty, or touching at endpoints where `a[1] === b[0]`). Return a new sorted array of merged non-overlapping intervals without mutating input.",
		starterFilename: "solution.mjs",
		starterCode: `export function mergeIntervals(intervals) {\n  return intervals;\n}\n`,
		frozenVerifierTest: `import assert from "node:assert/strict";
import test from "node:test";
import { mergeIntervals } from "./solution.mjs";

test("mergeIntervals merges overlapping and touching ranges immutably", () => {
  const input = [[8, 10], [1, 3], [2, 6], [10, 12], [15, 18]];
  const snap = JSON.stringify(input);
  assert.deepEqual(mergeIntervals(input), [[1, 6], [8, 12], [15, 18]]);
  assert.equal(JSON.stringify(input), snap);
  assert.deepEqual(mergeIntervals([]), []);
});
`,
	},
	{
		taskId: "diag-08-json-patch-diff",
		suite: "inner-loop-coding",
		category: "data-processing",
		prompt:
			"Implement `applyDotPatch(obj, patch)` in `solution.mjs` that returns a deep-cloned object with dot-separated keys in `patch` (e.g. `{'a.b.c': 42, 'x.y': null}`) applied. When a patch value is `undefined`, delete that nested key; otherwise set it (creating intermediate plain objects as needed). Never mutate `obj`.",
		starterFilename: "solution.mjs",
		starterCode: `export function applyDotPatch(obj, patch) {\n  return obj;\n}\n`,
		frozenVerifierTest: `import assert from "node:assert/strict";
import test from "node:test";
import { applyDotPatch } from "./solution.mjs";

test("applyDotPatch updates nested keys, creates missing objects, deletes undefined, without mutation", () => {
  const orig = { a: { b: 1, keep: true }, rm: { dead: 9 } };
  const next = applyDotPatch(orig, { "a.b": 2, "a.c.d": "ok", "rm.dead": undefined });
  assert.deepEqual(orig, { a: { b: 1, keep: true }, rm: { dead: 9 } });
  assert.deepEqual(next, { a: { b: 2, keep: true, c: { d: "ok" } }, rm: {} });
});
`,
	},
	{
		taskId: "diag-09-query-filter-agg",
		suite: "inner-loop-sql-like",
		category: "analytics",
		prompt:
			"Implement `summarizeLedger(rows)` in `solution.mjs` where each row is `{ arm, taskId, passed, tokens }`. Return an object keyed by `arm` with `{ passRate, totalTokens, tokensPerPass }` using ratio-of-totals (failed runs add 0 passes and full tokens to `totalTokens`; `tokensPerPass` is `null` if 0 passes, else `Math.round(totalTokens / passes)`, `passRate` rounded to 4 decimals).",
		starterFilename: "solution.mjs",
		starterCode: `export function summarizeLedger(rows) {\n  return {};\n}\n`,
		frozenVerifierTest: `import assert from "node:assert/strict";
import test from "node:test";
import { summarizeLedger } from "./solution.mjs";

test("summarizeLedger computes ratio-of-totals correctly", () => {
  const out = summarizeLedger([
    { arm: "A", taskId: "1", passed: true, tokens: 100 },
    { arm: "A", taskId: "2", passed: false, tokens: 300 },
    { arm: "B", taskId: "1", passed: false, tokens: 50 },
  ]);
  assert.deepEqual(out, {
    A: { passRate: 0.5, totalTokens: 400, tokensPerPass: 400 },
    B: { passRate: 0, totalTokens: 50, tokensPerPass: null },
  });
});
`,
	},
	{
		taskId: "diag-10-cli-flag-parser",
		suite: "inner-loop-cli",
		category: "cli-parsing",
		prompt:
			"Implement `parseFlags(argv)` in `solution.mjs` that parses `--key=value`, `--key value`, boolean `--flag` (true), `--no-flag` (false), and stops flag parsing after `--` (putting remaining tokens in `positionals`). Return `{ flags, positionals }`.",
		starterFilename: "solution.mjs",
		starterCode: `export function parseFlags(argv) {\n  return { flags: {}, positionals: [] };\n}\n`,
		frozenVerifierTest: `import assert from "node:assert/strict";
import test from "node:test";
import { parseFlags } from "./solution.mjs";

test("parseFlags handles =, space values, booleans, --no-, and -- separator", () => {
  assert.deepEqual(
    parseFlags(["--model=qwen", "--epochs", "3", "--verbose", "--no-cache", "run", "--", "--not-a-flag"]),
    {
      flags: { model: "qwen", epochs: "3", verbose: true, cache: false },
      positionals: ["run", "--not-a-flag"],
    },
  );
});
`,
	},
];

function loadTasks(tasksPath: string | null): DiagnosticTask[] {
	if (!tasksPath) return DEFAULT_DIAGNOSTIC_SLICE;
	const lines = readFileSync(tasksPath, "utf8")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	return lines.map((l) => JSON.parse(l) as DiagnosticTask);
}

function loadVascularSkillDescriptors(): SkillDescriptor[] {
	const files = loadCapillariesSkills(DEFAULT_CAPILLARIES_SKILLS_DIR);
	const bySkill = new Map<string, string>();
	for (const [rel, content] of Object.entries(files)) {
		const name = rel.split("/")[0]!;
		bySkill.set(name, `${bySkill.get(name) ?? ""}\n${content}`.trim());
	}
	return [...bySkill.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, body], idx) => {
			const descMatch = /^description:\s*(.+)$/m.exec(body);
			return {
				name,
				description: descMatch?.[1]?.trim() ?? `Vascular engineering skill: ${name}`,
				fullBody: body,
				usageScore30d: 100 - idx,
				coreGuide: name === "tdd" || name === "quality-refactor",
			};
		});
}

function extractCodeBlock(text: string): string {
	const fenced = /```(?:js|mjs|javascript|ts|typescript)?\s*\n([\s\S]*?)```/i.exec(text);
	if (fenced?.[1]) return fenced[1].trim() + "\n";
	return text.trim() + "\n";
}

function verifySolutionInTempDir(
	task: DiagnosticTask,
	candidateCode: string,
): { passed: boolean; output: string } {
	const dir = mkdtempSync(join(tmpdir(), `vascular-verify-${task.taskId}-`));
	try {
		writeFileSync(join(dir, task.starterFilename), candidateCode, "utf8");
		writeFileSync(join(dir, "verify.test.mjs"), task.frozenVerifierTest, "utf8");
		const res = spawnSync(process.execPath, ["--test", join(dir, "verify.test.mjs")], {
			cwd: dir,
			encoding: "utf8",
			timeout: 15_000,
		});
		return {
			passed: res.status === 0,
			output: `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim().slice(0, 1200),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function callViaMeteredGateway(opts: {
	gateway: MeteredGatewayHandle;
	harness: string;
	taskId: string;
	attempt: number;
	role: "coordinator" | "worker" | "solo";
	model: string;
	systemPrompt: string;
	userPrompt: string;
	maxTokens: number;
	timeoutMs: number;
}): Promise<{ ok: boolean; content: string; latencyMs: number; error?: string }> {
	const t0 = performance.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
	const url = `${opts.gateway.armBaseUrl({
		harness: opts.harness,
		taskId: opts.taskId,
		attempt: opts.attempt,
		role: opts.role,
		callKind: "solver",
		suffix: "/v1",
	})}/chat/completions`;

	try {
		const res = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			signal: controller.signal,
			body: JSON.stringify({
				model: opts.model,
				temperature: 0,
				max_tokens: opts.maxTokens,
				messages: [
					{ role: "system", content: opts.systemPrompt },
					{ role: "user", content: opts.userPrompt },
				],
			}),
		});
		if (!res.ok) {
			const txt = await res.text().catch(() => "");
			return { ok: false, content: "", latencyMs: Math.round(performance.now() - t0), error: `HTTP ${res.status}: ${txt.slice(0, 200)}` };
		}
		const doc = (await res.json()) as { choices?: { message?: { content?: string } }[] };
		return {
			ok: true,
			content: doc.choices?.[0]?.message?.content ?? "",
			latencyMs: Math.round(performance.now() - t0),
		};
	} catch (err) {
		return {
			ok: false,
			content: "",
			latencyMs: Math.round(performance.now() - t0),
			error: err instanceof Error ? err.message : String(err),
		};
	} finally {
		clearTimeout(timer);
	}
}

async function runMeteredCodingArm(opts: {
	harnessTag: string;
	mode: "baseline_inline" | "vascular_optimized";
	gateway: MeteredGatewayHandle;
	tasks: DiagnosticTask[];
	epochs: number;
	skills: SkillDescriptor[];
	model: string;
	timeoutMs: number;
	maxTokens: number;
}): Promise<{ runs: TaskRunRecord[]; attentionTasks: AttentionTaskLog[]; totalLatencyMs: number }> {
	const runs: TaskRunRecord[] = [];
	const attentionTasks: AttentionTaskLog[] = [];
	let totalLatencyMs = 0;

	const fullSkillsMap: Record<string, string> = {};
	for (const s of opts.skills) fullSkillsMap[s.name] = s.fullBody;
	const inlinePrefix = buildCachedBriefPrefix({
		project: "vascular",
		decisionsMd: "# Vascular Decisions\n- Keep functions small and strictly typed.\n- Never weaken tests.",
		skills: fullSkillsMap,
	}).prefix;

	const frozenWindow = new FrozenPrefixWindow(
		"# Vascular Worker System Prompt\nWrite clean, idiomatic ESM JavaScript. Return ONLY a single ```js code block containing the complete file.",
		opts.skills,
		512_000,
	);
	const frozenTurn = frozenWindow.assembleTurn(true);

	for (let epoch = 0; epoch < opts.epochs; epoch++) {
		for (let idx = 0; idx < opts.tasks.length; idx++) {
			const task = opts.tasks[idx]!;
			const runTaskKey = opts.epochs > 1 ? `${task.taskId}#e${epoch}` : task.taskId;
			const systemPrompt =
				opts.mode === "baseline_inline"
					? `[session-ts:${Date.now()}-task-${idx}]\n${inlinePrefix}\nReturn ONLY a single \`\`\`js code block containing the complete solution file.`
					: frozenTurn.systemPrompt;

			const shownAssistantMessages: string[] = [];
			const followUpUserMessages: string[] = [];
			let retries = 0;
			let passed = false;
			let lastCode = task.starterCode;

			const userPrompt = [
				`Task ID: ${task.taskId}`,
				task.prompt,
				"",
				`Starter \`${task.starterFilename}\`:`,
				"```js",
				task.starterCode.trim(),
				"```",
			].join("\n");

			const r1 = await callViaMeteredGateway({
				gateway: opts.gateway,
				harness: opts.harnessTag,
				taskId: runTaskKey,
				attempt: 1,
				role: opts.mode === "vascular_optimized" ? "worker" : "solo",
				model: opts.model,
				systemPrompt,
				userPrompt,
				maxTokens: opts.maxTokens,
				timeoutMs: opts.timeoutMs,
			});
			totalLatencyMs += r1.latencyMs;

			if (r1.ok) {
				lastCode = extractCodeBlock(r1.content);
				const v1 = verifySolutionInTempDir(task, lastCode);
				passed = v1.passed;

				if (opts.mode === "baseline_inline") {
					shownAssistantMessages.push(r1.content);
				}

				// Producer-verifier self-check loop (1 retry on frozen-verifier failure)
				if (!passed) {
					retries++;
					const fixMsg = `Frozen verifier failed:\n${v1.output}\nFix the implementation and return ONLY the complete \`\`\`js code block.`;
					if (opts.mode === "baseline_inline") {
						followUpUserMessages.push(fixMsg);
					}
					const r2 = await callViaMeteredGateway({
						gateway: opts.gateway,
						harness: opts.harnessTag,
						taskId: runTaskKey,
						attempt: 2,
						role: opts.mode === "vascular_optimized" ? "worker" : "solo",
						model: opts.model,
						systemPrompt,
						userPrompt: `${userPrompt}\n\nPrevious attempt:\n\`\`\`js\n${lastCode}\`\`\`\n\n${fixMsg}`,
						maxTokens: opts.maxTokens,
						timeoutMs: opts.timeoutMs,
					});
					totalLatencyMs += r2.latencyMs;
					if (r2.ok) {
						lastCode = extractCodeBlock(r2.content);
						passed = verifySolutionInTempDir(task, lastCode).passed;
						if (opts.mode === "baseline_inline") {
							shownAssistantMessages.push(r2.content);
						}
					}
				}
			}

			if (opts.mode === "vascular_optimized") {
				shownAssistantMessages.push(
					`<task-report task="${task.taskId}" status="${passed ? "passed" : "failed"}" retries="${retries}">\nDelivered ${task.starterFilename} (${lastCode.split("\n").length} lines). Frozen verifier: ${passed ? "PASS" : "FAIL"}.\n</task-report>`,
				);
			}

			// Pull 100% authoritative token/cache accounting straight from the Single Metered Model Gateway!
			const gatewayRequests = opts.gateway.getCandidateUsage({
				harness: opts.harnessTag,
				taskId: runTaskKey,
			});

			runs.push({
				taskId: task.taskId,
				score: passed ? 1 : 0,
				accepted: passed,
				requests: gatewayRequests,
				retries,
				executionFailed: !r1.ok,
			});

			attentionTasks.push({
				taskId: runTaskKey,
				acceptedBinary: passed,
				shownAssistantMessages,
				followUpUserMessages,
				inspectedFiles: [{ path: task.starterFilename, content: lastCode }],
			});
		}
	}

	return { runs, attentionTasks, totalLatencyMs };
}

function spawnAsync(
	cmd: string,
	args: string[],
	opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolvePromise) => {
		const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (status: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolvePromise({ status, stdout, stderr });
		};
		child.stdout?.on("data", (d) => {
			stdout += String(d);
		});
		child.stderr?.on("data", (d) => {
			stderr += String(d);
		});
		child.on("error", (err) => {
			stderr += err.message;
			finish(-1);
		});
		child.on("close", (code) => finish(code));
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish(-1);
		}, opts.timeoutMs);
	});
}

async function runExternalHarnessThroughGateway(
	harness: string,
	gateway: MeteredGatewayHandle,
	tasks: DiagnosticTask[],
	model: string,
	timeoutMs: number,
): Promise<CrossHarnessEntry | null> {
	const binCheck = spawnSync("which", [harness], { encoding: "utf8" });
	if (binCheck.status !== 0) return null;
	const verRes = spawnSync(harness, ["--version"], { encoding: "utf8", timeout: 5_000 });
	const version = (verRes.stdout || verRes.stderr || "unknown").trim().split("\n")[0]!.slice(0, 40);

	const runs: TaskRunRecord[] = [];
	for (const task of tasks) {
		const dir = mkdtempSync(join(tmpdir(), `vascular-xharness-${harness}-`));
		const cfgDir = join(dir, ".harness-cfg");
		mkdirSync(cfgDir, { recursive: true });
		try {
			writeFileSync(join(dir, task.starterFilename), task.starterCode, "utf8");
			const armOpenAiUrl = gateway.armBaseUrl({ harness, taskId: task.taskId, attempt: 1, role: "solo", suffix: "/v1" });
			const armAnthUrl = gateway.armBaseUrl({ harness, taskId: task.taskId, attempt: 1, role: "solo", suffix: "" });
			const env: NodeJS.ProcessEnv = {
				...process.env,
				OPENAI_BASE_URL: armOpenAiUrl,
				OPENAI_API_BASE: armOpenAiUrl,
				ANTHROPIC_BASE_URL: armAnthUrl,
				OPENAI_API_KEY: "metered-local",
				ANTHROPIC_API_KEY: "metered-local",
				ANTHROPIC_AUTH_TOKEN: "metered-local",
			};
			const prompt = `${task.prompt} Edit ${task.starterFilename} directly in the current working directory. Do not ask questions.`;

			let cmdArgs: string[];
			if (harness === "claude") {
				cmdArgs = [
					"-p",
					"--model",
					model,
					"--permission-mode",
					"bypassPermissions",
					"--no-session-persistence",
					prompt,
				];
			} else if (harness === "pi") {
				writeFileSync(
					join(cfgDir, "models.json"),
					JSON.stringify(
						{
							providers: {
								"local-gw": {
									baseUrl: armOpenAiUrl,
									api: "openai-completions",
									apiKey: "metered-local",
									compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
									models: [{ id: model, name: model, contextWindow: 98304, maxTokens: 4096 }],
								},
							},
						},
						null,
						2,
					),
					"utf8",
				);
				cmdArgs = ["--agent-dir", cfgDir, "--no-session", "--provider", "local-gw", "--model", model, "-p", prompt];
			} else if (harness === "codex") {
				cmdArgs = [
					"exec",
					"--skip-git-repo-check",
					"--dangerously-bypass-approvals-and-sandbox",
					"-c",
					`model_provider="local_gw"`,
					"-c",
					`model="${model}"`,
					"-c",
					`model_providers.local_gw={name="local_gw",base_url="${armOpenAiUrl}",env_key="OPENAI_API_KEY",wire_api="responses"}`,
					prompt,
				];
			} else if (harness === "opencode") {
				const ocCfgPath = join(cfgDir, "opencode.json");
				writeFileSync(
					ocCfgPath,
					JSON.stringify(
						{
							$schema: "https://opencode.ai/config.json",
							provider: {
								localgw: {
									npm: "@ai-sdk/openai-compatible",
									name: "LocalGateway",
									options: { baseURL: armOpenAiUrl, apiKey: "metered-local" },
									models: { [model]: { name: model } },
								},
							},
						},
						null,
						2,
					),
					"utf8",
				);
				env.OPENCODE_CONFIG = ocCfgPath;
				cmdArgs = ["run", "--pure", "--dir", dir, "-m", `localgw/${model}`, prompt];
			} else {
				cmdArgs = [prompt];
			}

			const res = await spawnAsync(harness, cmdArgs, { cwd: dir, env, timeoutMs });
			const candidateCode = readFileSync(join(dir, task.starterFilename), "utf8");
			const passed = res.status === 0 && verifySolutionInTempDir(task, candidateCode).passed;
			const reqs = gateway.getCandidateUsage({ harness, taskId: task.taskId });
			runs.push({
				taskId: task.taskId,
				score: passed ? 1 : 0,
				accepted: passed,
				requests: reqs,
				executionFailed: res.status !== 0 || reqs.length === 0,
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	const ledger = computeSuiteTokenLedger(runs);
	return {
		harness,
		version,
		scorePct: Math.round(ledger.meanQuality * 10_000) / 100,
		rawTokensPerTask: ledger.rawTokensPerTask,
		weightedTauPerTask: ledger.weightedTauPerTask,
		cacheHitRate: ledger.cacheHitRate,
	};
}

function measureRuntimeResponsiveness(): {
	vascularCliVersionMs: number | null;
	vascularQualityMs: number | null;
} {
	const bin = join(REPO_ROOT, "target/debug/vascular");
	if (!existsSync(bin)) {
		return { vascularCliVersionMs: null, vascularQualityMs: null };
	}
	const t0 = performance.now();
	spawnSync(bin, ["--help"], { cwd: REPO_ROOT, stdio: "ignore", timeout: 10_000 });
	const cliMs = Math.round(performance.now() - t0);

	const t1 = performance.now();
	spawnSync(bin, ["quality", "--json"], { cwd: REPO_ROOT, stdio: "ignore", timeout: 30_000 });
	const qualMs = Math.round(performance.now() - t1);

	return { vascularCliVersionMs: cliMs, vascularQualityMs: qualMs };
}

async function main(): Promise<void> {
	const opts = parseArgs(process.argv.slice(2));
	const routing = loadFactoryRoutingConfig(REPO_ROOT);
	const skills = loadVascularSkillDescriptors();
	const tasks = loadTasks(opts.tasksPath);

	console.log("========================================================================");
	console.log(" Vascular Harness Evaluation — MiniMax Code Technical Report Setup");
	console.log("========================================================================");
	console.log(
		`Mode: ${opts.mode} | Skills: ${skills.length} | Tasks: ${tasks.length} x ${opts.epochs} epoch(s) | Margin eps=${opts.marginEpsilon}`,
	);
	console.log(
		`Upstream: ${opts.upstreamUrl} | Pinned model: ${opts.model} | Max output cap: ${opts.maxTokens} | Gateway ledger: ${opts.ledgerPath}\n`,
	);

	// ------------------------------------------------------------------------
	// Exp 1 (Sec 3.4, Table 5): Prefix-Window Freeze Replay + Skill Scaling
	// ------------------------------------------------------------------------
	const baseSysPrompt = "# Vascular Agent System Prompt\nFollow repository contracts and run frozen checks before landing.";
	const prefixReplay = replaySkillCatalogMutations(baseSysPrompt, skills, {
		contextWindowTokens: 512_000,
		historyTokensForPenalty: 150_000,
		alphaC: DEFAULT_TOKEN_WEIGHTS.alphaC,
	});

	const scalingPoints = [25, 100, 500, 1000, 2000].map((count) => {
		const synth: SkillDescriptor[] = Array.from({ length: count }, (_, i) => ({
			name: `skill-${String(i + 1).padStart(4, "0")}`,
			description: "Deterministic engineering checklist and verification workflow for domain task execution.",
			fullBody: "# Skill Body\nDetailed multi-paragraph instructions.\n".repeat(12),
			usageScore30d: count - i,
		}));
		const inlineAllTok = synth.reduce((a, s) => a + estimateTokens(s.fullBody), 0);
		const cat128k = buildBudgetedSkillCatalog(synth, { contextWindowTokens: 128_000 });
		const cat1M = buildBudgetedSkillCatalog(synth, { contextWindowTokens: 1_000_000 });
		return {
			skills: count,
			inlineAllBodiesTok: inlineAllTok,
			budgeted128kTok: cat128k.estimatedTokens,
			budgeted1MTok: cat1M.estimatedTokens,
			nameOnly128k: cat128k.nameOnlyCount,
		};
	});

	console.log("--- [Exp 1 | Sec 3.4 Table 5] Prefix-Cache Window Freeze Replay (Real Vascular Skills) ---");
	console.table(
		prefixReplay.map((r) => ({
			Scenario: r.scenario,
			"Off Identical": r.freezeOffIdentical ? "yes" : "no",
			"Off 1st Diff Tok": r.freezeOffFirstDiffToken ?? "—",
			"Off Wasted Weighted (150k hist)": r.freezeOffHistoryCacheMissWeightedTokens,
			"On Identical": r.freezeOnIdentical ? "yes" : "no",
			"On Notice Tok": r.freezeOnNoticeTokens,
		})),
	);

	console.log("--- [Exp 1B | Sec 3.4] Synthetic Skill Catalog Scaling (25 -> 2,000 Skills) ---");
	console.table(scalingPoints);

	// ------------------------------------------------------------------------
	// Exp 2 (Sec 3.2, Fig 9): MCP Tool Deferral Curve (1..32 Servers, 162 Tools)
	// ------------------------------------------------------------------------
	const mcpServers = Array.from({ length: 32 }, (_, i) => ({
		serverName: `mcp-server-${i + 1}`,
		toolCount: i < 2 ? 6 : 5,
		schemaTokens: Math.round((46_168 / 162) * (i < 2 ? 6 : 5)),
	}));
	const deferralCurve = simulateToolDeferralCurve(mcpServers, { contextWindowTokens: 512_000 });
	const deferralMilestones = [0, 7, 11, 12, 15, 23, 31].map((idx) => deferralCurve[idx]!);

	console.log("--- [Exp 2 | Sec 3.2 Fig 9] MCP Tool Deferral Curve (1..32 Servers, 162 Tools) ---");
	console.table(
		deferralMilestones.map((p) => ({
			Servers: p.serverCount,
			Tools: p.toolCount,
			"All Inline Tok": p.inlineTokens,
			Deferred: p.deferredModeActive ? "YES" : "no",
			"Tool Search Tok": p.toolSearchTokens,
			"Savings %": `${Math.round((1 - p.toolSearchTokens / p.inlineTokens) * 1000) / 10}%`,
		})),
	);

	// ------------------------------------------------------------------------
	// Exp 3 (Sec 5.3, Table 11): Leverage & Context Holding-Cost Paradox
	// ------------------------------------------------------------------------
	const holdingAudit = auditCapabilityHoldingCost(
		skills.map((s) => ({ name: s.name, inlineContent: s.fullBody, deferredLine: `- ${s.name}` })),
		{ alphaC: DEFAULT_TOKEN_WEIGHTS.alphaC, assumedPerReuseSavingTokens: 1_000 },
	);
	const breakEvenExample = computeFiniteBreakEvenReuses({
		buildCost: 4_000,
		upkeepCost: 1_000,
		perReuseSaving: 1_000,
		holdingCostTokens: holdingAudit.meanDeferredTokensPerCapability,
		reuseRateRc: 0.02,
	});

	console.log("--- [Exp 3 | Sec 5.3 Table 11] Vascular Skill Library Holding-Cost Audit ---");
	console.log(
		`Capabilities: ${holdingAudit.capabilityCount} | Inline: ${holdingAudit.totalInlineTokens.toLocaleString()} tok (mean ${holdingAudit.meanInlineTokensPerCapability}/skill) -> Deferred name-only: ${holdingAudit.totalDeferredTokens.toLocaleString()} tok (mean ${holdingAudit.meanDeferredTokensPerCapability}/skill) | r_c* reduction: ${holdingAudit.overallThresholdReductionFold}x`,
	);
	console.table(
		holdingAudit.capabilities.slice(0, 8).map((c) => ({
			Skill: c.name,
			"Inline h_c": c.inlineTokensHc,
			"Deferred h_c": c.deferredTokensHc,
			"Inline Break-Even (1/N)": c.inlineBreakEvenEveryNRequests,
			"Deferred Break-Even (1/N)": c.deferredBreakEvenEveryNRequests,
			"Reduction": `${c.thresholdReductionFold}x`,
		})),
	);

	// ------------------------------------------------------------------------
	// Exp 4, 5, 6: Live Execution Through Single Metered Model Gateway
	// ------------------------------------------------------------------------
	let liveSection: Record<string, unknown> = { executed: false, reason: "offline mode" };
	const crossHarnessEntries: CrossHarnessEntry[] = [];

	if (opts.mode !== "offline") {
		const gw = await startMeteredGateway({
			upstreamBaseUrl: opts.upstreamUrl,
			ledgerPath: opts.ledgerPath,
			controls: {
				pinnedModel: opts.model,
				maxOutputTokens: opts.maxTokens,
				upstreamTimeoutMs: opts.timeoutMs,
				normalizeReasoningEffort: true,
			},
		});

		try {
			console.log(`\n--- [Control 1] Single Metered Model Gateway active at ${gw.baseUrl} ---`);
			// Probe via judge-tagged health check (excluded from candidate totals!)
			const probeRes = await fetch(
				`${gw.armBaseUrl({ harness: "probe", taskId: "health", role: "solo", callKind: "judge" })}/chat/completions`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						model: opts.model,
						max_tokens: 8,
						temperature: 0,
						messages: [{ role: "user", content: "OK" }],
					}),
				},
			);
			if (!probeRes.ok) {
				liveSection = { executed: false, reason: `gateway probe HTTP ${probeRes.status}` };
			} else {
				console.log(`Gateway probe OK (excluded from candidate totals). Running ${tasks.length} tasks x ${opts.epochs} epoch(s)...`);

				console.log("  -> Running Arm H0 (Baseline: Inline Full Skills, Unfrozen Prefix, Single-Session)...");
				const armH0 = await runMeteredCodingArm({
					harnessTag: "baseline-inline",
					mode: "baseline_inline",
					gateway: gw,
					tasks,
					epochs: opts.epochs,
					skills,
					model: opts.model,
					timeoutMs: opts.timeoutMs,
					maxTokens: opts.maxTokens,
				});

				console.log("  -> Running Arm H1 (Vascular: Frozen Budgeted Catalog + Chief Coordinator + Isolated Worker)...");
				const armH1 = await runMeteredCodingArm({
					harnessTag: "vascular-optimized",
					mode: "vascular_optimized",
					gateway: gw,
					tasks,
					epochs: opts.epochs,
					skills,
					model: opts.model,
					timeoutMs: opts.timeoutMs,
					maxTokens: opts.maxTokens,
				});

				const ledgerH0 = computeSuiteTokenLedger(armH0.runs);
				const ledgerH1 = computeSuiteTokenLedger(armH1.runs);
				const gain = computeHarnessGain(ledgerH1, ledgerH0);

				const pairs: PairedTaskObservation[] = armH0.runs.map((r0, i) => {
					const r1 = armH1.runs[i]!;
					return {
						taskId: r0.taskId,
						baselineScore: r0.score,
						candidateScore: r1.score,
						baselineResource: computeSuiteTokenLedger([r0]).weightedTau,
						candidateResource: computeSuiteTokenLedger([r1]).weightedTau,
					};
				});
				const qualityGate = evaluateQualityGate(pairs, {
					marginEpsilon: opts.marginEpsilon,
					replicates: 10_000,
					seed: 20261112,
				});

				console.log("\n--- [Exp 4 | Sec 2.2 & 2.4 Table 2] Gateway-Metered Diagnostic Slice & Quality Gate ---");
				console.table([
					{
						Arm: "H0 (Baseline Inline)",
						"Score Q": `${(ledgerH0.meanQuality * 100).toFixed(1)}%`,
						"Passed W": `${ledgerH0.acceptedWork}/${ledgerH0.runCount}`,
						"Raw Tok": ledgerH0.rawTokens,
						"Uncached In": ledgerH0.totalUncachedInputTokens,
						"Cached Read": ledgerH0.totalCachedInputTokens,
						"Cache Hit": `${(ledgerH0.cacheHitRate * 100).toFixed(1)}%`,
						"Weighted tau": ledgerH0.weightedTau,
						"Req": ledgerH0.totalRequests,
						"TPS": ledgerH0.tps ?? "n/a",
						"Time (s)": (armH0.totalLatencyMs / 1000).toFixed(1),
					},
					{
						Arm: "H1 (Vascular Opt)",
						"Score Q": `${(ledgerH1.meanQuality * 100).toFixed(1)}%`,
						"Passed W": `${ledgerH1.acceptedWork}/${ledgerH1.runCount}`,
						"Raw Tok": ledgerH1.rawTokens,
						"Uncached In": ledgerH1.totalUncachedInputTokens,
						"Cached Read": ledgerH1.totalCachedInputTokens,
						"Cache Hit": `${(ledgerH1.cacheHitRate * 100).toFixed(1)}%`,
						"Weighted tau": ledgerH1.weightedTau,
						"Req": ledgerH1.totalRequests,
						"TPS": ledgerH1.tps ?? "n/a",
						"Time (s)": (armH1.totalLatencyMs / 1000).toFixed(1),
					},
				]);
				console.log(
					`Harness Gain: G_tok=${gain.gTok}x | G_raw=${gain.gRaw}x | tau delta=${qualityGate.resourceDeltaPct}% (95% CI [${((qualityGate.resourceRatioCi95[0] - 1) * 100).toFixed(1)}%, ${((qualityGate.resourceRatioCi95[1] - 1) * 100).toFixed(1)}%]) | Delta Q=${(qualityGate.deltaQ * 100).toFixed(1)} pt 95% CI [${(qualityGate.deltaQCi95[0] * 100).toFixed(1)}, ${(qualityGate.deltaQCi95[1] * 100).toFixed(1)}] | Margin=-${(opts.marginEpsilon * 100).toFixed(1)} pt`,
				);
				console.log(`Table 2 Quality Gate Verdict: ${qualityGate.verdict.toUpperCase()} — ${qualityGate.reason}`);

				// Exp 5A: Section 4.2-4.3 45-Point Attention Sensitivity Grid across K in {3, 5}
				const attentionComparisons = opts.concurrencyK.map((k) => {
					const singleLog: AttentionRunLog = {
						armLabel: `G4-Single (K=${k})`,
						concurrencyK: k,
						tasks: armH0.attentionTasks,
						sessionSwitches: armH0.attentionTasks.length * k,
						solverRawTokens: ledgerH0.rawTokens,
						solverWeightedTau: ledgerH0.weightedTau,
					};
					const chiefLog: AttentionRunLog = {
						armLabel: `G6-Vascular-Chief (K=${k})`,
						concurrencyK: k,
						tasks: armH1.attentionTasks,
						sessionSwitches: 0,
						solverRawTokens: ledgerH1.rawTokens,
						solverWeightedTau: ledgerH1.weightedTau,
					};
					return {
						k,
						single: convertBoundaryAttention(singleLog),
						chief: convertBoundaryAttention(chiefLog),
						grid: evaluateAttentionSensitivityGrid(chiefLog, singleLog),
					};
				});

				console.log("\n--- [Exp 5A | Sec 4.2–4.3 Tables 9 & 26] Attention Conversion & 45-Point Sensitivity Grid ---");
				console.table(
					attentionComparisons.map((c) => ({
						K: c.k,
						"Single A (min)": c.single.totalAttentionMinA,
						"Chief A (min)": c.chief.totalAttentionMinA,
						"Ex. A Ratio": `${c.grid.exampleARatio}x`,
						"45-pt Range": `${c.grid.gridMinRatio}x–${c.grid.gridMaxRatio}x`,
						"Stable (<1)": c.grid.directionStableBelowOne ? "YES (45/45)" : "NO",
						"Single E_hr": c.single.hourlyThroughputEhr,
						"Chief E_hr": c.chief.hourlyThroughputEhr,
						"G_att - 1": `${c.grid.gAttDeltaPct >= 0 ? "+" : ""}${c.grid.gAttDeltaPct}%`,
					})),
				);

				// Exp 5B: Section 4.4 90/10 Coordinator–Worker Cost Pairing over Real Metered Worker Volumes
				const workerInPerTask = Math.max(1, Math.round(ledgerH1.totalInputTokens / Math.max(1, ledgerH1.runCount)));
				const workerOutPerTask = Math.max(1, Math.round(ledgerH1.totalOutputTokens / Math.max(1, ledgerH1.runCount)));
				const coordInPerTask = Math.round(workerInPerTask * 0.11);
				const coordOutPerTask = Math.round(workerOutPerTask * 0.11);

				const synthPairingLedger = (coordModel: string, workerModel: string, qualityScale: number) =>
					computeSuiteTokenLedger(
						armH1.runs.map((r) => ({
							...r,
							score: Math.min(1, r.score * qualityScale),
							requests: [
								{
									model: coordModel,
									role: "coordinator",
									inputTokens: coordInPerTask,
									cachedInputTokens: Math.round(coordInPerTask * 0.85),
									outputTokens: coordOutPerTask,
								},
								...r.requests.map((req) => ({ ...req, model: workerModel, role: "worker" as const })),
							],
						})),
					);

				const pairingTable = analyzeCoordinatorWorkerPairings(
					[
						{
							label: "Chief(Neon) + Local(Qwen4)",
							coordinatorModel: "gemini-4-neon",
							workerModel: "qwen4-35b-a3b",
							ledger: synthPairingLedger("gemini-4-neon", "qwen4-35b-a3b", 1.0),
						},
						{
							label: "Chief(Neon) + Mid(Hydrogen)",
							coordinatorModel: "gemini-4-neon",
							workerModel: "gemini-4-hydrogen",
							ledger: synthPairingLedger("gemini-4-neon", "gemini-4-hydrogen", 1.0),
						},
						{
							label: "Chief(Neon) + Mid(Codex-Sol)",
							coordinatorModel: "gemini-4-neon",
							workerModel: "gpt-6.2-sol",
							ledger: synthPairingLedger("gemini-4-neon", "gpt-6.2-sol", 1.0),
						},
						{
							label: "Chief(Carbon) + High(Carbon)",
							coordinatorModel: "gemini-4-carbon",
							workerModel: "gemini-4-carbon",
							ledger: synthPairingLedger("gemini-4-carbon", "gemini-4-carbon", 1.0),
						},
						{
							label: "Reversed: Local + High(Carbon)",
							coordinatorModel: "qwen4-35b-a3b",
							workerModel: "gemini-4-carbon",
							ledger: synthPairingLedger("qwen4-35b-a3b", "gemini-4-carbon", 0.92),
						},
					],
					"Chief(Carbon) + High(Carbon)",
				);

				console.log("\n--- [Exp 5B | Sec 4.4 Table 10 & Fig 22] Vascular 90/10 Coordinator–Worker Cost Pairing ---");
				console.table(
					pairingTable.map((p) => ({
						Pairing: p.label,
						"Rel C_cost": `${p.relativeCostRatio}x`,
						"USD / 1k tasks": `$${(p.costPerTaskUsd * 1000).toFixed(2)}`,
						"Coord Share": `${(p.coordinatorTokenShare * 100).toFixed(1)}%`,
						"Worker Share": `${(p.workerTokenShare * 100).toFixed(1)}%`,
						"Mean Q": p.meanQualityQ,
						"Pareto": p.onParetoFrontier ? "YES" : "no",
					})),
				);

				// Exp 6: Optional Cross-Harness Comparison through the SAME Metered Gateway
				if (opts.harnesses.length > 0) {
					console.log(`\n--- [Exp 6 | Sec 6.5 Table 15] Cross-Harness Comparison via Shared Gateway (${opts.harnesses.join(", ")}) ---`);
					for (const h of opts.harnesses) {
						if (h === "vascular") {
							crossHarnessEntries.push({
								harness: "vascular",
								version: "0.1.0",
								scorePct: Math.round(ledgerH1.meanQuality * 10_000) / 100,
								rawTokensPerTask: ledgerH1.rawTokensPerTask,
								weightedTauPerTask: ledgerH1.weightedTauPerTask,
								cacheHitRate: ledgerH1.cacheHitRate,
							});
							continue;
						}
						const entry = await runExternalHarnessThroughGateway(h, gw, tasks, opts.model, opts.timeoutMs);
						if (entry) crossHarnessEntries.push(entry);
					}
					if (crossHarnessEntries.length > 0) {
						console.table(rankCrossHarnessPareto(crossHarnessEntries));
					}
				}

				liveSection = {
					executed: true,
					model: opts.model,
					gatewayRecordCount: gw.getRecords().length,
					gatewayCandidateCount: gw.getCandidateUsage().length,
					gatewayLedgerPath: opts.ledgerPath,
					ledgerH0,
					ledgerH1,
					gain,
					qualityGate,
					attentionComparisons,
					pairingTable,
				};
			}
		} finally {
			await gw.close();
		}
	}

	// Optional Exp 6B: Section 6.4 Cross-Model Transfer (I_k = G_k(m_new) / G_k(m_old))
	let crossModelSection: Record<string, unknown> | null = null;
	if (opts.mode !== "offline" && opts.crossModel && liveSection.executed) {
		console.log(`\n--- [Exp 6B | Sec 6.4 Table 14] Cross-Model Transfer (${opts.model} vs ${opts.crossModel}) ---`);
		const gw2 = await startMeteredGateway({
			upstreamBaseUrl: opts.upstreamUrl,
			ledgerPath: opts.ledgerPath.replace(/\.jsonl$/, `.${opts.crossModel}.jsonl`),
			controls: {
				pinnedModel: opts.crossModel,
				maxOutputTokens: opts.maxTokens,
				upstreamTimeoutMs: opts.timeoutMs,
			},
		});
		try {
			const h0Old = await runMeteredCodingArm({
				harnessTag: `baseline-${opts.crossModel}`,
				mode: "baseline_inline",
				gateway: gw2,
				tasks,
				epochs: 1,
				skills,
				model: opts.crossModel,
				timeoutMs: opts.timeoutMs,
				maxTokens: opts.maxTokens,
			});
			const h1Old = await runMeteredCodingArm({
				harnessTag: `vascular-${opts.crossModel}`,
				mode: "vascular_optimized",
				gateway: gw2,
				tasks,
				epochs: 1,
				skills,
				model: opts.crossModel,
				timeoutMs: opts.timeoutMs,
				maxTokens: opts.maxTokens,
			});
			const l0Old = computeSuiteTokenLedger(h0Old.runs);
			const l1Old = computeSuiteTokenLedger(h1Old.runs);
			const gOld = computeHarnessGain(l1Old, l0Old);
			const gNew = liveSection.gain as ReturnType<typeof computeHarnessGain>;
			const iTok = computeCrossModelInteraction(gNew.gTok, gOld.gTok);
			const iRaw = computeCrossModelInteraction(gNew.gRaw, gOld.gRaw);
			crossModelSection = {
				modelNew: opts.model,
				modelOld: opts.crossModel,
				gNew,
				gOld,
				ledgerOldH0: l0Old,
				ledgerOldH1: l1Old,
				interactionITok: iTok,
				interactionIRaw: iRaw,
			};
			console.table([
				{
					Model: opts.crossModel,
					"H0 Score": `${(l0Old.meanQuality * 100).toFixed(1)}%`,
					"H1 Score": `${(l1Old.meanQuality * 100).toFixed(1)}%`,
					"H0 tau": l0Old.weightedTau,
					"H1 tau": l1Old.weightedTau,
					"H1 Cache": `${(l1Old.cacheHitRate * 100).toFixed(1)}%`,
					"G_tok": `${gOld.gTok}x`,
					"G_raw": `${gOld.gRaw}x`,
				},
				{
					Model: opts.model,
					"H0 Score": `${((liveSection.ledgerH0 as ReturnType<typeof computeSuiteTokenLedger>).meanQuality * 100).toFixed(1)}%`,
					"H1 Score": `${((liveSection.ledgerH1 as ReturnType<typeof computeSuiteTokenLedger>).meanQuality * 100).toFixed(1)}%`,
					"H0 tau": (liveSection.ledgerH0 as ReturnType<typeof computeSuiteTokenLedger>).weightedTau,
					"H1 tau": (liveSection.ledgerH1 as ReturnType<typeof computeSuiteTokenLedger>).weightedTau,
					"H1 Cache": `${((liveSection.ledgerH1 as ReturnType<typeof computeSuiteTokenLedger>).cacheHitRate * 100).toFixed(1)}%`,
					"G_tok": `${gNew.gTok}x`,
					"G_raw": `${gNew.gRaw}x`,
				},
			]);
			console.log(`Cross-Model Interaction (Eq. 2): I_tok = ${iTok} | I_raw = ${iRaw}`);
		} finally {
			await gw2.close();
		}
	}

	const responsiveness = measureRuntimeResponsiveness();
	console.log("\n--- [Sec 6.1] Vascular Runtime Responsiveness Gate ---");
	console.log(
		`vascular --help: ${responsiveness.vascularCliVersionMs ?? "not built"} ms | vascular quality --json: ${responsiveness.vascularQualityMs ?? "not built"} ms | Configured seats: ${Object.keys(routing.seats).length} | Roles: ${Object.keys(routing.roles).length}`,
	);

	const fullReport = {
		generatedAt: new Date().toISOString(),
		options: opts,
		factorySummary: {
			seats: Object.keys(routing.seats),
			roles: Object.keys(routing.roles),
			skillCount: skills.length,
		},
		exp1_prefixFreezeReplay: prefixReplay,
		exp1b_skillCatalogScaling: scalingPoints,
		exp2_toolDeferralCurve: deferralMilestones,
		exp3_holdingCostAudit: { ...holdingAudit, breakEvenExample },
		exp4_5_liveDiagnostic: liveSection,
		exp6_crossHarness: rankCrossHarnessPareto(crossHarnessEntries),
		exp6b_crossModelTransfer: crossModelSection,
		responsiveness,
	};

	if (opts.outPath) {
		mkdirSync(resolve(opts.outPath, ".."), { recursive: true });
		writeFileSync(opts.outPath, `${JSON.stringify(fullReport, null, 2)}\n`, "utf8");
		console.log(`\nSaved full JSON report to ${opts.outPath}`);
	}
}

await main();
