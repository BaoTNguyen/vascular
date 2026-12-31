import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { PulseClient } from "../src/pulse.ts";
import { selectSeat } from "../src/seats.ts";
import { runTracerWorkflow, type TracerWorkflowConfig, type TracerWorkflowOutcome } from "../src/workflow.ts";

const REPO_ROOT = resolve(new URL("../..", import.meta.url).pathname);
const WORKER_CLI = resolve(new URL("../src/worker-cli.ts", import.meta.url).pathname);
const HEARTD_BIN = join(REPO_ROOT, "target", "debug", "heartd");

function pgConfig(): pg.PoolConfig {
	return process.env.DATABASE_URL
		? { connectionString: process.env.DATABASE_URL }
		: { host: "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test" };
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

function waitExit(child: ReturnType<typeof spawn>, timeoutMs = 45_000): Promise<number | null> {
	return new Promise((resolveExit, reject) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error("child process timed out"));
		}, timeoutMs);
		child.on("exit", (code) => {
			clearTimeout(timer);
			resolveExit(code);
		});
	});
}

function createToyRepo(root: string): { repoDir: string; remoteDir: string } {
	const repoDir = join(root, "toy-repo");
	const remoteDir = join(root, "remote.git");
	mkdirSync(join(repoDir, "tests"), { recursive: true });
	execFileSync("git", ["init", "--bare", "-q", remoteDir]);

	const git = (args: string[]) => execFileSync("git", ["-C", repoDir, ...args], { stdio: "pipe" });
	git(["init", "-q", "-b", "main"]);
	git(["config", "user.name", "Test"]);
	git(["config", "user.email", "test@vascular.invalid"]);
	writeFileSync(
		join(repoDir, "vascular.toml"),
		`version = 1\nproject = "toy"\n\n[env]\nimage = "vascular-dev:0"\ntest = ["python3", "-m", "unittest", "discover", "-s", "tests"]\n`,
	);
	writeFileSync(join(repoDir, "mathlib.py"), "def placeholder():\n    return 0\n");
	writeFileSync(
		join(repoDir, "tests", "test_mathlib.py"),
		`import unittest\nimport mathlib\n\nclass TestMath(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(mathlib.add(2, 3), 5)\n`,
	);
	git(["add", "."]);
	git(["commit", "-q", "-m", "initial commit with failing acceptance test"]);
	git(["remote", "add", "origin", remoteDir]);
	git(["push", "-q", "origin", "main"]);
	return { repoDir, remoteDir };
}

test("selectSeat walks role fallback chain and skips exhausted seats", async () => {
	const schema = `pulse_seat_${process.pid}_${Date.now().toString(36)}`;
	const home = mkdtempSync(join(tmpdir(), "plexus-seat-"));
	const pool = new pg.Pool({ ...pgConfig(), max: 2 });
	const pulse = new PulseClient({ pool, schema, home });
	try {
		await pulse.ensureSchema();
		await pulse.upsertSeat({
			seat_id: "claude-primary",
			vendor: "claude-code",
			status: "ready",
			utilization: 0.96,
			resets_at: "2026-12-09T00:00:00Z",
			active_runs: 0,
			meta: {},
		});
		await pulse.upsertSeat({
			seat_id: "codex-primary",
			vendor: "codex",
			status: "ready",
			utilization: 0.12,
			resets_at: null,
			active_runs: 0,
			meta: {},
		});
		const sel = await selectSeat(pulse, ["claude-primary", "codex-primary"]);
		assert.equal(sel.ok, true);
		if (sel.ok) assert.equal(sel.seat.seat_id, "codex-primary");
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(home, { recursive: true, force: true });
	}
});

