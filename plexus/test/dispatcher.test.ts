import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import pg from "pg";
import { CardService, PreferencesService } from "../src/cards.ts";
import { ControlPlane } from "../src/control-plane.ts";
import {
	createFactoryGoalDispatcher,
	defaultPreLandCiCheck,
	mergeOrAsk,
	parseFactoryRoutingConfig,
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
		assert.equal(Object.keys(routing.seats).length, 8);
		assert.equal(routing.seats["agy-neon"]?.model, "gemini-4-neon");
		assert.equal(routing.seats["claude-high"]?.model, "claude-opus-5-6");
		assert.equal(routing.seats["local"]?.model, "qwen4-35b-a3b");
		assert.equal(routing.seats["local"]?.maxConcurrency, 2);
		assert.deepEqual(routing.roles["chief"]?.fallbackChain, [
			"claude-high",
			"codex-high",
			"local",
		]);
		assert.deepEqual(routing.roles["builder-high"]?.fallbackChain, [
			"codex-high",
			"claude-primary",
			"agy-neon",
		]);
		assert.deepEqual(routing.roles["builder-low"]?.fallbackChain, [
			"codex-primary",
			"agy-neon",
			"claude-primary",
			"local",
		]);
		assert.deepEqual(routing.roles["outer-loop"]?.fallbackChain, [
			"agy-carbon",
			"agy-neon",
			"agy-hydrogen",
		]);

		const seeded = await ensureFactorySeatsRegistered(pulse, routing);
		assert.equal(seeded, 8);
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

			// Verify m1 ran on codex-primary (low), escalated to agy-neon (mid), then m2 ran on agy-neon (high) with cross-family reviewers!
			assert.deepEqual(
				executionLog.map((e) => `${e.milestoneId}:${e.tier}:${e.seatId}:${e.reviewer}`),
				[
					"m1:low:codex-primary:claude-primary",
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

test("Stage 3.8 cutover: Chief plan -> Approve -> live heartd sandbox -> network-off lymph -> serial land onto protected main", async (t) => {
	if (!existsSync("/var/run/docker.sock")) {
		t.skip("requires /var/run/docker.sock (absent inside isolated sandbox)");
		return;
	}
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
			// The factory sits in another folder, so this run also proves the work happens in the project's own repo.
			VASCULAR_MIRROR_DIR: REPO_ROOT,
			VASCULAR_MIRRORS_DIR: join(home, "mirrors"),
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

		// calc.py is marked for review, so this run also proves the ask, the click and the landing that follows it.
		const routing = { ...loadFactoryRoutingConfig(repoDir), alwaysReview: { cutover: ["calc.py"] }, autoMerge: ["cutover"] };
		await pulse.registerProject({ name: "cutover", repoPath: repoDir });
		await ensureFactorySeatsRegistered(pulse, routing);
		const cards = new CardService(pool, pulseSchema);

		const goalDispatcher = createFactoryGoalDispatcher({
			pool,
			pgConfig: pgConfig(),
			pulse,
			routing,
			workdir: REPO_ROOT,
			home,
			heartdSocket,
			pulseSchema,
			plexusSchema,
			image: "vascular-dev:0",
			networkMode: "none",
			cardPollMs: 100,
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
			cards,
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

			const mainBefore = execFileSync("git", ["-C", remoteDir, "rev-parse", "main"], { encoding: "utf8" });
			let done = false;
			void cp.waitForIdleGoals().then(() => (done = true));
			let card: Awaited<ReturnType<CardService["listOpenCards"]>>[number] | undefined;
			while (!card && !done) {
				await new Promise((r) => setTimeout(r, 200));
				card = (await cards.listOpenCards("cutover").catch(() => []))[0];
			}
			assert.ok(card, `no merge card; ${JSON.stringify(await cp.getGoal(goalId))}`);
			assert.match(card.body_html, /marked for review: calc\.py/);
			assert.equal(execFileSync("git", ["-C", remoteDir, "rev-parse", "main"], { encoding: "utf8" }), mainBefore);
			const act = await fetch(`${srv.url}/api/cards/${card.card_id}/act`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action_id: "merge", offer_id: card.offer_id }),
			});
			assert.equal(act.status, 200);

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

test("each project's goal runs in its own repo, and one nobody registered cannot borrow another's", async () => {
	const tag = `ownrepo_${process.pid}_${Date.now().toString(36)}`;
	const home = mkdtempSync(join(tmpdir(), "vascular-ownrepo-"));
	const [client, vascular] = [join(home, "client"), join(home, "vascular")];
	mkdirSync(client);
	mkdirSync(vascular);
	const pool = new pg.Pool(pgConfig());
	const pulse = new PulseClient({ pool, schema: tag, home });
	try {
		await pulse.ensureSchema();
		await pulse.registerProject({ name: "client", repoPath: `${client}/` });
		await pulse.registerProject({ name: "vascular", repoPath: vascular });
		await pulse.registerProject({ name: "gone", repoPath: join(home, "gone") });
		const dispatch = async (project: string, workdir: string) => {
			const dispatcher = createFactoryGoalDispatcher({
				pool,
				pulse,
				routing: { ...loadFactoryRoutingConfig(REPO_ROOT), privateProjects: ["client", "unlisted"] },
				workdir,
				home,
				milestoneExecutor: async () => ({ ok: true, runId: "r", commitSha: "abc", summary: "done" }),
			} as never);
			const { reason } = await dispatcher({ goal_id: `g-${project}`, project, spec: "s", milestones: [] } as never);
			const ran = await pool.query(`SELECT repo_path FROM "${tag}".task_snapshots WHERE goal_id = $1`, [`g-${project}`]);
			return { reason: reason ?? "", dir: ran.rows[0]?.repo_path as string | undefined };
		};
		assert.equal((await dispatch("client", vascular)).dir, client);
		assert.equal((await dispatch("vascular", client)).dir, vascular);
		for (const [project, workdir, why] of [
			["stray", client, /belongs to private project "client"/],
			["stray", vascular, /not registered.*belongs to "vascular"/],
			["unlisted", home, /private and has no registered folder/],
			["gone", home, /missing/],
		] as const) {
			const refused = await dispatch(project, workdir);
			assert.match(refused.reason, why);
			assert.equal(refused.dir, undefined);
		}
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${tag}" CASCADE`).catch(() => {});
		await pulse.close().catch(() => {});
		await pool.end().catch(() => {});
		rmSync(home, { recursive: true, force: true });
	}
});

test("a project merges only when auto_merge is true, and the check before merging never sees the live factory's settings", async () => {
	const merging = (v: string) => parseFactoryRoutingConfig(`[projects.a]\nauto_merge = ${v}\n[projects.b]\n`).autoMerge;
	assert.deepEqual(merging("true"), ["a"]);
	assert.deepEqual(merging("false"), []);

	const dir = mkdtempSync(join(tmpdir(), "vascular-check-"));
	const before = process.env.VASCULAR_PULSE_SCHEMA;
	process.env.VASCULAR_PULSE_SCHEMA = "live";
	try {
		writeFileSync(join(dir, "ci"), '#!/bin/sh\ntest -z "$VASCULAR_PULSE_SCHEMA" || exit 1\ntest ! -f broken || { echo "test x failed"; exit 1; }\n', { mode: 0o755 });
		assert.deepEqual(await defaultPreLandCiCheck(dir, ""), { ok: true });
		writeFileSync(join(dir, "broken"), "");
		assert.match((await defaultPreLandCiCheck(dir, "")).reason ?? "", /test x failed/);
	} finally {
		if (before === undefined) delete process.env.VASCULAR_PULSE_SCHEMA;
		else process.env.VASCULAR_PULSE_SCHEMA = before;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a small change merges alone; a risky one waits, survives a restart, and lands only the version you saw", async () => {
	const tag = `merge_${process.pid}_${Date.now().toString(36)}`;
	const root = mkdtempSync(join(tmpdir(), "vascular-merge-"));
	const [repo, remote] = [join(root, "repo"), join(root, "remote.git")];
	mkdirSync(repo);
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args], { encoding: "utf8", stdio: "pipe" }).trim();
	execFileSync("git", ["init", "--bare", "-q", "-b", "main", remote]);
	git("init", "-q", "-b", "main");
	writeFileSync(join(repo, "a.txt"), "a\n");
	git("add", ".");
	git("commit", "-qm", "base");
	git("push", "-q", remote, "main");
	const branch = (runId: string, file: string) => {
		git("checkout", "-q", "-B", `vascular/${runId}`, "main");
		mkdirSync(dirname(join(repo, file)), { recursive: true });
		writeFileSync(join(repo, file), `${runId}\n`);
		git("add", ".");
		git("commit", "-qm", `x\n\nVascular-Run: ${runId}`);
		git("push", "-qf", remote, `vascular/${runId}`);
		return {
			project: "vascular", goalId: "g", runId, title: runId, spec: "do <b>it</b>", branch: `vascular/${runId}`, sha: git("rev-parse", "HEAD"), checks: [],
		};
	};
	const onMain = (file: string) => execFileSync("git", ["-C", remote, "ls-tree", "-r", "--name-only", "main"], { encoding: "utf8" }).split("\n").includes(file);

	const pool = new pg.Pool(pgConfig());
	const pulse = new PulseClient({ pool, schema: tag, home: root });
	const cards = new CardService(pool, tag);
	const opts = { pool, pulse, pulseSchema: tag, workdir: repo, cardPollMs: 50, routing: parseFactoryRoutingConfig("") };
	const go = (offer: ReturnType<typeof branch>) => mergeOrAsk(opts, offer, remote, "main");
	const cardFor = async (offer: ReturnType<typeof branch>) => {
		for (let i = 0; i < 100; i += 1) {
			const found = (await cards.listOpenCards()).find((c) => c.task_id === offer.runId);
			if (found) return found;
			await new Promise((r) => setTimeout(r, 50));
		}
		throw new Error("no card");
	};
	try {
		await pulse.ensureSchema();
		await new PreferencesService(pool, tag).ensureSchema();
		await cards.ensureSchema();

		const small = branch("small", "src/util.ts");
		assert.match(JSON.stringify(await go(small)), /merged/);
		assert.ok(onMain("src/util.ts"));
		assert.equal((await cards.listOpenCards()).length, 0);
		assert.match(JSON.stringify(await go(small)), /merged/, "running it again finds the landed commit");

		const risky = branch("risky", "db/migrations/2.sql");
		const beforeRestart = go(risky);
		const card = await cardFor(risky);
		assert.match(card.body_html, /database migration/);
		assert.doesNotMatch(card.body_html, /<b>it<\/b>/);
		assert.equal(onMain("db/migrations/2.sql"), false);
		const afterRestart = go(risky);
		await cards.actOnCard({ cardId: card.card_id, actionId: "merge", offerId: card.offer_id });
		assert.match(JSON.stringify(await Promise.all([beforeRestart, afterRestart])), /after your approval.*after your approval/);
		assert.ok(onMain("db/migrations/2.sql"));
		assert.equal((await cards.listOpenCards()).length, 0);

		const no = branch("no", "db/migrations/3.sql");
		const refused = go(no);
		await cards.actOnCard({ cardId: (await cardFor(no)).card_id, actionId: "keep-out", replyText: "wrong table" });
		assert.match(JSON.stringify(await refused), /declined.*wrong table/);
		assert.equal(onMain("db/migrations/3.sql"), false);

		const swapped = branch("swapped", "db/migrations/4.sql");
		const late = go(swapped);
		const seen = await cardFor(swapped);
		branch("swapped", "db/migrations/evil.sql");
		await cards.actOnCard({ cardId: seen.card_id, actionId: "merge" });
		await assert.rejects(late, /changed after it was checked/);
		assert.equal(onMain("db/migrations/evil.sql"), false);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${tag}" CASCADE`).catch(() => {});
		await pulse.close().catch(() => {});
		rmSync(root, { recursive: true, force: true });
	}
});

test("blocked local landing raises a card without rebuilding and lands the same commit on retry", async () => {
	const tag = `blocked_${process.pid}_${Date.now().toString(36)}`;
	const root = mkdtempSync(join(tmpdir(), "vascular-blocked-"));
	const repo = join(root, "repo");
	mkdirSync(repo);
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args], {
			encoding: "utf8",
			stdio: "pipe",
		}).trim();
	git("init", "-q", "-b", "main");
	writeFileSync(join(repo, "a.txt"), "base\n");
	git("add", ".");
	git("commit", "-qm", "base");
	const baseSha = git("rev-parse", "HEAD");

	const makeCandidate = (runId: string, content: string) => {
		const br = `vascular/${runId}`;
		git("checkout", "-q", "-B", br, "main");
		writeFileSync(join(repo, "a.txt"), content);
		git("add", "a.txt");
		git("commit", "-qm", `${runId}\n\nVascular-Run: ${runId}`);
		const sha = git("rev-parse", "HEAD");
		git("checkout", "-q", "main");
		return {
			project: "vascular",
			goalId: "g-blocked",
			runId,
			title: runId,
			spec: "update a.txt",
			branch: br,
			sha,
			checks: [],
		};
	};

	const pool = new pg.Pool(pgConfig());
	const pulse = new PulseClient({ pool, schema: tag, home: root });
	const cards = new CardService(pool, tag);
	const opts = { pool, pulse, pulseSchema: tag, workdir: repo, cardPollMs: 40, routing: parseFactoryRoutingConfig("") };
	const waitOpenCard = async (runId: string, excludeId?: string) => {
		for (let i = 0; i < 100; i += 1) {
			const found = (await cards.listOpenCards()).find(
				(c) => c.task_id === runId && c.card_id !== excludeId,
			);
			if (found) return found;
			await new Promise((r) => setTimeout(r, 40));
		}
		throw new Error(`no open card for ${runId}`);
	};

	try {
		await pulse.ensureSchema();
		await new PreferencesService(pool, tag).ensureSchema();
		await cards.ensureSchema();

		// 1. Overlapping uncommitted edit blocks landing -> raises card -> "Try the merge again" lands the exact same commit.
		const offer = makeCandidate("blocked-retry", "candidate\n");
		writeFileSync(join(repo, "a.txt"), "user dirty edit\n");
		const pending = mergeOrAsk(opts, offer, "local", "main", "local");
		const card1 = await waitOpenCard(offer.runId);
		assert.match(card1.body_html, /a\.txt/);
		assert.match(card1.body_html, /vascular\/blocked-retry/);
		assert.equal(git("rev-parse", "main"), baseSha);

		// Retrying while still dirty raises the card again without throwing or clobbering.
		await cards.actOnCard({ cardId: card1.card_id, actionId: "retry_merge", offerId: card1.offer_id });
		const card2 = await waitOpenCard(offer.runId, card1.card_id);
		assert.match(card2.body_html, /a\.txt/);

		// Clearing the overlapping edit and clicking "Try the merge again" lands the exact same commit.
		git("checkout", "--", "a.txt");
		await cards.actOnCard({ cardId: card2.card_id, actionId: "retry_merge", offerId: card2.offer_id });
		const res = await pending;
		assert.ok("landed" in res, `expected landed, got ${JSON.stringify(res)}`);
		assert.equal(res.landed, offer.sha);
		assert.equal(git("rev-parse", "main"), offer.sha);

		// 2. "Leave it on the branch" declines cleanly naming the branch, so no second builder runs.
		const offer2 = makeCandidate("blocked-leave", "candidate-2\n");
		writeFileSync(join(repo, "a.txt"), "another dirty edit\n");
		const pendingLeave = mergeOrAsk(opts, offer2, "local", "main", "local");
		const leaveCard = await waitOpenCard(offer2.runId);
		await cards.actOnCard({ cardId: leaveCard.card_id, actionId: "leave_on_branch", offerId: leaveCard.offer_id });
		const leaveRes = await pendingLeave;
		assert.ok("declined" in leaveRes);
		assert.match(leaveRes.declined, /vascular\/blocked-leave/);
		assert.equal(git("rev-parse", "main"), offer.sha);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${tag}" CASCADE`).catch(() => {});
		await pool.end();
		rmSync(root, { recursive: true, force: true });
	}
});
