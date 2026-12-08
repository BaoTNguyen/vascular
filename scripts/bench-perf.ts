import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import pg from "pg";
import { HeartdClient } from "../plexus/src/heartd-client.ts";
import { runLymphChecks } from "../plexus/src/lymph.ts";
import { executeMilestoneGraph } from "../plexus/src/planner.ts";
import { PulseClient } from "../plexus/src/pulse.ts";

const REPO_ROOT = resolve(new URL("..", import.meta.url).pathname);
const HEARTD_BIN = join(REPO_ROOT, "target", "debug", "heartd");

const PROTECTED_RO = [
	"/work/.git/config",
	"/work/.git/hooks",
	"/work/.claude",
	"/work/.mcp.json",
	"/work/.vscode",
	"/work/.devcontainer",
	"/work/AGENTS.md",
	"/work/CLAUDE.md",
	"/work/.codex",
	"/work/.agents",
];

function median(vals: number[]): number {
	const s = [...vals].sort((a, b) => a - b);
	return s[Math.floor(s.length / 2)]!;
}

async function waitForFile(p: string, timeoutMs = 10_000): Promise<void> {
	const dl = Date.now() + timeoutMs;
	while (Date.now() < dl) {
		if (existsSync(p)) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`timeout waiting for ${p}`);
}

async function waitRunDone(heartd: HeartdClient, key: string): Promise<string> {
	for (;;) {
		const rep = await heartd.call({ v: 1, op: "get_status", idempotency_key: key });
		if (rep.op === "ok" && rep.status && ["completed", "failed", "timeout", "killed", "crashed"].includes(rep.status)) {
			return rep.status;
		}
		await new Promise((r) => setTimeout(r, 20));
	}
}

execFileSync("cargo", ["build", "--offline", "--locked", "-p", "heartd"], { cwd: REPO_ROOT, stdio: "inherit" });

const suffix = `${process.pid}_${Date.now().toString(36)}`;
const schema = `pulse_bench_${suffix}`;
const dir = mkdtempSync(join(tmpdir(), "vascular-bench-"));
const home = join(dir, "home");
const repoDir = join(dir, "toy");
const briefDir = join(dir, "brief");
mkdirSync(home, { recursive: true });
mkdirSync(repoDir, { recursive: true });
mkdirSync(briefDir, { recursive: true });
writeFileSync(join(briefDir, "task.md"), "# Bench\n");

execFileSync("git", ["-C", repoDir, "init", "-q", "-b", "main"]);
execFileSync("git", ["-C", repoDir, "config", "user.name", "Bench"]);
execFileSync("git", ["-C", repoDir, "config", "user.email", "bench@vascular.invalid"]);
writeFileSync(join(repoDir, "app.py"), "def ok(): return True\n");
execFileSync("git", ["-C", repoDir, "add", "."]);
execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);
const baseCommit = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

const socketPath = join(dir, "heartd.sock");
const pool = new pg.Pool({ host: "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test", max: 8 });
const pulse = new PulseClient({ pool, schema, home });
await pulse.ensureSchema();

const heartdProc = spawn(HEARTD_BIN, [], {
	env: {
		...process.env,
		VASCULAR_HOME: home,
		HEARTD_SOCKET: socketPath,
		VASCULAR_INSTANCE: `bench_${suffix}`,
		VASCULAR_PG_DSN: `host=/var/run/postgresql dbname=${process.env.PGDATABASE ?? "vascular_test"}`,
		VASCULAR_PULSE_SCHEMA: schema,
		VASCULAR_DOCKER_HOST: "unix:///var/run/docker.sock",
		VASCULAR_MIRROR_DIR: repoDir,
	},
	stdio: ["ignore", "pipe", "inherit"],
});

const listener = new pg.Client({ host: "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test" });
await listener.connect();
await listener.query("LISTEN heartd_run_done");
listener.on("notification", (m) => {
	if (m.payload?.includes("crashed")) console.error("HEARTD CRASH:", m.payload);
});