test("Stage 1.6 tracer bullet completes end-to-end across plexus kill -9 with one sandbox", async (t) => {
	if (!existsSync("/var/run/docker.sock")) {
		t.skip("requires /var/run/docker.sock (absent inside isolated sandbox)");
		return;
	}
	if (!existsSync(HEARTD_BIN)) {
		execFileSync("cargo", ["build", "-p", "heartd"], { cwd: REPO_ROOT, stdio: "inherit" });
	}

	const suffix = `${process.pid}_${Date.now().toString(36)}`;
	const pulseSchema = `pulse_wf_${suffix}`;
	const plexusSchema = `plexus_wf_${suffix}`;
	const workDir = mkdtempSync(join(tmpdir(), "plexus-wf-"));
	const home = join(workDir, "home");
	mkdirSync(home, { recursive: true });
	const socketPath = join(workDir, "heartd.sock");
	const markerFile = join(workDir, "parked.json");
	const configPath = join(workDir, "wf-config.json");
	const outcomePath = join(workDir, "outcome.json");
	const { repoDir, remoteDir } = createToyRepo(workDir);

	// Prove acceptance test fails on base before builder runs.
	let baseFailed = false;
	try {
		execFileSync("python3", ["-m", "unittest", "discover", "-s", "tests"], { cwd: repoDir, stdio: "pipe" });
	} catch {
		baseFailed = true;
	}
	assert.equal(baseFailed, true, "acceptance test must fail on base commit");

	const pool = new pg.Pool({ ...pgConfig(), max: 2 });
	const pulse = new PulseClient({ pool, schema: pulseSchema, home });
	let heartdProc: ReturnType<typeof spawn> | null = null;
	try {
		await pulse.ensureSchema();
		await pulse.upsertSeat({
			seat_id: "claude-primary",
			vendor: "claude-code",
			status: "ready",
			utilization: 0.95,
			resets_at: "2026-12-09T00:00:00Z",
			active_runs: 0,
			meta: {},
		});
		await pulse.upsertSeat({
			seat_id: "codex-primary",
			vendor: "codex",
			status: "ready",
			utilization: 0.1,
			resets_at: null,
			active_runs: 0,
			meta: {},
		});

		heartdProc = spawn(HEARTD_BIN, [], {
			env: {
				...process.env,
				VASCULAR_HOME: home,
				HEARTD_SOCKET: socketPath,
				VASCULAR_INSTANCE: `wf_${suffix}`,
				VASCULAR_PG_DSN: pgDsnForHeartd(),
				VASCULAR_PULSE_SCHEMA: pulseSchema,
				VASCULAR_DOCKER_HOST: "unix:///var/run/docker.sock",
				VASCULAR_MIRROR_DIR: repoDir,
			},
			stdio: "pipe",
		});
		await waitForFile(socketPath, 10_000);

		await pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "workflow.failed",
			project: "toy",
			run_id: "earlier-run",
			payload: { reason: "priorfailmark: add() returned None" },
		});
		const workflowId = `tracer-${suffix}`;
		const wfCfg: TracerWorkflowConfig = {
			workflowId,
			project: "toy",
			spec: "Add function add(a, b) to mathlib.py so tests pass.",
			logAccess: { reach: "project", detail: "full" },
			logRole: "builder-low",
			repoDir,
			baseRef: "main",
			pushRemote: remoteDir,
			image: "vascular-dev:0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			runner: "command",
			networkMode: "none",
			fallbackChain: ["claude-primary", "codex-primary"],
			builderCommand: [
				"sh",
				"-c",
				// The search runs after worker 1 is killed, so it needs the restarted worker to reopen the socket.
				"sleep 1.5; for i in $(seq 50); do /vascular/brief/pulse-log search priorfailmark > /tmp/past 2>/dev/null && break; sleep 0.2; done; printf 'def add(a, b):\\n    return a + b\\n' > /work/mathlib.py && printf '# Report\\nAdded add(a, b).\\n' > /vascular/out/report.md && cat /tmp/past >> /vascular/out/report.md",
			],
			pgConfig: pgConfig(),
			plexusSchema,
			pulseSchema,
			home,
			heartdSocket: socketPath,
			markerFile,
		};
		writeFileSync(configPath, JSON.stringify(wfCfg, null, 2));

		// Run 1: start plexus worker, wait until parked on HeartdDone, then SIGKILL mid-run!
		const worker1 = spawn(
			process.execPath,
			["--experimental-strip-types", "--no-warnings", WORKER_CLI, configPath, outcomePath],
			{ stdio: "pipe" },
		);
		await waitForFile(markerFile, 15_000);
		worker1.kill("SIGKILL");
		await waitExit(worker1);

		// Run 2: restart plexus worker; it must reconcile from Postgres with STILL ONE sandbox.
		const worker2 = spawn(
			process.execPath,
			["--experimental-strip-types", "--no-warnings", WORKER_CLI, configPath, outcomePath],
			{ stdio: "pipe" },
		);
		let stderr2 = "";
		worker2.stderr?.on("data", (d) => {
			stderr2 += d.toString("utf8");
		});
		const code2 = await waitExit(worker2, 45_000);
		assert.equal(code2, 0, `restarted plexus worker failed: ${stderr2}`);

		const outcome = JSON.parse(readFileSync(outcomePath, "utf8")) as TracerWorkflowOutcome;
		assert.equal(outcome.ok, true);
		assert.equal(outcome.seatId, "codex-primary");
		assert.equal(outcome.pushedBranch, `vascular/${workflowId}`);
		assert.ok(outcome.candidateCommit && outcome.candidateCommit.length === 40);
		assert.equal(outcome.verdicts.length, 1);
		assert.equal(outcome.verdicts[0]?.status, "pass");

		// Confirm STILL ONE builder run in pulse.runs (zero duplicate sandboxes) + diff & report artifacts.
		const runs = await pulse.listRuns(20);
		const builderRuns = runs.filter((r) => r.role === "builder");
		assert.equal(builderRuns.length, 1, "expected exactly one builder sandbox across kill -9");
		assert.ok(builderRuns[0]?.artifact_hashes?.diff_patch, "expected diff_patch artifact");
		assert.ok(builderRuns[0]?.artifact_hashes?.report_md, "expected report_md artifact");
		const reportText = pulse.readArtifactBytes(builderRuns[0]!.artifact_hashes!.report_md!).toString("utf8");
		assert.match(reportText, /Added add\(a, b\)/);
		assert.match(reportText, /run=earlier-run\n.*priorfailmark: add\(\) returned None/s, "the sandboxed builder should read project history");

		// Confirm full ID chain in pulse.events and pushed branch + trailer in remote.git.
		const events = await pulse.queryEventsByRun(workflowId);
		const kinds = events.map((e) => e.kind);
		assert.ok(kinds.includes("workflow.started"));
		assert.ok(kinds.includes("workflow.equipped"));
		assert.ok(kinds.includes("workflow.completed"));

		const remoteSha = execFileSync(
			"git",
			["--git-dir", remoteDir, "rev-parse", `refs/heads/vascular/${workflowId}`],
			{ encoding: "utf8" },
		).trim();
		assert.equal(remoteSha, outcome.candidateCommit);
		const commitMsg = execFileSync(
			"git",
			["--git-dir", remoteDir, "log", "-1", "--format=%B", remoteSha],
			{ encoding: "utf8" },
		);
		assert.match(commitMsg, new RegExp(`Vascular-Run: ${workflowId}`));

		// Zero SQLite files anywhere in workDir or home.
		const allFiles = [...readdirSync(workDir), ...readdirSync(home)];
		assert.equal(
			allFiles.some((f) => f.endsWith(".sqlite") || f.endsWith(".db")),
			false,
			"expected zero SQLite files",
		);
	} finally {
		if (heartdProc && heartdProc.exitCode === null) {
			heartdProc.kill("SIGTERM");
			await waitExit(heartdProc, 5_000).catch(() => {});
		}
		await pool.query(`DROP SCHEMA IF EXISTS "${pulseSchema}" CASCADE`).catch(() => {});
		await pool.query(`DROP SCHEMA IF EXISTS "${plexusSchema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(workDir, { recursive: true, force: true });
	}
});

test("runTracerWorkflow executes distinct workflowIds independently in the same plexusSchema while replaying identical workflowId idempotently", async (t) => {
	if (!existsSync("/var/run/docker.sock")) {
		t.skip("requires /var/run/docker.sock (absent inside isolated sandbox)");
		return;
	}
	if (!existsSync(HEARTD_BIN)) {
		execFileSync("cargo", ["build", "-p", "heartd"], { cwd: REPO_ROOT, stdio: "inherit" });
	}

	const suffix = `${process.pid}_${Date.now().toString(36)}_multi`;
	const pulseSchema = `pulse_wf_${suffix}`;
	const plexusSchema = `plexus_wf_${suffix}`;
	const workDir = mkdtempSync(join(tmpdir(), "plexus-wf-multi-"));
	const home = join(workDir, "home");
	mkdirSync(home, { recursive: true });
	const { repoDir } = createToyRepo(workDir);

	const pool = new pg.Pool({ ...pgConfig(), max: 4 });
	const pulse = new PulseClient({ pool, schema: pulseSchema, home });
	const socketPath = join(home, "heartd.sock");
	let heartdProc: ReturnType<typeof spawn> | null = null;

	try {
		await pulse.ensureSchema();
		heartdProc = spawn(HEARTD_BIN, [], {
			env: {
				...process.env,
				VASCULAR_HOME: home,
				HEARTD_SOCKET: socketPath,
				VASCULAR_INSTANCE: `wf_multi_${suffix}`,
				VASCULAR_PG_DSN: pgDsnForHeartd(),
				VASCULAR_PULSE_SCHEMA: pulseSchema,
				VASCULAR_DOCKER_HOST: "unix:///var/run/docker.sock",
				VASCULAR_MIRROR_DIR: repoDir,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		await waitForFile(socketPath, 15_000);

		const makeCfg = (workflowId: string, note: string): TracerWorkflowConfig => ({
			workflowId,
			project: "toy",
			spec: `Add add(a, b) (${note})`,
			repoDir,
			image: `vascular-dev:0@sha256:${"a".repeat(64)}`,
			runner: "command",
			builderCommand: [
				"sh",
				"-lc",
				`printf 'def add(a, b):\\n    return a + b  # ${note}\\n' > /work/mathlib.py && printf 'ok ${note}\\n' > /vascular/out/report.md`,
			],
			pgConfig: pgConfig(),
			plexusSchema,
			pulseSchema,
			home,
			heartdSocket: socketPath,
		});

		const wf1 = `wf1-${suffix}`;
		const wf2 = `wf2-${suffix}`;

		const out1 = await runTracerWorkflow(makeCfg(wf1, "first"));
		const out2 = await runTracerWorkflow(makeCfg(wf2, "second"));
		// Re-running wf1 against the same plexusSchema must idempotently return out1 without spawning a 3rd builder.
		const out1Replay = await runTracerWorkflow(makeCfg(wf1, "first"));

		assert.equal(out1.ok, true);
		assert.equal(out2.ok, true);
		assert.equal(out1.workflowId, wf1);
		assert.equal(out2.workflowId, wf2);
		assert.notEqual(out1.builderRunId, out2.builderRunId);
		assert.notEqual(out1.candidateCommit, out2.candidateCommit);
		assert.equal(out1Replay.builderRunId, out1.builderRunId);
		assert.equal(out1Replay.candidateCommit, out1.candidateCommit);

		const builderRuns = (await pulse.listRuns(20)).filter((r) => r.role === "builder");
		assert.equal(builderRuns.length, 2, "expected exactly 2 builder sandboxes for 2 distinct workflowIds");
	} finally {
		if (heartdProc && heartdProc.exitCode === null) {
			heartdProc.kill("SIGTERM");
			await waitExit(heartdProc, 5_000).catch(() => {});
		}
		await pool.query(`DROP SCHEMA IF EXISTS "${pulseSchema}" CASCADE`).catch(() => {});
		await pool.query(`DROP SCHEMA IF EXISTS "${plexusSchema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(workDir, { recursive: true, force: true });
	}
});
