import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import {
	GRAPH_CHANGED_CHANNEL,
	TaskGraphCycleError,
	TaskGraphStore,
} from "../src/task-graph.ts";
import { QuotaRoomError, createTaskSweeper } from "../src/sweeper.ts";

function createTestPool(): pg.Pool {
	return new pg.Pool({
		host: "/var/run/postgresql",
		database: process.env.PGDATABASE ?? "vascular_test",
		max: 6,
	});
}

function uniqueSchema(tag: string): string {
	const rand = Math.random().toString(36).slice(2, 8);
	return `pulse_tg_${tag}_${process.pid}_${Date.now().toString(36)}_${rand}`;
}

test("TaskGraphStore: cycle detection for blocks, self-loops, and parent_id containment + NOTIFY", async () => {
	const schema = uniqueSchema("cycle");
	const pool = createTestPool();
	const graph = new TaskGraphStore({ pool, schema });
	const listenClient = await pool.connect();
	const notifications: string[] = [];

	try {
		await graph.ensureSchema();
		// Idempotent re-run
		await graph.ensureSchema();

		listenClient.on("notification", (msg) => {
			if (msg.channel === GRAPH_CHANGED_CHANNEL && msg.payload) {
				notifications.push(msg.payload);
			}
		});
		await listenClient.query(`LISTEN ${GRAPH_CHANGED_CHANNEL}`);

		const a = await graph.createTask({ taskId: "task-a", project: "vascular", title: "A", spec: "spec A" });
		const b = await graph.createTask({ taskId: "task-b", project: "vascular", title: "B", spec: "spec B" });
		const c = await graph.createTask({ taskId: "task-c", project: "vascular", title: "C", spec: "spec C" });

		// Self-loop rejected
		await assert.rejects(
			() => graph.addLink({ fromTaskId: a.task_id, toTaskId: a.task_id, linkType: "blocks" }),
			(err: unknown) => {
				assert.ok(err instanceof TaskGraphCycleError);
				assert.deepEqual(err.cycle, ["task-a", "task-a"]);
				assert.match(err.message, /task-a -> task-a/);
				return true;
			},
		);

		// Multi-hop blocks cycle: A -> B -> C -> A
		await graph.addLink({ fromTaskId: a.task_id, toTaskId: b.task_id, linkType: "blocks" });
		await graph.addLink({ fromTaskId: b.task_id, toTaskId: c.task_id, linkType: "blocks" });
		await assert.rejects(
			() => graph.addLink({ fromTaskId: c.task_id, toTaskId: a.task_id, linkType: "blocks" }),
			(err: unknown) => {
				assert.ok(err instanceof TaskGraphCycleError);
				assert.deepEqual(err.cycle, ["task-c", "task-a", "task-b", "task-c"]);
				assert.match(err.message, /task-c -> task-a -> task-b -> task-c/);
				return true;
			},
		);

		// Parent containment + blocks cycle: parent -> child, then child blocks parent
		const parent = await graph.createTask({
			taskId: "task-parent",
			project: "vascular",
			title: "Parent",
			spec: "parent spec",
		});
		const child = await graph.createTask({
			taskId: "task-child",
			parentId: parent.task_id,
			project: "vascular",
			title: "Child",
			spec: "child spec",
		});
		await assert.rejects(
			() => graph.addLink({ fromTaskId: child.task_id, toTaskId: parent.task_id, linkType: "blocks" }),
			(err: unknown) => {
				assert.ok(err instanceof TaskGraphCycleError);
				assert.deepEqual(err.cycle, ["task-child", "task-parent", "task-child"]);
				return true;
			},
		);

		// Non-blocking links (e.g. related) are allowed even in reverse
		await graph.addLink({ fromTaskId: c.task_id, toTaskId: a.task_id, linkType: "related", why: "context" });

		// Verify NOTIFY vascular_graph_changed fired
		await new Promise((r) => setTimeout(r, 50));
		assert.ok(notifications.length >= 5, `expected >= 5 notifications, got ${notifications.length}`);
	} finally {
		listenClient.release();
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pool.end();
	}
});

