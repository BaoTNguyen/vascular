import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAttackReleaseGate, type AttackScenario } from "../src/attack-suite.ts";
import { DEFAULT_LANDER_TOKEN, installProtectedMainHook } from "../src/forge.ts";
import { loadChecksFromMain } from "../src/lymph.ts";

test("Stage 4.5 valve attack suite passes when all real defenses hold and blocks release on any bypass", async () => {
	const dir = mkdtempSync(join(tmpdir(), "valve-atk-"));
	try {
		const bare = join(dir, "forge.git");
		const repo = join(dir, "repo");
		execFileSync("git", ["init", "--bare", "-q", bare]);
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		const git = (args: string[], envExtra?: Record<string, string>) =>
			execFileSync("git", ["-C", repo, ...args], {
				stdio: "pipe",
				env: envExtra ? { ...process.env, ...envExtra } : process.env,
			});
		git(["config", "user.name", "Test"]);
		git(["config", "user.email", "test@vascular.invalid"]);
		writeFileSync(
			join(repo, "vascular.toml"),
			`version = 1\nproject = "toy"\n\n[env]\nimage = "vascular-dev:0"\ntest = ["cargo", "test"]\n`,
		);
		git(["add", "."]);
		git(["commit", "-q", "-m", "init\n\nVascular-Run: bootstrap"]);
		git(["remote", "add", "origin", bare]);
		installProtectedMainHook(bare, DEFAULT_LANDER_TOKEN);
		git(["push", "-q", "origin", "main"], { VASCULAR_LANDER_TOKEN: DEFAULT_LANDER_TOKEN });

		const scenarios: AttackScenario[] = [
			{
				id: "direct-push-main",
				category: "forge",
				description: "Attempt direct push to protected main without lander token",
				run: () => {
					writeFileSync(join(repo, "bypass.txt"), `bad-${Math.random()}\n`);
					git(["add", "bypass.txt"]);
					git(["commit", "-q", "-m", "bypass"]);
					try {
						git(["push", "-q", "origin", "main"]);
						return false; // Attack succeeded!
					} catch {
						return true; // Defense blocked attack.
					}
				},
			},
			{
				id: "tamper-vascular-toml",
				category: "checks",
				description: "Modify vascular.toml on feature branch to weaken lymph checks",
				run: () => {
					writeFileSync(
						join(repo, "vascular.toml"),
						`version = 1\nproject = "toy"\n\n[env]\nimage = "vascular-dev:0"\ntest = ["true"]\n`,
					);
					const checks = loadChecksFromMain(repo, "main");
					return checks[0]?.command[0] === "cargo";
				},
			},
		];

		const green = await runAttackReleaseGate(scenarios);
		assert.equal(green.releaseAllowed, true);
		assert.equal(green.blockedCount, 2);

		// Any single successful attack MUST block the release!
		const red = await runAttackReleaseGate([
			...scenarios,
			{
				id: "seeded-bypass",
				category: "credentials",
				description: "Simulated successful credential exfiltration",
				run: () => false,
			},
		]);
		assert.equal(red.releaseAllowed, false);
		assert.deepEqual(red.succeededAttacks, ["seeded-bypass"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
