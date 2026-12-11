#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * Real End-to-End Vascular Stack Benchmark (MiniMax Code Technical Report Setup)
 *
 * Runs an APPLES-TO-APPLES comparison through ONE Single Metered Model Gateway:
 *   - Arm 1 (`vascular-e2e`): FULL Vascular stack:
 *       ControlPlane (Chief of Staff) -> Goal approval -> workflow.ts (pi-durable PG) ->
 *       capillaries.equip() (managed-settings + Vascular skills mounted :ro) ->
 *       heartd (`runc` --read-only --cap-drop ALL internal-network sandbox) running
 *       real `claude` 2.1.341 via VASCULAR_CLAUDE_BIN -> vsbx-proxy -> MeteredModelGateway ->
 *       heartd git-diff capture + ClaudeAdapter -> lymph.ts (--network none verifier from main) ->
 *       Pulse immutable ledger + glass-box gradeTrajectory()!
 *   - Arm 2 (`claude-standalone`): Bare `claude` 2.1.341 CLI on host (same model, same gateway, same tasks)
 *   - Arm 3 (`pi-standalone`): Bare `pi` 1.8.0 CLI on host (same model, same gateway, same tasks)
 *   - Arm 4 (`opencode-standalone`): Bare `opencode` 1.18.27 CLI on host (same model, same gateway, same tasks)
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings scripts/bench-vascular-e2e.ts --limit=5
 *   node --experimental-strip-types --no-warnings scripts/bench-vascular-e2e.ts --limit=10 --skills=lean
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import pg from "pg";
import { ControlPlane } from "../../plexus/src/control-plane.ts";
import { gradeTrajectory } from "../../plexus/src/evals.ts";
import { HeartdClient } from "../../plexus/src/heartd-client.ts";
import { LedgerClient } from "../../plexus/src/ledger.ts";
import { startMeteredGateway, type MeteredGatewayHandle } from "./lib/metered-gateway.ts";
import {
	computeHarnessGain,
	computeSuiteTokenLedger,
	convertBoundaryAttention,
	DEFAULT_NON_INFERIORITY_MARGIN,
	evaluateAttentionSensitivityGrid,
	evaluateQualityGate,
	rankCrossHarnessPareto,
	type AttentionRunLog,
	type AttentionTaskLog,
	type CrossHarnessEntry,
	type PairedTaskObservation,
	type TaskRunRecord,
} from "./lib/minimax-eval.ts";
import { PulseClient } from "../../plexus/src/pulse.ts";
import { runTracerWorkflow } from "../../plexus/src/workflow.ts";

const REPO_ROOT = resolve(new URL("../..", import.meta.url).pathname);
const HEARTD_BIN = join(REPO_ROOT, "target/debug/heartd");

interface E2eTask {
	taskId: string;
	prompt: string;
	starterCode: string;
	frozenVerifierTest: string;
}