test("TaskGraphStore: replaceTask atomically drops old task and re-wires live incoming/outgoing blocks", async () => {
	const schema = uniqueSchema("replace");
	const pool = createTestPool();
	const graph = new TaskGraphStore({ pool, schema });

	try {
		await graph.ensureSchema();

		const up = await graph.createTask({ taskId: "up", project: "vascular", title: "Upstream", spec: "u" });
		const oldT = await graph.createTask({ taskId: "old", project: "vascular", title: "Old", spec: "o" });
		const down = await graph.createTask({ taskId: "down", project: "vascular", title: "Downstream", spec: "d" });
		const newT = await graph.createTask({ taskId: "new", project: "vascular", title: "New", spec: "n" });

		// up -> old -> down
		await graph.addLink({ fromTaskId: up.task_id, toTaskId: oldT.task_id, linkType: "blocks", needsMoment: "done" });
		await graph.addLink({
			fromTaskId: oldT.task_id,
			toTaskId: down.task_id,
			linkType: "blocks",
			needsMoment: "approved",
			why: "needs api",
		});

		// Replace old with new
		const res = await graph.replaceTask(oldT.task_id, newT.task_id);
		assert.equal(res.oldTask?.status, "dropped");
		assert.ok(res.oldTask?.closed_at !== null);
		assert.equal(res.migratedIncoming, 1);
		assert.equal(res.migratedOutgoing, 1);

		const snap = await graph.getGraph("vascular");
		// replaced_by link recorded
		assert.ok(
			snap.links.some(
				(l) => l.from_task_id === "old" && l.to_task_id === "new" && l.link_type === "replaced_by",
			),
		);
		// Re-wired blocks: up -> new and new -> down (preserving needsMoment = approved)
		assert.ok(
			snap.links.some((l) => l.from_task_id === "up" && l.to_task_id === "new" && l.link_type === "blocks"),
		);
		assert.ok(
			snap.links.some(
				(l) =>
					l.from_task_id === "new" &&
					l.to_task_id === "down" &&
					l.link_type === "blocks" &&
					l.needs_moment === "approved",
			),
		);
		// Old blocks edges removed so down is NOT stuck on dropped old task
		assert.ok(!snap.links.some((l) => l.link_type === "blocks" && (l.from_task_id === "old" || l.to_task_id === "old")));

		// Only `up` is ready now; `new` is blocked by `up`, `down` is blocked by `new`
		assert.deepEqual(snap.readyIds, ["up"]);
		assert.deepEqual(snap.blockedByMap["new"], ["up"]);
		assert.deepEqual(snap.blockedByMap["down"], ["new"]);

		// Completing `up` unblocks `new`; approving `new` unblocks `down` with builtOnTaskId = "new"
		await graph.setTaskStatus("up", "done");
		const readyAfterUp = await graph.listReady({ project: "vascular" });
		assert.deepEqual(readyAfterUp.map((t) => t.task_id), ["new"]);

		await graph.setTaskStatus("new", "approved", { branch: "feat/new", candidateCommit: "abc1234" });
		const readyAfterNewApproved = await graph.listReady({ project: "vascular" });
		assert.deepEqual(readyAfterNewApproved.map((t) => t.task_id), ["down"]);
		assert.equal(readyAfterNewApproved[0]?.builtOnTaskId, "new");
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pool.end();
	}
});

