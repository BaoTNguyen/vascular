import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { obj, str } from "@earendil-works/pi-schema";
import {
	createRegistry,
	defineDoc,
	defineExtension,
	defineSignal,
	defineTask,
	Harness,
	type TaskId,
} from "@earendil-works/pi-durable";
import { openNodePostgresStorage } from "@gscode1/pi-durable-postgres";

const context = BACKGROUND_CONTEXT;
const dir = process.argv[2]!;
const schema = process.argv[3]!;
const effects = join(dir, "effects.ndjson");
const STEPS = 8;
const SLOW = Number(process.env.SLOW_EFFECT_MS ?? 0);
const GUARD = process.env.ONCE_GUARD !== "0";
const SIGNAL_MODE = process.env.SIGNAL_MODE ?? "outbox"; // "outbox" | "before_sleep" | "during_sleep" | "park_only"
const pause = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * SLOW)));

if (!/^[a-z0-9_]+$/.test(schema)) throw new Error(`invalid schema name: ${schema}`);

function poolConfig(searchPath?: string): pg.PoolConfig {
	const base: pg.PoolConfig = process.env.DATABASE_URL
		? { connectionString: process.env.DATABASE_URL }
		: { host: "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_spike_durable" };
	return {
		...base,
		max: 1,
		keepAlive: true,
		keepAliveInitialDelayMillis: 5_000,
		connectionTimeoutMillis: 5_000,
		statement_timeout: 30_000,
		...(searchPath ? { options: `-c search_path=${searchPath}` } : {}),
	};
}

const effect = (kind: string, key: string) =>
	appendFileSync(effects, JSON.stringify({ kind, key, pid: process.pid, ts: Date.now() }) + "\n");
const alreadyDone = (key: string) =>
	existsSync(effects) &&
	readFileSync(effects, "utf8")
		.split("\n")
		.some((l) => l.includes(`"key":"${key}"`) && l.includes(`"kind":"once"`));

const Approval = defineSignal({ name: "spike.approval", version: 1, schema: obj({ by: str() }) });

type State =
	| { phase: "step"; n: number; total: number }
	| { phase: "once"; total: number }
	| { phase: "approve"; total: number }
	| { phase: "finish"; total: number };

const Pipeline = defineTask<{ id: string }, State, { total: number; approvedBy: string }>({
	name: "spike.pipeline",
	version: 1,
	initial: () => ({ phase: "step", n: 1, total: 0 }),
	phases: {
		step: async (task, runtime, ctx) => {
			const { n, total } = task.state.checkpoint as Extract<State, { phase: "step" }>;
			let value = await runtime.memo<number>(`step-${n}`, ctx);
			if (value === undefined) {
				effect("journal", `step-${n}`);
				await pause();
				value = await runtime.memo(`step-${n}`, n * 10, ctx);
			}
			const next: State =
				n < STEPS ? { phase: "step", n: n + 1, total: total + value } : { phase: "once", total: total + value };
			await runtime.sleepUntil(runtime.now() + 40 + Math.floor(Math.random() * 80), next, ctx);
		},
		once: async (task, runtime, ctx) => {
			const { total } = task.state.checkpoint as Extract<State, { phase: "once" }>;
			const key = `land:${task.input.id}`;
			if (!GUARD || !alreadyDone(key)) effect("once", key);
			await pause();
			await runtime.commit(() => ({ status: "running", checkpoint: { phase: "approve", total } }), ctx);
		},
		approve: async (task, runtime, ctx) => {
			const { total } = task.state.checkpoint as Extract<State, { phase: "approve" }>;
			await runtime.commit(
				() => ({ status: "sleeping", signals: [Approval.key("approval")], checkpoint: { phase: "finish", total } }),
				ctx,
			);
			effect("parked", "approval");
		},
		finish: async (task, runtime, ctx) => {
			const { total } = task.state.checkpoint as Extract<State, { phase: "finish" }>;
			const signal = await runtime.readSignal(Approval, "approval", ctx);
			const approvedBy = signal && "value" in signal ? signal.value.by : "none";
			await runtime.commit(
				() => ({ status: "terminal", outcome: { status: "completed", result: { total, approvedBy } } }),
				ctx,
			);
		},
	},
	abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

const Run = defineDoc<{ taskId: string | null }>({
	kind: "spike.run",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ taskId: null }),
	checkpointWhen: () => false,
});

const storage = await openNodePostgresStorage({ config: poolConfig(schema) });
const registry = createRegistry();
registry.install(defineExtension({ name: "spike", tasks: [Pipeline] }));
const harness = await Harness.open(storage, { models: createModels(), registry }, context);
const root = await harness.root(context);

const taskId = (await root.commit(async (tx) => {
	const doc = await tx.doc(Run, root.id);
	if (doc.taskId === null) {
		doc.taskId = await tx.createTask(Pipeline, { id: "run-1" }, { ownership: { kind: "conversation" } });
	}
	return doc.taskId;
}, context)) as TaskId<{ total: number; approvedBy: string }>;

// Separate listener connection for Postgres LISTEN/NOTIFY + startup reconciliation (Option 1 pattern).
const listener = new pg.Client(poolConfig());
await listener.connect();

let delivering = false;
let pendingReconcile = false;
async function reconcileOutboxOnce() {
	if (delivering) {
		pendingReconcile = true;
		return;
	}
	delivering = true;
	try {
		do {
			pendingReconcile = false;
			const res = await listener.query<{ id: number; approved_by: string }>(
				`SELECT id, approved_by FROM "${schema}_ext".signal_outbox WHERE delivered = false ORDER BY id ASC`,
			);
			for (const row of res.rows) {
				const result = await harness.signal(taskId, Approval, "approval", { by: row.approved_by }, context);
				effect("signal_call", `${row.approved_by}:${String(result)}`);
				await listener.query(`UPDATE "${schema}_ext".signal_outbox SET delivered = true WHERE id = $1`, [row.id]);
			}
		} while (pendingReconcile);
	} finally {
		delivering = false;
	}
}

if (SIGNAL_MODE === "before_sleep") {
	// Deliver ONCE immediately before the task can reach the approve/sleep phase.
	const result = await harness.signal(taskId, Approval, "approval", { by: "before-sleep" }, context);
	effect("signal_call", `before-sleep:${String(result)}`);
} else if (SIGNAL_MODE === "outbox" || SIGNAL_MODE === "during_sleep") {
	const channel = `spike_sig_${schema}`;
	listener.on("notification", () => {
		void reconcileOutboxOnce();
	});
	await listener.query(`LISTEN "${channel}"`);
	// Reconcile any signals written while worker was dead.
	await reconcileOutboxOnce();
}

const done = await harness.waitForTask(taskId, context);
await listener.end();
appendFileSync(join(dir, "outcome.json"), JSON.stringify(done.state.outcome) + "\n");
await harness.close(context);
await storage.close(context);
process.exit(0);
