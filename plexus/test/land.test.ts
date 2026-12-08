import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { DEFAULT_LANDER_TOKEN, installProtectedMainHook } from "../src/forge.ts";
import { landBranch, landWithAutofix } from "../src/land.ts";
import { PulseClient } from "../src/pulse.ts";

function initProtectedForge(dir: string): { bare: string; seed: string } {
	const bare = join(dir, "forge.git");
	const seed = join(dir, "seed");
	execFileSync("git", ["init", "--bare", "-q", bare]);
	execFileSync("git", ["init", "-q", "-b", "main", seed]);
	const git = (args: string[], envExtra?: Record<string, string>) =>
		execFileSync("git", ["-C", seed, ...args], {
			stdio: "pipe",
			env: envExtra ? { ...process.env, ...envExtra } : process.env,
		});
	git(["config", "user.name", "Test"]);
	git(["config", "user.email", "test@vascular.invalid"]);
	writeFileSync(join(seed, "README.md"), "# Toy\n");
	git(["add", "."]);
	git(["commit", "-q", "-m", "init\n\nVascular-Run: bootstrap"]);
	git(["remote", "add", "origin", bare]);
	installProtectedMainHook(bare, DEFAULT_LANDER_TOKEN);
	git(["push", "-q", "origin", "main"], { VASCULAR_LANDER_TOKEN: DEFAULT_LANDER_TOKEN });
	return { bare, seed };
}

test("Stage 3.1 protected main rejects direct push and missing Vascular-Run trailer", () => {
	const dir = mkdtempSync(join(tmpdir(), "forge-31-"));
	try {
		const { seed } = initProtectedForge(dir);
		writeFileSync(join(seed, "direct.txt"), "bypass attempt\n");
		execFileSync("git", ["-C", seed, "add", "."], { stdio: "pipe" });
		execFileSync("git", ["-C", seed, "commit", "-q", "-m", "direct commit"], { stdio: "pipe" });

		// 1. Direct push without lander token MUST fail.
		let directFailed = false;
		try {
			execFileSync("git", ["-C", seed, "push", "-q", "origin", "main"], { stdio: "pipe" });
		} catch {
			directFailed = true;
		}
		assert.equal(directFailed, true, "direct push to protected main must fail");

		// 2. Push even with lander token but missing Vascular-Run trailer MUST fail.
		let noTrailerFailed = false;
		try {
			execFileSync("git", ["-C", seed, "push", "-q", "origin", "main"], {
				stdio: "pipe",
				env: { ...process.env, VASCULAR_LANDER_TOKEN: DEFAULT_LANDER_TOKEN },
			});
		} catch {
			noTrailerFailed = true;
		}
		assert.equal(noTrailerFailed, true, "commit without Vascular-Run trailer must fail");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Stage 3.2 serial land() handles concurrent lands linearly, detects conflicts, and is crash-idempotent", async () => {
	const schema = `pulse_land_${process.pid}_${Date.now().toString(36)}`;
	const dir = mkdtempSync(join(tmpdir(), "forge-32-"));
	const home = join(dir, "home");
	const pool = new pg.Pool({
		host: "/var/run/postgresql",
		database: process.env.PGDATABASE ?? "vascular_test",
		max: 6,
	});
	const pulse = new PulseClient({ pool, schema, home });
	try {
		await pulse.ensureSchema();
		const { bare, seed } = initProtectedForge(dir);
		const git = (args: string[]) => execFileSync("git", ["-C", seed, ...args], { stdio: "pipe" });

		// Create 3 independent feature branches from main.
		for (const id of ["run-a", "run-b", "run-c"]) {
			git(["checkout", "-q", "main"]);
			git(["checkout", "-q", "-b", `vascular/${id}`]);
			writeFileSync(join(seed, `${id}.txt`), `content from ${id}\n`);
			git(["add", "."]);
			git(["commit", "-q", "-m", `add ${id}\n\nVascular-Run: ${id}`]);
			git(["push", "-q", "origin", `vascular/${id}`]);
		}

		// Land all 3 concurrently -> Postgres advisory lock serializes them; zero commits lost, linear history!
		const results = await Promise.all(
			["run-a", "run-b", "run-c"].map((id) =>
				landBranch(pool, pulse, {
					project: "toy",
					runId: id,
					remoteUrl: bare,
					branch: `vascular/${id}`,
				}),
			),
		);
		for (const r of results) {
			assert.equal(r.status, "landed");
		}

		// Simulate crash/kill -9 retry of run-b -> ancestry check returns already_landed, zero duplicate commits!
		const retry = await landBranch(pool, pulse, {
			project: "toy",
			runId: "run-b",
			remoteUrl: bare,
			branch: "vascular/run-b",
		});
		assert.equal(retry.status, "already_landed");

		// Verify linear history (zero merge commits) and all 3 files present on main!
		const merges = execFileSync("git", ["--git-dir", bare, "rev-list", "--merges", "main"], {
			encoding: "utf8",
		}).trim();
		assert.equal(merges, "", "main history must remain strictly linear");
		const commitCount = execFileSync("git", ["--git-dir", bare, "rev-list", "--count", "main"], {
			encoding: "utf8",
		}).trim();
		assert.equal(commitCount, "4", "1 init + 3 landed commits (0 duplicates)");

		// Verify conflicting branch cleanly reports `conflict` without corrupting main.
		git(["checkout", "-q", "main"]);
		git(["checkout", "-q", "-b", "vascular/run-conflict", "main"]);
		writeFileSync(join(seed, "run-a.txt"), "conflicting edit\n");
		git(["add", "."]);
		git(["commit", "-q", "-m", "conflict\n\nVascular-Run: run-conflict"]);
		git(["push", "-q", "origin", "vascular/run-conflict"]);
		const conflictRes = await landBranch(pool, pulse, {
			project: "toy",
			runId: "run-conflict",
			remoteUrl: bare,
			branch: "vascular/run-conflict",
		});
		assert.equal(conflictRes.status, "conflict");
		if (conflictRes.status === "conflict") {
			assert.deepEqual(conflictRes.conflictingFiles, ["run-a.txt"]);
		}

		// Stage 4.6 autofix on land(): resolves conflict on retry and lands linearly!
		const autofixed = await landWithAutofix(
			pool,
			pulse,
			{
				project: "toy",
				runId: "run-conflict",
				remoteUrl: bare,
				branch: "vascular/run-conflict",
			},
			async (files) => {
				assert.deepEqual(files, ["run-a.txt"]);
				git(["fetch", "-q", "origin", "main"]);
				git(["checkout", "-q", "-B", "vascular/run-conflict", "origin/main"]);
				writeFileSync(join(seed, "run-a.txt"), "content from run-a + autofix\n");
				git(["add", "run-a.txt"]);
				git(["commit", "-q", "-m", "autofix conflict\n\nVascular-Run: run-conflict"]);
				git(["push", "-q", "--force", "origin", "vascular/run-conflict"]);
				return true;
			},
		);
		assert.equal(autofixed.status, "landed");
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