test("TaskGraphStore: approved vs done stacked starts, start_policy filtering, and priority ordering", async () => {
	const schema = uniqueSchema("stacked");
	const pool = createTestPool();
	const graph = new TaskGraphStore({ pool, schema });

	try {
		await graph.ensureSchema();

		const base = await graph.createTask({
			taskId: "base",
			project: "vascular",
			title: "Base",
			spec: "base",
			priority: 1,
		});
		const stacked = await graph.createTask({
			taskId: "stacked",
			project: "vascular",
			title: "Stacked on approved",
			spec: "stacked",
			priority: 2,
		});
		const strictDone = await graph.createTask({
			taskId: "strict-done",
			project: "vascular",
			title: "Needs done",
			spec: "strict",
			priority: 1,
		});
		await graph.createTask({
			taskId: "held",
			project: "vascular",
			title: "Captain held",
			spec: "held",
			priority: 0,
			startPolicy: "captain_held",
		});

		await graph.addLink({
			fromTaskId: base.task_id,
			toTaskId: stacked.task_id,
			linkType: "blocks",
			needsMoment: "approved",
		});
		await graph.addLink({
			fromTaskId: base.task_id,
			toTaskId: strictDone.task_id,
			linkType: "blocks",
			needsMoment: "done",
		});

		// Initially only base is ready (held has start_policy = captain_held)
		assert.deepEqual(
			(await graph.listReady({ project: "vascular" })).map((t) => t.task_id),
			["base"],
		);

		// Claim base -> running -> nothing ready
		const claimed = await graph.claimTask("base", "run-1");
		assert.equal(claimed?.status, "running");
		assert.equal(claimed?.active_run_id, "run-1");
		// Double-claim returns null
		assert.equal(await graph.claimTask("base", "run-2"), null);
		assert.deepEqual(await graph.listReady({ project: "vascular" }), []);

		// Approve base -> stacked becomes ready with builtOnTaskId = 'base', strict-done still blocked
		await graph.setTaskStatus("base", "approved", { branch: "feat/base", candidateCommit: "deadbeef" });
		const readyOnApproved = await graph.listReady({ project: "vascular" });
		assert.deepEqual(
			readyOnApproved.map((t) => ({ id: t.task_id, builtOn: t.builtOnTaskId })),
			[{ id: "stacked", builtOn: "base" }],
		);

		const snapApproved = await graph.getGraph("vascular");
		assert.deepEqual(snapApproved.blockedByMap["strict-done"], ["base"]);
		assert.equal(snapApproved.blockedByMap["stacked"], undefined);

		// Mark base done -> both strict-done (priority 1) and stacked (priority 2) ready in priority order
		await graph.setTaskStatus("base", "done");
		const readyOnDone = await graph.listReady({ project: "vascular" });
		assert.deepEqual(
			readyOnDone.map((t) => t.task_id),
			["strict-done", "stacked"],
		);
		// Since base is now 'done' (not 'approved'), builtOnTaskId is null
		assert.equal(readyOnDone.find((t) => t.task_id === "stacked")?.builtOnTaskId, null);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pool.end();
	}
});

test("TaskGraphStore: materializeGoalPlan filters conditional when parts and wires dependencies atomically", async () => {
	const schema = uniqueSchema("plan");
	const pool = createTestPool();
	const graph = new TaskGraphStore({ pool, schema });

	try {
		await graph.ensureSchema();

		const { tasks, links } = await graph.materializeGoalPlan({
			goalId: "goal-auth",
			project: "vascular",
			answers: {
				useOAuth: true,
				includeSaml: false,
				db: "postgres",
			},
			parts: [
				{
					id: "schema",
					title: "Auth DB schema",
					spec: "Create auth tables",
					priority: 1,
					when: { db: "postgres" },
				},
				{
					id: "oauth",
					title: "OAuth provider",
					spec: "Add OAuth",
					priority: 2,
					dependsOn: [{ id: "schema", needsMoment: "approved" }],
					when: "useOAuth",
				},
				{
					id: "saml",
					title: "SAML provider",
					spec: "Add SAML",
					priority: 2,
					dependsOn: ["schema"],
					when: (ans) => Boolean(ans.includeSaml),
				},
				{
					id: "ui",
					title: "Login UI",
					spec: "Wire login screen",
					priority: 3,
					dependsOn: ["oauth", "saml"],
				},
			],
		});

		// `saml` was filtered out; 3 tasks materialized
		assert.deepEqual(
			tasks.map((t) => t.task_id),
			["schema", "oauth", "ui"],
		);
		assert.ok(tasks.every((t) => t.goal_id === "goal-auth"));

		// Only 2 links: schema -> oauth (approved) and oauth -> ui (done); saml -> ui skipped
		assert.equal(links.length, 2);
		assert.ok(
			links.some(
				(l) => l.from_task_id === "schema" && l.to_task_id === "oauth" && l.needs_moment === "approved",
			),
		);
		assert.ok(
			links.some((l) => l.from_task_id === "oauth" && l.to_task_id === "ui" && l.needs_moment === "done"),
		);

		// Atomic rollback on cyclic plan
		await assert.rejects(
			() =>
				graph.materializeGoalPlan({
					goalId: "goal-bad",
					project: "vascular",
					parts: [
						{ id: "bad-1", title: "1", spec: "1", dependsOn: ["bad-2"] },
						{ id: "bad-2", title: "2", spec: "2", dependsOn: ["bad-1"] },
					],
				}),
			TaskGraphCycleError,
		);
		assert.equal(await graph.getTask("bad-1"), null);
		assert.equal(await graph.getTask("bad-2"), null);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pool.end();
	}
});