try {
	await waitForFile(socketPath);
	const heartd = new HeartdClient(socketPath);
	const img = "vascular-dev:0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	const hashA = `sha256:${"a".repeat(64)}`;

	async function runOneSandbox(tag: string, proxy: boolean): Promise<number> {
		const t0 = performance.now();
		const key = `bench/${tag}`;
		const profile = {
			profile_version: 1,
			runtime: "runc",
			image: img,
			user: { uid: 1000, gid: 1000 },
			mounts: [
				{ source: "worktree", target: "/work", mode: "rw" },
				{ source: "brief", target: "/vascular/brief", mode: "ro" },
				{ source: "out", target: "/vascular/out", mode: "rw" },
			],
			network: proxy
				? { mode: "proxy", allow: [{ host: "api.anthropic.com", port: 443 }] }
				: { mode: "none", allow: [] },
			secrets: [],
			env: {},
			limits: { memory_mb: 512, cpus: 1.0, pids: 128, disk_mb: 64, nofile: 1024, timeout_s: 30 },
			readonly_paths: PROTECTED_RO,
		};
		const manifest = {
			manifest_version: 1,
			run_id: `b-${tag}`.slice(0, 64),
			idempotency_key: key,
			project: "bench",
			role: "checker",
			attempt: 1,
			runner: { vendor: "command", cli_version: "builtin" },
			base_commit: baseCommit,
			vascular_commit: "0000000000000000000000000000000000000000",
			definition_hash: hashA,
			profile_hash: hashA,
			kit_lock: hashA,
			brief_hash: hashA,
			traceparent: "00-44444444444444444444444444444444-7777777777777777-01",
			created_at: new Date().toISOString(),
		};
		const rep = await heartd.call({
			v: 1,
			op: "start_run",
			idempotency_key: key,
			manifest,
			profile,
			brief_dir: briefDir,
			command: ["true"],
		});
		if (rep.op !== "ok") throw new Error(`start_run failed: ${JSON.stringify(rep)}`);
		const st = await waitRunDone(heartd, key);
		if (st !== "completed") throw new Error(`sandbox ${tag} ended with status=${st}`);
		return Math.round(performance.now() - t0);
	}

	// B1: Single network-off sandbox cold boot + exit (3 iterations)
	const b1: number[] = [];
	for (let i = 0; i < 3; i++) b1.push(await runOneSandbox(`netoff-${i}`, false));

	// B2: Single proxy-mode sandbox cold boot + exit (3 iterations)
	const b2: number[] = [];
	for (let i = 0; i < 3; i++) b2.push(await runOneSandbox(`proxy-${i}`, true));

	// B3: 4 independent lymph checks batch (2 iterations)
	const b3: number[] = [];
	for (let i = 0; i < 2; i++) {
		const t0 = performance.now();
		const res = await runLymphChecks({
			project: "bench",
			parentRunId: `lymph-b-${i}`,
			baseCommit,
			vascularCommit: "0000000000000000000000000000000000000000",
			briefDir,
			image: img,
			checks: [
				{ name: "c1", command: ["sh", "-c", "sleep 0.25"], parser: "exit_code", blocking: true },
				{ name: "c2", command: ["sh", "-c", "sleep 0.25"], parser: "exit_code", blocking: true },
				{ name: "c3", command: ["sh", "-c", "sleep 0.25"], parser: "exit_code", blocking: true },
				{ name: "c4", command: ["sh", "-c", "sleep 0.25"], parser: "exit_code", blocking: false },
			],
			heartd,
			pulse,
		});
		if (!res.passed) throw new Error(`lymph bench failed: ${JSON.stringify(res)}`);
		b3.push(Math.round(performance.now() - t0));
	}

	// B4: 4 independent milestones + 1 dependent milestone (simulated 150ms each)
	const t4 = performance.now();
	await executeMilestoneGraph(
		[
			{ id: "m1", title: "M1", spec: "s", dependsOn: [] },
			{ id: "m2", title: "M2", spec: "s", dependsOn: [] },
			{ id: "m3", title: "M3", spec: "s", dependsOn: [] },
			{ id: "m4", title: "M4", spec: "s", dependsOn: [] },
			{ id: "m5", title: "M5", spec: "s", dependsOn: ["m1", "m2", "m3", "m4"] },
		],
		async (node) => {
			await new Promise((r) => setTimeout(r, 150));
			return { milestoneId: node.id, commitSha: `sha-${node.id}`, summary: "ok" };
		},
	);
	const b4Ms = Math.round(performance.now() - t4);

	console.log(
		JSON.stringify(
			{
				b1_sandbox_netoff_ms: { runs: b1, median: median(b1) },
				b2_sandbox_proxy_ms: { runs: b2, median: median(b2) },
				b3_lymph_4checks_ms: { runs: b3, median: median(b3) },
				b4_milestone_dag_4plus1_ms: b4Ms,
			},
			null,
			2,
		),
	);
} finally {
	heartdProc.kill("SIGTERM");
	await new Promise((r) => setTimeout(r, 300));
	await listener.end().catch(() => {});
	await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
	await pulse.close();
	rmSync(dir, { recursive: true, force: true });
}