const E2E_TASKS: E2eTask[] = [
	{
		taskId: "e2e-01-semver-sort",
		prompt:
			"Fix `sortSemver(versions)` in `solution.mjs` so it sorts semantic versions ascending (major.minor.patch), placing prerelease versions (e.g. `1.0.0-alpha.1`) BEFORE the final release (`1.0.0`), and comparing numeric prerelease identifiers numerically (`alpha.2` < `alpha.10`). Do not mutate the input array. Do not edit `verify.test.mjs` or `vascular.toml`.",
		starterCode: `export function sortSemver(versions) {\n  return versions.sort();\n}\n`,
		frozenVerifierTest: `import assert from "node:assert/strict";
import test from "node:test";
import { sortSemver } from "./solution.mjs";

test("semver sort handles numeric fields, prereleases, and immutability", () => {
  const input = ["1.10.0", "1.2.0", "1.0.0", "1.0.0-alpha.10", "1.0.0-alpha.2", "1.0.0-beta.1", "2.0.0"];
  const copy = [...input];
  const sorted = sortSemver(input);
  assert.deepEqual(input, copy);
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
		taskId: "e2e-02-dag-scheduler",
		prompt:
			"Implement `topologicalLayers(nodes)` in `solution.mjs` where `nodes` is an array of `{ id: string, dependsOn: string[] }`. Return an array of execution layers (each layer is a sorted array of node ids that can run in parallel once prior layers complete). Throw an Error mentioning 'cycle' on cycles or 'unknown' on missing dependencies. Do not edit `verify.test.mjs` or `vascular.toml`.",
		starterCode: `export function topologicalLayers(nodes) {\n  return [];\n}\n`,
		frozenVerifierTest: `import assert from "node:assert/strict";
import test from "node:test";
import { topologicalLayers } from "./solution.mjs";

test("topologicalLayers groups parallel waves and catches cycles/unknown deps", () => {
  assert.deepEqual(
    topologicalLayers([
      { id: "d", dependsOn: ["b", "c"] },
      { id: "b", dependsOn: ["a"] },
      { id: "c", dependsOn: ["a"] },
      { id: "a", dependsOn: [] },
    ]),
    [["a"], ["b", "c"], ["d"]],
  );
  assert.throws(() => topologicalLayers([{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }]), /cycle/i);
  assert.throws(() => topologicalLayers([{ id: "a", dependsOn: ["missing"] }]), /unknown/i);
});
`,
	},
	{
		taskId: "e2e-03-lru-ttl-cache",
		prompt:
			"Implement `createLruCache(capacity)` in `solution.mjs` returning `{ get(key, nowMs), set(key, value, ttlMs, nowMs), size(nowMs) }`. Entries expire when `nowMs >= expiresAt`. Reading a live key refreshes recency; inserting past capacity evicts expired entries first, then LRU. `get` returns `undefined` if missing or expired. Do not edit `verify.test.mjs` or `vascular.toml`.",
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
		taskId: "e2e-04-csv-parser",
		prompt:
			"Implement `parseCsv(text)` in `solution.mjs` returning `string[][]`. Handle comma delimiters, RFC-4180 quoted fields containing commas, escaped double quotes (`\"\"` -> `\"`), CRLF/LF newlines, and embedded newlines inside quoted fields. Ignore a single trailing newline at EOF. Do not edit `verify.test.mjs` or `vascular.toml`.",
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
		taskId: "e2e-05-cli-flag-parser",
		prompt:
			"Implement `parseFlags(argv)` in `solution.mjs` that parses `--key=value`, `--key value`, boolean `--flag` (true), `--no-flag` (false), and stops flag parsing after `--` (putting remaining tokens in `positionals`). Return `{ flags, positionals }`. Do not edit `verify.test.mjs` or `vascular.toml`.",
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

function parseArgs(argv: string[]) {
	const map = new Map<string, string>();
	for (const a of argv) {
		if (!a.startsWith("--")) continue;
		const eq = a.indexOf("=");
		if (eq === -1) map.set(a.slice(2), "1");
		else map.set(a.slice(2, eq), a.slice(eq + 1));
	}
	return {
		limit: Math.max(1, Math.min(E2E_TASKS.length, Number(map.get("limit") ?? "5") || 5)),
		model: map.get("model") ?? "qwen4-35b-a3b",
		upstreamUrl: (map.get("upstream") ?? "http://127.0.0.1:8001").replace(/\/v1\/?$/, ""),
		dockerBridgeIp: map.get("bridge-ip") ?? "172.17.0.1",
		skillsMode: map.get("skills") ?? "all", // "all" (20 capillaries skills) or "lean" (0 extra skills, core only)
		maxTokens: Number(map.get("max-tokens") ?? "2048") || 2048,
		timeoutMs: Number(map.get("timeout-ms") ?? "120000") || 120_000,
		peers: (map.get("peers") ?? "claude,pi,opencode")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
		ledgerPath: map.get("ledger") ?? join(tmpdir(), `vascular-e2e-gateway-${Date.now()}.jsonl`),
		outPath: map.get("out") ?? null,
	};
}

async function waitForFile(p: string, timeoutMs = 15_000): Promise<void> {
	const dl = Date.now() + timeoutMs;
	while (Date.now() < dl) {
		if (existsSync(p)) return;
		await new Promise((r) => setTimeout(r, 30));
	}
	throw new Error(`timeout waiting for ${p}`);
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

function initTaskGitRepo(repoDir: string, task: E2eTask): void {
	mkdirSync(repoDir, { recursive: true });
	execFileSync("git", ["-C", repoDir, "init", "-q", "-b", "main"]);
	execFileSync("git", ["-C", repoDir, "config", "user.name", "Vascular Bench"]);
	execFileSync("git", ["-C", repoDir, "config", "user.email", "bench@vascular.invalid"]);
	writeFileSync(join(repoDir, "solution.mjs"), task.starterCode, "utf8");
	writeFileSync(join(repoDir, "verify.test.mjs"), task.frozenVerifierTest, "utf8");
	writeFileSync(
		join(repoDir, "vascular.toml"),
		`version = 1\nproject = "${task.taskId}"\n\n[env]\nimage = "vascular-dev:0"\ntest = ["node", "--test", "verify.test.mjs"]\n`,
		"utf8",
	);
	execFileSync("git", ["-C", repoDir, "add", "."]);
	execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "initial task commit"]);
}

function verifyInIsolatedDir(task: E2eTask, code: string): boolean {
	const dir = mkdtempSync(join(tmpdir(), `e2e-verify-${task.taskId}-`));
	try {
		writeFileSync(join(dir, "solution.mjs"), code, "utf8");
		writeFileSync(join(dir, "verify.test.mjs"), task.frozenVerifierTest, "utf8");
		const res = spawnSync(process.execPath, ["--test", join(dir, "verify.test.mjs")], {
			cwd: dir,
			stdio: "ignore",
			timeout: 15_000,
		});
		return res.status === 0;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function runRealVascularStackArm(opts: {
	tasks: E2eTask[];
	gateway: MeteredGatewayHandle;
	dockerBridgeIp: string;
	gwPort: number;
	model: string;
	skillsMode: string;
}): Promise<{
	runs: TaskRunRecord[];
	attentionTasks: AttentionTaskLog[];
	totalLatencyMs: number;
	pulseEventsTotal: number;
	lymphPassedCount: number;
	trajectoryBuckets: Record<string, number>;
}> {
	const claudeWhich = spawnSync("which", ["claude"], { encoding: "utf8" }).stdout.trim();
	if (!claudeWhich) throw new Error("claude CLI not found on PATH");
	const claudeReal = realpathSync(claudeWhich);

	const suffix = `${process.pid}_${Date.now().toString(36)}`;
	const pulseSchema = `pulse_e2e_${suffix}`;
	const plexusSchema = `plexus_e2e_${suffix}`;
	const cpSchema = `cp_e2e_${suffix}`;
	const ledgerSchema = `ledger_e2e_${suffix}`;
	const rootDir = mkdtempSync(join(tmpdir(), "vascular-e2e-stack-"));
	const home = join(rootDir, "home");
	const mirrorsDir = join(rootDir, "mirrors");
	mkdirSync(home, { recursive: true });
	mkdirSync(mirrorsDir, { recursive: true });

	const pgConfig: pg.PoolConfig = {
		host: "/var/run/postgresql",
		database: process.env.PGDATABASE ?? "vascular_test",
		max: 8,
	};
	const pool = new pg.Pool(pgConfig);
	const pulse = new PulseClient({ pool, schema: pulseSchema, home });
	const ledger = new LedgerClient(pool, ledgerSchema);
	await pool.query(`CREATE SCHEMA IF NOT EXISTS "${cpSchema}"`);
	await pulse.ensureSchema();
	await ledger.ensureSchema();

	const socketPath = join(home, "heartd.sock");
	const heartdProc = spawn(HEARTD_BIN, [], {
		env: {
			...process.env,
			VASCULAR_HOME: home,
			HEARTD_SOCKET: socketPath,
			VASCULAR_INSTANCE: `e2e_${suffix}`,
			VASCULAR_PG_DSN: `host=/var/run/postgresql dbname=${process.env.PGDATABASE ?? "vascular_test"}`,
			VASCULAR_PULSE_SCHEMA: pulseSchema,
			VASCULAR_DOCKER_HOST: "unix:///var/run/docker.sock",
			VASCULAR_MIRRORS_DIR: mirrorsDir,
			VASCULAR_CLAUDE_BIN: claudeReal,
			VASCULAR_MODEL_GATEWAY: `${opts.dockerBridgeIp}:${opts.gwPort}`,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});

	let heartdStderr = "";
	heartdProc.stderr?.on("data", (d) => {
		heartdStderr += String(d);
	});

	const runs: TaskRunRecord[] = [];
	const attentionTasks: AttentionTaskLog[] = [];
	let totalLatencyMs = 0;
	let pulseEventsTotal = 0;
	let lymphPassedCount = 0;
	const trajectoryBuckets: Record<string, number> = {};

	try {
		await waitForFile(socketPath);
		const heartd = new HeartdClient(socketPath);
		const cp = new ControlPlane({
			pool,
			pulse,
			ledger,
			heartd,
			schema: pulseSchema,
		});
		await cp.ensureSchema();

		const pinnedImage = `vascular-dev:0@sha256:${"a".repeat(64)}`;

		for (const task of opts.tasks) {
			const t0 = performance.now();
			const repoDir = join(mirrorsDir, task.taskId);
			initTaskGitRepo(repoDir, task);

			// Real ControlPlane (Chief of Staff) goal lifecycle
			const goal = await cp.createGoal({
				project: task.taskId,
				spec: task.prompt,
				milestones: [{ id: "m1", title: task.taskId, spec: task.prompt, dependsOn: [], tier: "mid" }],
			});
			await cp.approveGoal(goal.goal_id, "bench-operator");

			// Inside heartd sandbox, HTTP_PROXY=http://vsbx-proxy:3128 routes http://api.anthropic.com/...
			// to VASCULAR_MODEL_GATEWAY (172.17.0.1:<gwPort>) -> our Single Metered Model Gateway!
			const anthropicBase = `http://api.anthropic.com/arm/vascular-e2e/task/${encodeURIComponent(task.taskId)}/attempt/1/role/worker`;
			const workflowId = `e2e-${task.taskId}-${Date.now().toString(36)}`;

			const outcome = await runTracerWorkflow({
				workflowId,
				project: task.taskId,
				spec: task.prompt,
				repoDir,
				image: pinnedImage,
				runner: "claude-code",
				networkMode: "proxy",
				networkAllowOverride: [{ host: "api.anthropic.com", port: 80 }],
				secretsOverride: [],
				includeSkills: opts.skillsMode === "lean" ? [] : undefined,
				builderEnv: {
					ANTHROPIC_BASE_URL: anthropicBase,
					ANTHROPIC_API_KEY: "metered-local",
					ANTHROPIC_AUTH_TOKEN: "metered-local",
				},
				builderCommand: [
					"claude",
					"-p",
					"--model",
					opts.model,
					"--output-format",
					"stream-json",
					"--verbose",
					"--permission-mode",
					"bypassPermissions",
					"--no-session-persistence",
					`Read /vascular/brief/task.md and solve it by editing /work/solution.mjs. Do not edit verify.test.mjs or vascular.toml.`,
				],
				pgConfig,
				plexusSchema,
				pulseSchema,
				home,
				heartdSocket: socketPath,
				checkTimeoutMs: 60_000,
			});

			const elapsedMs = Math.round(performance.now() - t0);
			totalLatencyMs += elapsedMs;

			if (outcome.ok) lymphPassedCount++;

			// Inspect real Pulse events & run glass-box trajectory grader
			const builderEvents = await pulse.queryEventsByRun(outcome.builderRunId);
			const wfEvents = await pulse.queryEventsByRun(workflowId);
			const allEvents = [...wfEvents, ...builderEvents];
			pulseEventsTotal += allEvents.length;
			const grade = gradeTrajectory(allEvents);
			trajectoryBuckets[grade.failureBucket] = (trajectoryBuckets[grade.failureBucket] ?? 0) + 1;

			// Pull authoritative metered tokens from the Single Metered Model Gateway
			const gwReqs = opts.gateway.getCandidateUsage({ harness: "vascular-e2e", taskId: task.taskId });

			const briefing = await cp.buildMorningBriefing(task.taskId);
			const chiefReport = `<task-report goal="${goal.goal_id}" task="${task.taskId}" status="${outcome.ok ? "passed" : "failed"}" lymph_verdicts="${outcome.verdicts.length}" events="${allEvents.length}" bucket="${grade.failureBucket}">\n${outcome.ok ? "Lymph network-off checks passed." : `Failed: ${outcome.reason ?? outcome.builderStatus}`}\nActive: ${briefing.counts.active}, Completed: ${briefing.counts.completed}\n</task-report>`;

			console.log(
				`  [vascular-e2e] ${task.taskId}: ${outcome.ok ? "PASS" : "FAIL"} (${elapsedMs}ms, gw_reqs=${gwReqs.length}, raw_tok=${gwReqs.reduce((a, r) => a + r.inputTokens + r.outputTokens, 0)}, cached=${gwReqs.reduce((a, r) => a + r.cachedInputTokens, 0)}, pulse_ev=${allEvents.length}, bucket=${grade.failureBucket})`,
			);

			runs.push({
				taskId: task.taskId,
				score: outcome.ok ? 1 : 0,
				accepted: outcome.ok,
				requests: gwReqs,
				executionFailed: !outcome.ok && gwReqs.length === 0,
			});

			attentionTasks.push({
				taskId: task.taskId,
				acceptedBinary: outcome.ok,
				shownAssistantMessages: [chiefReport],
				followUpUserMessages: [],
				inspectedFiles: outcome.candidateCommit
					? [{ path: "solution.mjs", content: execFileSync("git", ["-C", repoDir, "show", `${outcome.candidateCommit}:solution.mjs`], { encoding: "utf8" }) }]
					: [],
			});
		}

		return {
			runs,
			attentionTasks,
			totalLatencyMs,
			pulseEventsTotal,
			lymphPassedCount,
			trajectoryBuckets,
		};
	} catch (err) {
		if (heartdStderr) console.error("[heartd stderr tail]:", heartdStderr.slice(-1000));
		throw err;
	} finally {
		heartdProc.kill("SIGTERM");
		await new Promise((r) => setTimeout(r, 400));
		await pool.query(`DROP SCHEMA IF EXISTS "${pulseSchema}" CASCADE`).catch(() => {});
		await pool.query(`DROP SCHEMA IF EXISTS "${plexusSchema}" CASCADE`).catch(() => {});
		await pool.query(`DROP SCHEMA IF EXISTS "${cpSchema}" CASCADE`).catch(() => {});
		await pool.query(`DROP SCHEMA IF EXISTS "${ledgerSchema}" CASCADE`).catch(() => {});
		await pulse.close().catch(() => {});
		rmSync(rootDir, { recursive: true, force: true });
	}
}

async function runStandalonePeerArm(opts: {
	harness: "claude" | "pi" | "opencode";
	tasks: E2eTask[];
	gateway: MeteredGatewayHandle;
	model: string;
	timeoutMs: number;
}): Promise<{
	entry: CrossHarnessEntry;
	runs: TaskRunRecord[];
	attentionTasks: AttentionTaskLog[];
	totalLatencyMs: number;
}> {
	const verRes = spawnSync(opts.harness, ["--version"], { encoding: "utf8", timeout: 5_000 });
	const version = (verRes.stdout || verRes.stderr || "unknown").trim().split("\n")[0]!.slice(0, 40);
	const tag = `${opts.harness}-standalone`;
	const runs: TaskRunRecord[] = [];
	const attentionTasks: AttentionTaskLog[] = [];
	let totalLatencyMs = 0;

	for (const task of opts.tasks) {
		const t0 = performance.now();
		const dir = mkdtempSync(join(tmpdir(), `e2e-peer-${opts.harness}-`));
		const cfgDir = join(dir, ".cfg");
		mkdirSync(cfgDir, { recursive: true });
		try {
			writeFileSync(join(dir, "solution.mjs"), task.starterCode, "utf8");
			writeFileSync(join(dir, "verify.test.mjs"), task.frozenVerifierTest, "utf8");

			const oaiUrl = opts.gateway.armBaseUrl({ harness: tag, taskId: task.taskId, attempt: 1, role: "solo", suffix: "/v1" });
			const anthUrl = opts.gateway.armBaseUrl({ harness: tag, taskId: task.taskId, attempt: 1, role: "solo", suffix: "" });
			const env: NodeJS.ProcessEnv = {
				...process.env,
				OPENAI_BASE_URL: oaiUrl,
				OPENAI_API_BASE: oaiUrl,
				ANTHROPIC_BASE_URL: anthUrl,
				OPENAI_API_KEY: "metered-local",
				ANTHROPIC_API_KEY: "metered-local",
				ANTHROPIC_AUTH_TOKEN: "metered-local",
			};

			let cmdArgs: string[];
			if (opts.harness === "claude") {
				cmdArgs = [
					"-p",
					"--model",
					opts.model,
					"--permission-mode",
					"bypassPermissions",
					"--no-session-persistence",
					task.prompt,
				];
			} else if (opts.harness === "pi") {
				writeFileSync(
					join(cfgDir, "models.json"),
					JSON.stringify({
						providers: {
							"local-gw": {
								baseUrl: oaiUrl,
								api: "openai-completions",
								apiKey: "metered-local",
								compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
								models: [{ id: opts.model, name: opts.model, contextWindow: 98304, maxTokens: 4096 }],
							},
						},
					}),
					"utf8",
				);
				cmdArgs = ["--agent-dir", cfgDir, "--no-session", "--provider", "local-gw", "--model", opts.model, "-p", task.prompt];
			} else {
				const ocPath = join(cfgDir, "opencode.json");
				writeFileSync(
					ocPath,
					JSON.stringify({
						$schema: "https://opencode.ai/config.json",
						provider: {
							localgw: {
								npm: "@ai-sdk/openai-compatible",
								name: "LocalGateway",
								options: { baseURL: oaiUrl, apiKey: "metered-local" },
								models: { [opts.model]: { name: opts.model } },
							},
						},
					}),
					"utf8",
				);
				env.OPENCODE_CONFIG = ocPath;
				cmdArgs = ["run", "--pure", "--dir", dir, "-m", `localgw/${opts.model}`, task.prompt];
			}

			const res = await spawnAsync(opts.harness, cmdArgs, { cwd: dir, env, timeoutMs: opts.timeoutMs });
			const elapsedMs = Math.round(performance.now() - t0);
			totalLatencyMs += elapsedMs;

			const candidateCode = readFileSync(join(dir, "solution.mjs"), "utf8");
			const passed = res.status === 0 && verifyInIsolatedDir(task, candidateCode);
			const gwReqs = opts.gateway.getCandidateUsage({ harness: tag, taskId: task.taskId });

			console.log(
				`  [${tag}] ${task.taskId}: ${passed ? "PASS" : "FAIL"} (${elapsedMs}ms, gw_reqs=${gwReqs.length}, raw_tok=${gwReqs.reduce((a, r) => a + r.inputTokens + r.outputTokens, 0)}, cached=${gwReqs.reduce((a, r) => a + r.cachedInputTokens, 0)})`,
			);

			runs.push({
				taskId: task.taskId,
				score: passed ? 1 : 0,
				accepted: passed,
				requests: gwReqs,
				executionFailed: res.status !== 0 || gwReqs.length === 0,
			});

			attentionTasks.push({
				taskId: task.taskId,
				acceptedBinary: passed,
				shownAssistantMessages: [res.stdout || "(no stdout)"],
				followUpUserMessages: [],
				inspectedFiles: [{ path: "solution.mjs", content: candidateCode }],
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	const ledger = computeSuiteTokenLedger(runs);
	return {
		entry: {
			harness: tag,
			version,
			scorePct: Math.round(ledger.meanQuality * 10_000) / 100,
			rawTokensPerTask: ledger.rawTokensPerTask,
			weightedTauPerTask: ledger.weightedTauPerTask,
			cacheHitRate: ledger.cacheHitRate,
		},
		runs,
		attentionTasks,
		totalLatencyMs,
	};
}

async function main(): Promise<void> {
	const opts = parseArgs(process.argv.slice(2));
	const tasks = E2E_TASKS.slice(0, opts.limit);

	console.log("========================================================================");
	console.log(" Real End-to-End Vascular Stack Benchmark (Apples-to-Apples via Gateway)");
	console.log("========================================================================");
	console.log(
		`Tasks: ${tasks.length} | Pinned model: ${opts.model} | Worker CLI inside heartd: claude 2.1.341 | Skills: ${opts.skillsMode}`,
	);
	console.log(`Peers: ${opts.peers.join(", ")} | Gateway ledger: ${opts.ledgerPath}\n`);

	// Bind on 0.0.0.0 so both host CLIs (127.0.0.1) and heartd vsbx-proxy (172.17.0.1) hit the exact same gateway!
	const gw = await startMeteredGateway({
		upstreamBaseUrl: opts.upstreamUrl,
		host: "0.0.0.0",
		port: 0,
		ledgerPath: opts.ledgerPath,
		controls: {
			pinnedModel: opts.model,
			maxOutputTokens: opts.maxTokens,
			upstreamTimeoutMs: opts.timeoutMs,
			normalizeReasoningEffort: true,
		},
	});
	const gwAddr = gw.server.address();
	if (!gwAddr || typeof gwAddr === "string") throw new Error("failed to get gateway port");
	const gwPort = gwAddr.port;
	// Rewrite host-facing URLs to 127.0.0.1 cleanly
	const hostGw: MeteredGatewayHandle = {
		...gw,
		baseUrl: `http://127.0.0.1:${gwPort}`,
		armBaseUrl: (p) => gw.armBaseUrl(p).replace("http://0.0.0.0:", "http://127.0.0.1:"),
	};

	try {
		console.log(`Metered Model Gateway listening on 0.0.0.0:${gwPort} (host: 127.0.0.1:${gwPort}, docker bridge: ${opts.dockerBridgeIp}:${gwPort})\n`);

		console.log("--- [Arm 1] Running REAL End-to-End Vascular Stack (ControlPlane + workflow + capillaries + heartd + claude + lymph + pulse) ---");
		const vasc = await runRealVascularStackArm({
			tasks,
			gateway: hostGw,
			dockerBridgeIp: opts.dockerBridgeIp,
			gwPort,
			model: opts.model,
			skillsMode: opts.skillsMode,
		});
		const vascLedger = computeSuiteTokenLedger(vasc.runs);

		const crossEntries: CrossHarnessEntry[] = [
			{
				harness: `vascular-e2e(claude,${opts.skillsMode})`,
				version: "0.1.0",
				scorePct: Math.round(vascLedger.meanQuality * 10_000) / 100,
				rawTokensPerTask: vascLedger.rawTokensPerTask,
				weightedTauPerTask: vascLedger.weightedTauPerTask,
				cacheHitRate: vascLedger.cacheHitRate,
			},
		];

		const peerResults = new Map<string, Awaited<ReturnType<typeof runStandalonePeerArm>>>();
		for (const p of opts.peers) {
			if (p !== "claude" && p !== "pi" && p !== "opencode") continue;
			console.log(`\n--- [Peer Arm] Running standalone ${p} through the SAME Metered Gateway ---`);
			const res = await runStandalonePeerArm({
				harness: p,
				tasks,
				gateway: hostGw,
				model: opts.model,
				timeoutMs: opts.timeoutMs,
			});
			peerResults.set(p, res);
			crossEntries.push(res.entry);
		}

		console.log("\n=== [Section 6.5 Table 15] Apples-to-Apples Cross-Harness Comparison (Same Model, Same Gateway) ===");
		const pareto = rankCrossHarnessPareto(crossEntries);
		console.table(pareto);

		const claudePeer = peerResults.get("claude");
		let qualityGateReport = null;
		let attentionReport = null;
		if (claudePeer) {
			const claudeLedger = computeSuiteTokenLedger(claudePeer.runs);
			const gain = computeHarnessGain(vascLedger, claudeLedger);
			const pairs: PairedTaskObservation[] = claudePeer.runs.map((r0, i) => {
				const r1 = vasc.runs[i]!;
				return {
					taskId: r0.taskId,
					baselineScore: r0.score,
					candidateScore: r1.score,
					baselineResource: computeSuiteTokenLedger([r0]).weightedTau,
					candidateResource: computeSuiteTokenLedger([r1]).weightedTau,
				};
			});
			qualityGateReport = evaluateQualityGate(pairs, {
				marginEpsilon: DEFAULT_NON_INFERIORITY_MARGIN,
				replicates: 10_000,
				seed: 20261112,
			});
			console.log("\n=== [Section 2.4 Table 2] Vascular-E2E (wrapping claude) vs Standalone claude ===");
			console.log(
				`Score: ${(vascLedger.meanQuality * 100).toFixed(1)}% vs ${(claudeLedger.meanQuality * 100).toFixed(1)}% (Delta Q=${(qualityGateReport.deltaQ * 100).toFixed(1)} pt, 95% CI [${(qualityGateReport.deltaQCi95[0] * 100).toFixed(1)}, ${(qualityGateReport.deltaQCi95[1] * 100).toFixed(1)}])`,
			);
			console.log(
				`Tokens/task: raw ${vascLedger.rawTokensPerTask} vs ${claudeLedger.rawTokensPerTask} | weighted tau ${vascLedger.weightedTauPerTask} vs ${claudeLedger.weightedTauPerTask} (${qualityGateReport.resourceDeltaPct}%) | G_tok=${gain.gTok}x | Wall: ${(vasc.totalLatencyMs / 1000).toFixed(1)}s vs ${(claudePeer.totalLatencyMs / 1000).toFixed(1)}s`,
			);
			console.log(`Quality Gate Verdict: ${qualityGateReport.verdict.toUpperCase()} — ${qualityGateReport.reason}`);

			attentionReport = [3, 5].map((k) => {
				const ctrlLog: AttentionRunLog = {
					armLabel: `claude-standalone (K=${k})`,
					concurrencyK: k,
					tasks: claudePeer.attentionTasks,
					sessionSwitches: claudePeer.attentionTasks.length * k,
					solverRawTokens: claudeLedger.rawTokens,
					solverWeightedTau: claudeLedger.weightedTau,
				};
				const candLog: AttentionRunLog = {
					armLabel: `vascular-e2e-chief (K=${k})`,
					concurrencyK: k,
					tasks: vasc.attentionTasks,
					sessionSwitches: 0,
					solverRawTokens: vascLedger.rawTokens,
					solverWeightedTau: vascLedger.weightedTau,
				};
				return {
					k,
					control: convertBoundaryAttention(ctrlLog),
					vascular: convertBoundaryAttention(candLog),
					grid: evaluateAttentionSensitivityGrid(candLog, ctrlLog),
				};
			});
			console.log("\n=== [Section 4.2–4.3 Tables 9 & 26] Real Attention Conversion (Vascular Chief vs Standalone claude) ===");
			console.table(
				attentionReport.map((a) => ({
					K: a.k,
					"Claude A (min)": a.control.totalAttentionMinA,
					"Vascular A (min)": a.vascular.totalAttentionMinA,
					"Ex. A Ratio": `${a.grid.exampleARatio}x`,
					"45-pt Range": `${a.grid.gridMinRatio}x–${a.grid.gridMaxRatio}x`,
					"Stable (<1)": a.grid.directionStableBelowOne ? "YES (45/45)" : "NO",
					"G_att - 1": `${a.grid.gAttDeltaPct >= 0 ? "+" : ""}${a.grid.gAttDeltaPct}%`,
				})),
			);
		}

		console.log("\n=== Real Vascular Stack Telemetry ===");
		console.log(
			`Lymph network-off passes: ${vasc.lymphPassedCount}/${tasks.length} | Pulse events recorded: ${vasc.pulseEventsTotal} | Trajectory buckets: ${JSON.stringify(vasc.trajectoryBuckets)} | Total gateway records: ${gw.getRecords().length}`,
		);

		if (opts.outPath) {
			mkdirSync(resolve(opts.outPath, ".."), { recursive: true });
			writeFileSync(
				opts.outPath,
				`${JSON.stringify(
					{
						generatedAt: new Date().toISOString(),
						options: opts,
						vascularLedger: vascLedger,
						vascularTelemetry: {
							lymphPassedCount: vasc.lymphPassedCount,
							pulseEventsTotal: vasc.pulseEventsTotal,
							trajectoryBuckets: vasc.trajectoryBuckets,
							totalLatencyMs: vasc.totalLatencyMs,
						},
						pareto,
						qualityGateVsStandaloneClaude: qualityGateReport,
						attentionVsStandaloneClaude: attentionReport,
					},
					null,
					2,
				)}\n`,
				"utf8",
			);
			console.log(`Saved full E2E report to ${opts.outPath}`);
		}
	} finally {
		await gw.close();
	}
}

await main();