test("TaskSweeper: isolated failure, standing directions, concurrency cap, coalescing, and QuotaRoomError retry", async () => {
	const schema = uniqueSchema("sweeper");
	const pool = createTestPool();
	const graph = new TaskGraphStore({ pool, schema });

	try {
		await graph.ensureSchema();

		await graph.createTask({ taskId: "t-ok", project: "vascular", title: "OK", spec: "ok", priority: 1 });
		await graph.createTask({ taskId: "t-fail", project: "vascular", title: "Fail", spec: "fail", priority: 1 });
		await graph.createTask({ taskId: "t-quota", project: "vascular", title: "Quota", spec: "quota", priority: 2 });
		await graph.createTask({ taskId: "t-later", project: "vascular", title: "Later", spec: "later", priority: 3 });

		let quotaAvailable = false;
		const seenDirections: Record<string, string | null> = {};
		const roomBlockedEvents: Array<{ taskId: string; provider: string }> = [];

		const sweeper = createTaskSweeper({
			graph,
			project: "vascular",
			maxConcurrency: 3,
			intervalMs: 60_000,
			loadStandingDirections: async (project) => `Always run tests for ${project}`,
			onRoomBlocked: (task, err) => {
				roomBlockedEvents.push({ taskId: task.task_id, provider: err.provider });
			},
			onDispatchTask: async (task, ctx) => {
				seenDirections[task.task_id] = ctx.standingDirections;
				if (task.task_id === "t-fail") {
					throw new Error("boom in branch");
				}
				if (task.task_id === "t-quota" && !quotaAvailable) {
					throw new QuotaRoomError("anthropic seat saturated", {
						provider: "anthropic",
						retryAt: new Date(Date.now() + 300_000).toISOString(),
					});
				}
				await graph.setTaskStatus(task.task_id, "done");
			},
		});

		// First sweep: maxConcurrency=3 picks t-ok, t-fail, t-quota (t-later skipped due to concurrency)
		const first = await sweeper.sweepOnce();
		assert.deepEqual(first.dispatched.sort(), ["t-fail", "t-ok", "t-quota"]);
		assert.deepEqual(first.completed, ["t-ok"]);
		assert.deepEqual(first.failed, ["t-fail"]);
		assert.deepEqual(first.roomBlocked, ["t-quota"]);
		assert.equal(first.skippedDueToConcurrency, 1);

		// Standing directions were passed fresh to each dispatched task
		assert.equal(seenDirections["t-ok"], "Always run tests for vascular");
		assert.equal(seenDirections["t-fail"], "Always run tests for vascular");

		// Verify isolated outcomes in DB:
		// - t-ok completed despite sibling t-fail throwing
		// - t-fail is marked failed
		// - t-quota is reset to open with room_wait_json recorded
		assert.equal((await graph.getTask("t-ok"))?.status, "done");
		assert.equal((await graph.getTask("t-fail"))?.status, "failed");
		const quotaRow = await graph.getTask("t-quota");
		assert.equal(quotaRow?.status, "open");
		assert.equal(quotaRow?.room_wait_json?.provider, "anthropic");
		assert.deepEqual(roomBlockedEvents, [{ taskId: "t-quota", provider: "anthropic" }]);

		// Second sweep before quota refresh: skips t-quota (still waiting), dispatches t-later
		const second = await sweeper.sweepOnce();
		assert.deepEqual(second.dispatched, ["t-later"]);
		assert.deepEqual(second.completed, ["t-later"]);
		assert.equal((await graph.getTask("t-later"))?.status, "done");

		// Retry wrong provider -> t-quota remains waiting
		const wrongProvider = await sweeper.retryRoomWaits("openai");
		assert.deepEqual(wrongProvider.dispatched, []);
		assert.equal((await graph.getTask("t-quota"))?.status, "open");

		// Quota refreshes for anthropic -> retryRoomWaits clears room_wait_json and dispatches t-quota!
		quotaAvailable = true;
		const retried = await sweeper.retryRoomWaits("anthropic");
		assert.deepEqual(retried.dispatched, ["t-quota"]);
		assert.deepEqual(retried.completed, ["t-quota"]);
		assert.equal((await graph.getTask("t-quota"))?.status, "done");

		// Test triggerSweep coalescing + start/stop lifecycle
		sweeper.start();
		assert.equal(sweeper.isRunning, true);
		const [r1, r2, r3] = await Promise.all([
			sweeper.triggerSweep(),
			sweeper.triggerSweep(),
			sweeper.triggerSweep(),
		]);
		assert.deepEqual(r1.dispatched, []);
		assert.deepEqual(r2.dispatched, []);
		assert.deepEqual(r3.dispatched, []);
		sweeper.stop();
		assert.equal(sweeper.isRunning, false);
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pool.end();
	}
});
