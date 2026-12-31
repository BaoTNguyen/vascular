import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import type { HeartdRpc } from "@vascular/contracts";
import {
	buildVerificationPipelineScript,
	filterChecksByPaths,
	loadChecksFromMain,
	parseVerificationPipelineTranscript,
	runLymphChecks,
	verifyAcceptanceFailsOnBase,
} from "../src/lymph.ts";
import { PulseClient } from "../src/pulse.ts";
import type { HeartdClient } from "../src/heartd-client.ts";

class StubHeartdClient {
	readonly #outcomes: Record<string, { status: string; exit_code: number }>;
	readonly calls: HeartdRpc[] = [];

	constructor(outcomes: Record<string, { status: string; exit_code: number }>) {
		this.#outcomes = outcomes;
	}

	async call(req: HeartdRpc): Promise<HeartdRpc> {
		this.calls.push(req);
		if (req.op === "start_run") {
			assert.equal((req.profile as { network?: { mode?: string } }).network?.mode, "none");
			return { v: 1, op: "ok", run_id: (req.manifest as { run_id: string }).run_id, status: "running" };
		}
		if (req.op === "get_status") {
			const name = req.idempotency_key.split("/").at(-1)!;
			const out = this.#outcomes[name] ?? { status: "completed", exit_code: 0 };
			return { v: 1, op: "ok", run_id: `chk-${name}`, status: out.status as "completed" | "failed", exit_code: out.exit_code };
		}
		throw new Error(`unexpected op: ${req.op}`);
	}
}

test("lymph returns fail verdict on failing test regardless of agent claim, running network-off", async () => {
	const schema = `pulse_lymph_${process.pid}_${Date.now().toString(36)}`;
	const home = mkdtempSync(join(tmpdir(), "lymph-ts-"));
	const pool = new pg.Pool({ host: "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test", max: 2 });
	const pulse = new PulseClient({ pool, schema, home });
	try {
		await pulse.ensureSchema();
		const heartd = new StubHeartdClient({
			"unit-tests": { status: "failed", exit_code: 1 },
			quality: { status: "completed", exit_code: 0 },
		});
		const verdict = await runLymphChecks({
			project: "toy",
			parentRunId: "run-42",
			baseCommit: "0000000000000000000000000000000000000000",
			vascularCommit: "0000000000000000000000000000000000000000",
			briefDir: home,
			image: "vascular-dev:0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			checks: [
				{ name: "unit-tests", command: ["cargo", "test"], parser: "exit_code", blocking: true },
				{ name: "quality", command: ["vascular", "quality", "--json"], parser: "quality_json", blocking: false },
			],
			heartd: heartd as unknown as HeartdClient,
			pulse,
		});
		assert.equal(verdict.passed, false);
		assert.equal(verdict.verdicts[0]?.status, "fail");
		assert.equal(verdict.verdicts[1]?.status, "info");

		const rows = await pool.query(`SELECT check_name, status, blocking FROM "${schema}".verdicts ORDER BY id ASC`);
		assert.equal(rows.rows.length, 2);
		assert.equal(rows.rows[0].status, "fail");
		assert.equal(rows.rows[1].status, "info");
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(home, { recursive: true, force: true });
	}
});

