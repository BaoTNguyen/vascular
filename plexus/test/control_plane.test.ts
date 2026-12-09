import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { ControlPlane } from "../src/control-plane.ts";
import { HeartdClient } from "../src/heartd-client.ts";
import { LedgerClient } from "../src/ledger.ts";
import { PasskeyApprovalStore, startManagerServer } from "../src/manager.ts";
import { PulseClient } from "../src/pulse.ts";
import { buildOsc7501, buildRexHandoffArgs } from "../src/rex.ts";

test("Phase D2 control plane: SSE feed, goals, queue/steer, Rex handoff, briefing, reflection, and Chief of Staff", async () => {
	const suffix = `${process.pid}_${Date.now().toString(36)}`;
	const pulseSchema = `pulse_d2_${suffix}`;
	const ledgerSchema = `ledger_d2_${suffix}`;
	const dir = mkdtempSync(join(tmpdir(), "plexus-d2-"));
	const sockPath = join(dir, "mock-heartd.sock");

	const heartdCalls: Record<string, unknown>[] = [];
	const mockHeartd = createNetServer((socket) => {
		let buf = "";
		socket.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			let idx: number;
			while ((idx = buf.indexOf("\n")) !== -1) {
				const line = buf.slice(0, idx).trim();
				buf = buf.slice(idx + 1);
				if (!line) continue;
				const req = JSON.parse(line) as Record<string, unknown>;
				heartdCalls.push(req);
				if (req.op === "resume_run" && req.mode === "pty") {
					socket.write(
						`${JSON.stringify({
							v: 1,
							op: "ok",
							run_id: req.run_id,
							status: "completed",
							session_id: "conv-neon-99",
							writer_owner: req.owner,
							resume_command: ["agy", "--model", "gemini-4-neon-high", "--resume", "conv-neon-99"],
						})}\n`,
					);
				} else if (req.op === "resume_run") {
					socket.write(
						`${JSON.stringify({
							v: 1,
							op: "ok",
							run_id: req.run_id,
							child_run_id: `${String(req.run_id)}-r1`,
							status: "running",
							writer_owner: req.owner,
						})}\n`,
					);
				} else if (req.op === "release_writer") {
					socket.write(`${JSON.stringify({ v: 1, op: "ok", run_id: req.run_id, writer_owner: null })}\n`);
				} else if (req.op === "cancel_run") {
					socket.write(`${JSON.stringify({ v: 1, op: "ok", run_id: req.run_id, status: "killed" })}\n`);
				} else {
					socket.write(`${JSON.stringify({ v: 1, op: "ok" })}\n`);
				}
			}
		});
	});
	await new Promise<void>((r) => mockHeartd.listen(sockPath, r));

	const pool = new pg.Pool({
		host: "/var/run/postgresql",
		database: process.env.PGDATABASE ?? "vascular_test",
		max: 6,
	});
	const pulse = new PulseClient({ pool, schema: pulseSchema, home: dir });
	const ledger = new LedgerClient(pool, ledgerSchema);
	const heartd = new HeartdClient(sockPath);

	const launchedRex: { bin: string; args: string[] }[] = [];
	let failRexNext = false;
	const cp = new ControlPlane({
		pool,
		pulse,
		ledger,
		heartd,
		schema: pulseSchema,
		workdir: dir,
		rexBin: "/mock/rex",
		vascularBin: "/mock/vascular",
		rexLauncher: async (bin, args) => {
			if (failRexNext) throw new Error("rex server unavailable");
			launchedRex.push({ bin, args });
			return { stdout: JSON.stringify({ id: "rex-sess-42" }), stderr: "" };
		},
	});

	let srv: Awaited<ReturnType<typeof startManagerServer>> | null = null;
	try {
		await cp.ensureSchema();
		// Seed a completed run + verdict for queue/handoff/reflection tests.
		await pool.query(
			`INSERT INTO "${pulseSchema}".runs
			 (run_id, idempotency_key, project, role, seat_id, status, manifest_hash, manifest, session_id)
			 VALUES ('run-d2-1', 'k/d2-1', 'vascular', 'builder-high', 'agy-neon', 'completed', $1, '{}'::jsonb, 'conv-neon-99')`,
			[`sha256:${"a".repeat(64)}`],
		);
		await pulse.recordVerdict({
			run_id: "run-d2-1",
			project: "vascular",
			check_name: "ci-fast",
			status: "fail",
			blocking: true,
			summary: { exit_code: 1 },
		});

		srv = await startManagerServer({
			pool,
			pulse,
			approvals: new PasskeyApprovalStore(),
			controlPlane: cp,
		});

		// 1. Live SSE feed receives Postgres NOTIFY event on goal creation!
		const sseAbort = new AbortController();
		const sseRes = await fetch(`${srv.url}/api/events`, { signal: sseAbort.signal });
		assert.equal(sseRes.status, 200);
		assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
		const reader = sseRes.body!.getReader();
		const decoder = new TextDecoder();
		let sseBuf = "";
		const readUntil = async (needle: string) => {
			const dl = Date.now() + 5_000;
			while (!sseBuf.includes(needle) && Date.now() < dl) {
				const { value, done } = await reader.read();
				if (done) break;
				sseBuf += decoder.decode(value, { stream: true });
			}
			return sseBuf;
		};
		await readUntil("event: connected");

		// 2. Create goal -> triggers System-1 milestone tiering + live SSE push.
		const goalRes = await fetch(`${srv.url}/api/goals`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				project: "vascular",
				spec: "Refactor sandbox isolation security protocol",
				milestones: [
					{ id: "m1", title: "Sandbox security architecture", spec: "Enforce seccomp isolation", dependsOn: [] },
					{ id: "m2", title: "Update README typo", spec: "Fix typo in docs", dependsOn: [] },
				],
			}),
		});
		assert.equal(goalRes.status, 201);
		const goal = (await goalRes.json()) as {
			goal_id: string;
			milestones: { id: string; tier: string }[];
		};
		assert.equal(goal.milestones[0]?.tier, "high");
		assert.equal(goal.milestones[1]?.tier, "low");

		await readUntil("goal.created");
		assert.match(sseBuf, /goal\.created/);
		sseAbort.abort();

		// Approve goal.
		const appRes = await fetch(`${srv.url}/api/goals/${goal.goal_id}/approve`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ approved_by: "operator" }),
		});
		assert.equal(appRes.status, 200);
		assert.equal(((await appRes.json()) as { status: string }).status, "approved");

		// 3. Durable Queue -> Pause on failure -> Resume -> Drain to heartd headless resume.
		await fetch(`${srv.url}/api/runs/run-d2-1/queue`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ message: "Follow-up 1" }),
		});
		await fetch(`${srv.url}/api/runs/run-d2-1/queue`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ message: "Follow-up 2" }),
		});
		const paused = await cp.pauseQueueOnFailure("run-d2-1", "test failure");
		assert.equal(paused, 2);

		const resumeQ = await (
			await fetch(`${srv.url}/api/runs/run-d2-1/queue/resume`, { method: "POST" })
		).json();
		assert.deepEqual(resumeQ, { resumed: 2 });

		const drain = (await (
			await fetch(`${srv.url}/api/runs/run-d2-1/queue/drain`, { method: "POST" })
		).json()) as { dispatched: boolean; item: { message: string } };
		assert.equal(drain.dispatched, true);
		assert.equal(drain.item.message, "Follow-up 1");

		const remainingQ = (await (await fetch(`${srv.url}/api/runs/run-d2-1/queue`)).json()) as {
			items: { message: string }[];
		};
		assert.equal(remainingQ.items.length, 1);
		assert.equal(remainingQ.items[0]?.message, "Follow-up 2");

		// 4. Rex handoff launches OSC-7501 + EXIT-trap wrapper, and rolls back lock on launch failure.
		assert.match(buildOsc7501("working", "Running"), /\x1b\]7501;state=working;message=Running\x07/);
		const rexArgs = buildRexHandoffArgs({
			runId: "run-d2-1",
			resumeCommand: ["agy", "--resume", "conv-neon-99"],
			cwd: dir,
		});
		assert.ok(rexArgs.args.includes("new"));
		assert.ok(rexArgs.args.some((a) => a.includes("7501") && a.includes("trap cleanup EXIT")));

		const handoffRes = await fetch(`${srv.url}/api/runs/run-d2-1/handoff`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		assert.equal(handoffRes.status, 200);
		const handoff = (await handoffRes.json()) as { rex_session_id: string; writer_owner: string };
		assert.equal(handoff.rex_session_id, "rex-sess-42");
		assert.equal(handoff.writer_owner, "rex");
		assert.equal(launchedRex.length, 1);

		failRexNext = true;
		const failedHandoff = await fetch(`${srv.url}/api/runs/run-d2-1/handoff`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		assert.equal(failedHandoff.status, 500);
		assert.ok(
			heartdCalls.some((c) => c.op === "release_writer" && c.owner === "rex"),
			"failed Rex launch must release heartd writer lock",
		);
		failRexNext = false;

		// 5. Session Reflection -> proposes ledger rule -> Accept promotes it.
		const refRes = (await (
			await fetch(`${srv.url}/api/runs/run-d2-1/reflect`, { method: "POST" })
		).json()) as { proposedIds: number[] };
		assert.ok(refRes.proposedIds.length >= 1);

		const ledgerBefore = (await (await fetch(`${srv.url}/api/ledger?project=vascular`)).json()) as {
			accepted: unknown[];
			proposed: { id: number }[];
		};
		assert.equal(ledgerBefore.accepted.length, 0);
		assert.ok(ledgerBefore.proposed.length >= 1);

		await fetch(`${srv.url}/api/ledger/${refRes.proposedIds[0]}/accept`, { method: "POST" });
		const ledgerAfter = (await (await fetch(`${srv.url}/api/ledger?project=vascular`)).json()) as {
			accepted: unknown[];
		};
		assert.equal(ledgerAfter.accepted.length, 1);

		// 6. Chief of Staff message creates a goal and persists conversation history.
		const chiefRes = (await (
			await fetch(`${srv.url}/api/chief/message`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ message: "plan Add Morning Briefing panel", project: "vascular" }),
			})
		).json()) as { reply: { content: string }; actionResults: { tool: string }[] };
		assert.equal(chiefRes.actionResults[0]?.tool, "create_goal");

		const history = (await (await fetch(`${srv.url}/api/chief/messages`)).json()) as {
			messages: { role: string }[];
		};
		assert.equal(history.messages.length, 2);
		assert.equal(history.messages[0]?.role, "user");
		assert.equal(history.messages[1]?.role, "chief");

		// 7. Morning Briefing reflects newly created awaiting-approval goal.
		const brief = (await (await fetch(`${srv.url}/api/briefing?project=vascular`)).json()) as {
			counts: { awaitingApproval: number; completed: number };
		};
		assert.equal(brief.counts.awaitingApproval, 1);
		assert.equal(brief.counts.completed, 1);
	} finally {
		if (srv) await srv.close();
		await new Promise<void>((r) => mockHeartd.close(() => r()));
		await pool.query(`DROP SCHEMA IF EXISTS "${pulseSchema}" CASCADE`).catch(() => {});
		await pool.query(`DROP SCHEMA IF EXISTS "${ledgerSchema}" CASCADE`).catch(() => {});
		await pulse.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
