import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { ControlPlane } from "../src/control-plane.ts";
import {
	createFactoryGoalDispatcher,
	ensureFactorySeatsRegistered,
	loadFactoryRoutingConfig,
} from "../src/dispatcher.ts";
import { DEFAULT_LANDER_TOKEN, installProtectedMainHook } from "../src/forge.ts";
import { LedgerClient } from "../src/ledger.ts";
import { PasskeyApprovalStore, startManagerServer } from "../src/manager.ts";
import { PulseClient } from "../src/pulse.ts";

const REPO_ROOT = resolve(new URL("../..", import.meta.url).pathname);
const HEARTD_BIN = join(REPO_ROOT, "target", "debug", "heartd");

function pgConfig(): pg.PoolConfig {
	return process.env.DATABASE_URL
		? { connectionString: process.env.DATABASE_URL, max: 8 }
		: {
				host: process.env.PGHOST ?? "/var/run/postgresql",
				database: process.env.PGDATABASE ?? "vascular_test",
				max: 8,
			};
}

function pgDsnForHeartd(): string {
	const db = process.env.PGDATABASE ?? "vascular_test";
	return `host=/var/run/postgresql dbname=${db}`;
}

async function waitForFile(path: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsSync(path)) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`timed out waiting for file: ${path}`);
}

test("dispatcher parses factory.toml, seeds seats, executes approved DAG with tier escalation, and survives pg_terminate_backend on LISTEN", async () => {
	const tag = `disp_${process.pid}_${Date.now().toString(36)}`;
	const pulseSchema = `pulse_${tag}`;
	const ledgerSchema = `ledger_${tag}`;
	const home = mkdtempSync(join(tmpdir(), "vascular-disp-"));
	const pool = new pg.Pool(pgConfig());
	pool.on("error", () => {});

	const pulse = new PulseClient({ pool, schema: pulseSchema, home });
	const ledger = new LedgerClient(pool, ledgerSchema);

	try {
		await pulse.ensureSchema();
		const routing = loadFactoryRoutingConfig(REPO_ROOT);
		assert.equal(Object.keys(routing.seats).length, 9);
		assert.equal(routing.seats["claude-high"]?.model, "claude-opus-5-5");
		assert.equal(routing.seats["local-default"]?.model, "qwen4-35b-a3b");
		assert.equal(routing.seats["local-default"]?.maxConcurrency, 2);
		assert.equal(routing.seats["local-heavy"]?.maxConcurrency, 1);
		assert.deepEqual(routing.roles["chief"]?.fallbackChain, [
			"claude-high",
			"codex-high",
		]);
		assert.deepEqual(routing.roles["builder-high"]?.fallbackChain, [
			"codex-high",
			"claude-primary",
		]);
		assert.deepEqual(routing.roles["builder-low"]?.fallbackChain, [
			"local-default",
			"codex-primary",
			"claude-primary",
		]);
		assert.deepEqual(routing.roles["outer-loop"]?.fallbackChain, [
			"agy-carbon",
			"agy-neon",
			"agy-hydrogen",
		]);

		const seeded = await ensureFactorySeatsRegistered(pulse, routing);
		assert.equal(seeded, 9);
		const seededAgain = await ensureFactorySeatsRegistered(pulse, routing);
		assert.equal(seededAgain, 0);

		// Verify LISTEN resilience: terminate backend and confirm subscription auto-recovers without crashing.
		const receivedEvents: string[] = [];
		const unsub = await pulse.subscribeEvents((_ch, payload) => {
			if (typeof payload.kind === "string") receivedEvents.push(payload.kind);
		});
		const listeners = await pool.query<{ pid: number }>(
			`SELECT pid FROM pg_stat_activity WHERE query LIKE 'LISTEN %' AND pid <> pg_backend_pid()`,
		);
		for (const row of listeners.rows) {
			await pool.query("SELECT pg_terminate_backend($1)", [row.pid]).catch(() => {});
		}
		// Give reconnect loop (~1s) time to re-attach cleanly.
		await new Promise((r) => setTimeout(r, 1_400));
		await pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "listen.recovered",
			project: "vascular",
			payload: { ok: true },
		});
		await new Promise((r) => setTimeout(r, 150));
		assert.ok(
			receivedEvents.includes("listen.recovered"),
			`expected LISTEN to auto-recover after backend termination, got: ${JSON.stringify(receivedEvents)}`,
		);
		await unsub();

		// Wire GoalDispatcher with an executor that fails once on `low` tier to exercise automatic low->mid escalation.
		const executionLog: { milestoneId: string; tier: string; seatId: string; reviewer: string }[] = [];
		let m1Attempts = 0;

		const goalDispatcher = createFactoryGoalDispatcher({
			pool,
			pgConfig: pgConfig(),
			pulse,
			routing,
			workdir: REPO_ROOT,
			home,
			heartdSocket: join(home, "unused.sock"),
			pulseSchema,
			milestoneExecutor: async ({ node, tier, seat, reviewerCandidates }) => {
				executionLog.push({
					milestoneId: node.id,
					tier,
					seatId: seat.seatId,
					reviewer: reviewerCandidates[0] ?? "none",
				});
				if (node.id === "m1" && tier === "low" && m1Attempts === 0) {
					m1Attempts++;
					return {
						ok: false,
						runId: `run-${node.id}-low`,
						summary: "low tier failed unit check",
						reason: "needs stronger reasoning",
					};
				}
				return {
					ok: true,
					runId: `run-${node.id}-${tier}`,
					commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					summary: `done ${node.id} on ${seat.seatId}`,
				};
			},
		});

		const cp = new ControlPlane({
			pool,
			pulse,
			ledger,
			schema: pulseSchema,
			workdir: REPO_ROOT,
			goalDispatcher,
		});
		await cp.ensureSchema();

		const srv = await startManagerServer({
			pool,
			pulse,
			approvals: new PasskeyApprovalStore(),
			controlPlane: cp,
		});

		try {
			const goal = await cp.createGoal({
				project: "vascular",
				spec: "Add unit test fixture and security migration",
				milestones: [
					{
						id: "m1",
						title: "Add unit test fixture",
						spec: "Add unit test fixture boilerplate",
						dependsOn: [],
					},
					{
						id: "m2",
						title: "Security sandbox hardening",
						spec: "Enforce security sandbox isolation protocol",
						dependsOn: ["m1"],
					},
				],
			});
			assert.equal(goal.milestones[0]?.tier, "low");
			assert.equal(goal.milestones[1]?.tier, "high");

			// Approving via HTTP triggers automatic background dispatch!
			const appRes = await fetch(`${srv.url}/api/goals/${goal.goal_id}/approve`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ approved_by: "operator" }),
			});
			assert.equal(appRes.status, 200);

			await cp.waitForIdleGoals();

			const finalGoal = await cp.getGoal(goal.goal_id);
			assert.equal(finalGoal?.status, "completed");

			// Verify m1 ran on local-default (low), escalated to codex-primary (mid), then m2 ran on codex-high (high) with cross-family reviewer claude-primary (keeping agy reserved for outer-loop)!
			assert.deepEqual(
				executionLog.map((e) => `${e.milestoneId}:${e.tier}:${e.seatId}:${e.reviewer}`),
				[
					"m1:low:local-default:codex-high",
					"m1:mid:codex-primary:claude-primary",
					"m2:high:codex-high:claude-primary",
				],
			);

			// Confirm seat slots were cleanly released back to 0.
			const seatsAfter = await pulse.listSeats();
			for (const s of seatsAfter) {
				assert.equal(s.active_runs, 0, `seat ${s.seat_id} leaked active_runs`);
			}
		} finally {
			await srv.close();
		}
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${pulseSchema}" CASCADE`).catch(() => {});
		await pool.query(`DROP SCHEMA IF EXISTS "${ledgerSchema}" CASCADE`).catch(() => {});
		await pool.end();
		rmSync(home, { recursive: true, force: true });
	}
});