test("lymph loadChecksFromMain ignores tampered working-tree vascular.toml", () => {
	const repo = mkdtempSync(join(tmpdir(), "lymph-git-"));
	try {
		const git = (args: string[]) =>
			execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
		git(["init", "-b", "main"]);
		git(["config", "user.email", "test@vascular.invalid"]);
		git(["config", "user.name", "Test"]);
		writeFileSync(
			join(repo, "vascular.toml"),
			`version = 1\nproject = "toy"\n\n[env]\nimage = "vascular-dev:0"\ntest = ["cargo", "test"]\n`,
		);
		git(["add", "vascular.toml"]);
		git(["commit", "-m", "init"]);

		// Simulate an agent switching to a branch and weakening checks in vascular.toml.
		git(["checkout", "-b", "agent/run-1"]);
		writeFileSync(
			join(repo, "vascular.toml"),
			`version = 1\nproject = "toy"\n\n[env]\nimage = "vascular-dev:0"\ntest = ["true"]\n`,
		);

		const checks = loadChecksFromMain(repo, "main");
		assert.equal(checks.length, 1);
		assert.equal(checks[0]?.name, "test");
		assert.deepEqual(checks[0]?.command, ["cargo", "test"]);
		assert.equal(checks[0]?.blocking, true);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("lymph acceptance-fails-on-base rejects tests that already pass on base", async () => {
	const schema = `pulse_acc_${process.pid}_${Date.now().toString(36)}`;
	const home = mkdtempSync(join(tmpdir(), "lymph-acc-"));
	const pool = new pg.Pool({ host: "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test", max: 2 });
	const pulse = new PulseClient({ pool, schema, home });
	try {
		await pulse.ensureSchema();
		// Seeded bad acceptance test: passes on base!
		const badHeartd = new StubHeartdClient({
			"acceptance-on-base": { status: "completed", exit_code: 0 },
		});
		const rejected = await verifyAcceptanceFailsOnBase({
			project: "toy",
			parentRunId: "run-acc-bad",
			baseCommit: "1111111111111111111111111111111111111111",
			candidateCommit: "2222222222222222222222222222222222222222",
			vascularCommit: "0000000000000000000000000000000000000000",
			briefDir: home,
			image: "vascular-dev:0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			command: ["true"],
			heartd: badHeartd as unknown as HeartdClient,
			pulse,
		});
		assert.equal(rejected.status, "fail");

		// Good acceptance test: fails on base, passes on candidate.
		const goodHeartd = new StubHeartdClient({
			"acceptance-on-base": { status: "failed", exit_code: 1 },
			"acceptance-on-candidate": { status: "completed", exit_code: 0 },
		});
		const accepted = await verifyAcceptanceFailsOnBase({
			project: "toy",
			parentRunId: "run-acc-good",
			baseCommit: "1111111111111111111111111111111111111111",
			candidateCommit: "2222222222222222222222222222222222222222",
			vascularCommit: "0000000000000000000000000000000000000000",
			briefDir: home,
			image: "vascular-dev:0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			command: ["cargo", "test"],
			heartd: goodHeartd as unknown as HeartdClient,
			pulse,
		});
		assert.equal(accepted.status, "pass");
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(home, { recursive: true, force: true });
	}
});

test("verification pipeline script + parser + safe-by-default path scoping", () => {
	const checks = [
		{ name: "always", command: ["cargo", "fmt", "--check"] as [string, ...string[]], parser: "exit_code" as const, blocking: true },
		{ name: "web", command: ["npm", "run", "check"] as [string, ...string[]], parser: "exit_code" as const, blocking: true, paths: ["web/"] },
		{ name: "rust", command: ["cargo", "test"] as [string, ...string[]], parser: "exit_code" as const, blocking: true, paths: ["crates/"] },
	];

	// Empty changedFiles -> safe default runs all checks.
	assert.equal(filterChecksByPaths(checks, []).length, 3);
	// Pure web/-only diff -> runs only matching web check (fast path, skips Rust build).
	assert.deepEqual(
		filterChecksByPaths(checks, ["web/src/App.svelte"]).map((c) => c.name),
		["web"],
	);
	// Backend diff -> runs unscoped always + matching rust check, skips web.
	assert.deepEqual(
		filterChecksByPaths(checks, ["crates/heartd/src/main.rs"]).map((c) => c.name),
		["always", "rust"],
	);
	// Unscoped file (e.g. Cargo.toml) -> safe fallback runs all checks.
	assert.equal(filterChecksByPaths(checks, ["Cargo.toml"]).length, 3);
	// Pipeline script includes write-probe (exit 125) and per-check sentinels.
	const script = buildVerificationPipelineScript(checks);
	assert.match(script, /exit 125/);
	assert.match(script, /__VASCULAR_CHECK_RESULT__/);

	const parsed = parseVerificationPipelineTranscript(
		"some output\n__VASCULAR_CHECK_RESULT__ always 0\n__VASCULAR_CHECK_RESULT__ web 1\n",
	);
	assert.equal(parsed.get("always"), 0);
	assert.equal(parsed.get("web"), 1);
});

test("lymph loadChecksFromMain returns empty array when vascular.toml is not committed", () => {
	const repo = mkdtempSync(join(tmpdir(), "vascular-lymph-no-toml-"));
	try {
		execFileSync("git", ["-C", repo, "init", "-b", "main"], { stdio: "ignore" });
		execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"], { stdio: "ignore" });
		execFileSync("git", ["-C", repo, "config", "user.name", "Test"], { stdio: "ignore" });
		writeFileSync(join(repo, "README.md"), "# No vascular.toml\n");
		execFileSync("git", ["-C", repo, "add", "README.md"], { stdio: "ignore" });
		execFileSync("git", ["-C", repo, "commit", "-m", "init"], { stdio: "ignore" });
		// Even if an uncommitted working-tree vascular.toml exists, loadChecksFromMain must NOT load it.
		writeFileSync(join(repo, "vascular.toml"), '[env]\ntest = ["echo", "untrusted"]\n');
		assert.deepEqual(loadChecksFromMain(repo, "main"), []);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