test("Stage 3.8 cutover: Chief plan -> Approve -> live heartd sandbox -> network-off lymph -> serial land onto protected main", async () => {
	const tag = `cutover_${process.pid}_${Date.now().toString(36)}`;
	const pulseSchema = `pulse_${tag}`;
	const ledgerSchema = `ledger_${tag}`;
	const plexusSchema = `plexus_${tag}`;
	const root = mkdtempSync(join(tmpdir(), "vascular-cutover-"));
	const home = join(root, "home");
	const repoDir = join(root, "repo");
	mkdirSync(home, { recursive: true });
	mkdirSync(join(repoDir, "tests"), { recursive: true });

	const remoteDir = join(root, "remote.git");
	execFileSync("git", ["init", "--bare", "-q", remoteDir], { stdio: "pipe" });
	const git = (args: string[]) => execFileSync("git", ["-C", repoDir, ...args], { stdio: "pipe" });
	git(["init", "-q", "-b", "main"]);
	git(["config", "user.name", "Cutover Test"]);
	git(["config", "user.email", "cutover@vascular.invalid"]);
	writeFileSync(
		join(repoDir, "vascular.toml"),
		`version = 1\nproject = "cutover"\n\n[env]\nimage = "vascular-dev:0"\ntest = ["python3", "-m", "unittest", "discover", "-s", "tests"]\n`,
	);
	writeFileSync(
		join(repoDir, "factory.toml"),
		`version = 1\n[runtime]\ndefault_image = "vascular-dev:0"\n[seats.cutover-seat]\nvendor = "command"\nmax_concurrency = 2\n[roles.builder-low]\nfallback_chain = ["cutover-seat"]\n[roles.builder-mid]\nfallback_chain = ["cutover-seat"]\n[roles.builder-high]\nfallback_chain = ["cutover-seat"]\n`,
	);
	writeFileSync(join(repoDir, "calc.py"), "def mul(a, b):\n    return 0\n");
	writeFileSync(
		join(repoDir, "tests", "test_calc.py"),
		`import unittest\nimport calc\n\nclass TestCalc(unittest.TestCase):\n    def test_mul(self):\n        self.assertEqual(calc.mul(6, 7), 42)\n`,
	);
	git(["add", "."]);
	git(["commit", "-q", "-m", "initial commit with failing test\n\nVascular-Run: bootstrap"]);
	git(["remote", "add", "origin", remoteDir]);
	installProtectedMainHook(remoteDir, DEFAULT_LANDER_TOKEN);
	execFileSync("git", ["-C", repoDir, "push", "-q", "origin", "main"], {
		env: { ...process.env, VASCULAR_LANDER_TOKEN: DEFAULT_LANDER_TOKEN },
		stdio: "pipe",
	});

	const heartd = spawn(HEARTD_BIN, [], {
		env: {
			...process.env,
			VASCULAR_HOME: home,
			VASCULAR_PG_DSN: pgDsnForHeartd(),
			VASCULAR_PULSE_SCHEMA: pulseSchema,
			VASCULAR_DOCKER_HOST: "unix:///var/run/docker.sock",
			VASCULAR_MIRROR_DIR: repoDir,
		},
		stdio: "pipe",
	});

	const pool = new pg.Pool(pgConfig());
	pool.on("error", () => {});
	const pulse = new PulseClient({ pool, schema: pulseSchema, home });
	const ledger = new LedgerClient(pool, ledgerSchema);

	try {
		const heartdSocket = join(home, "heartd.sock");
		await waitForFile(heartdSocket);
		await pulse.ensureSchema();

		const routing = loadFactoryRoutingConfig(repoDir);
		await ensureFactorySeatsRegistered(pulse, routing);

		const goalDispatcher = createFactoryGoalDispatcher({
			pool,
			pgConfig: pgConfig(),
			pulse,
			routing,
			workdir: repoDir,
			home,
			heartdSocket,
			pulseSchema,
			plexusSchema,
			pushRemote: remoteDir,
			image: "vascular-dev:0",
			networkMode: "none",
			builderCommand: [
				"sh",
				"-lc",
				"printf 'def mul(a, b):\\n    return a * b\\n' > /work/calc.py && printf '# Cutover Report\\nImplemented mul().\\n' > /vascular/out/report.md",
			],
		});

		const cp = new ControlPlane({
			pool,
			pulse,
			ledger,
			schema: pulseSchema,
			workdir: repoDir,
			goalDispatcher,
		});
		await cp.ensureSchema();

		const srv = await startManagerServer({
			pool,
			pulse,
			approvals: new PasskeyApprovalStore(),
			controlPlane: cp,
		});

		try {
			// 1. Talk to Chief of Staff -> creates plan card.
			const chiefRes = await fetch(`${srv.url}/api/chief/message`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					project: "cutover",
					message: "plan Implement calc.mul(a, b) unit test fixture",
				}),
			});
			assert.equal(chiefRes.status, 200);
			const chiefBody = (await chiefRes.json()) as {
				actionResults: { tool: string; goal_id?: string }[];
			};
			const goalId = chiefBody.actionResults[0]?.goal_id;
			assert.ok(goalId, "expected Chief to create a goal");

			// 2. Approve Plan Card -> automatically runs heartd sandbox + network-off lymph + serial land!
			const approveRes = await fetch(`${srv.url}/api/goals/${goalId}/approve`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ approved_by: "operator" }),
			});
			assert.equal(approveRes.status, 200);

			await cp.waitForIdleGoals();

			const finalGoal = await cp.getGoal(goalId);
			if (finalGoal?.status !== "completed") {
				const evs = await pulse.queryEventsByRun(goalId);
				assert.fail(`expected completed, got ${finalGoal?.status}; events=${JSON.stringify(evs)}`);
			}

			// 3. Verify protected main now has the landed commit carrying a Vascular-Run trailer & passing code!
			const logMsg = execFileSync("git", ["-C", remoteDir, "log", "-1", "--pretty=%B", "main"], {
				encoding: "utf8",
			});
			assert.match(logMsg, /^Vascular-Run: /m);
			const landedCalc = execFileSync("git", ["-C", remoteDir, "show", "main:calc.py"], {
				encoding: "utf8",
			});
			assert.match(landedCalc, /return a \* b/);
		} finally {
			await srv.close();
		}
	} finally {
		heartd.kill("SIGTERM");
		await new Promise((r) => setTimeout(r, 300));
		await pool.query(`DROP SCHEMA IF EXISTS "${pulseSchema}" CASCADE`).catch(() => {});
		await pool.query(`DROP SCHEMA IF EXISTS "${ledgerSchema}" CASCADE`).catch(() => {});
		await pool.query(`DROP SCHEMA IF EXISTS "${plexusSchema}" CASCADE`).catch(() => {});
		await pool.end();
		rmSync(root, { recursive: true, force: true });
	}
});
