import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const context = BACKGROUND_CONTEXT;
const dir = process.argv[2]!;
const effects = join(dir, "effects.ndjson");
const STEPS = 8;
const SLOW = Number(process.env.SLOW_EFFECT_MS ?? 0);
const GUARD = process.env.ONCE_GUARD !== "0";
const pause = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * SLOW)));

const effect = (kind: string, key: string) =>
	appendFileSync(effects, JSON.stringify({ kind, key, pid: process.pid, ts: Date.now() }) + "\n");
const alreadyDone = (key: string) =>
	existsSync(effects) && readFileSync(effects, "utf8").split("\n").some((l) => l.includes(`"key":"${key}"`) && l.includes(`"kind":"once"`));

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
			const next: State = n < STEPS ? { phase: "step", n: n + 1, total: total + value } : { phase: "once", total: total + value };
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
		},
		finish: async (task, runtime, ctx) => {
			const { total } = task.state.checkpoint as Extract<State, { phase: "finish" }>;
			const signal = await runtime.readSignal(Approval, "approval", ctx);
			const approvedBy = signal?.kind === "value" ? signal.value.by : "none";
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: { total, approvedBy } } }), ctx);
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

const registry = createRegistry();
registry.install(defineExtension({ name: "spike", tasks: [Pipeline] }));
const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "kernel.sqlite")), { models: createModels(), registry }, context);
const root = await harness.root(context);

const taskId = (await root.commit(async (tx) => {
	const doc = await tx.doc(Run, root.id);
	if (doc.taskId === null) doc.taskId = await tx.createTask(Pipeline, { id: "run-1" }, { ownership: { kind: "conversation" } });
	return doc.taskId;
}, context)) as TaskId<{ total: number; approvedBy: string }>;

const approveFile = join(dir, "approve");
const poll = setInterval(async () => {
	if (existsSync(approveFile)) await harness.signal(taskId, Approval, "approval", { by: "operator" }, context);
}, 25);

const done = await harness.waitForTask(taskId, context);
clearInterval(poll);
appendFileSync(join(dir, "outcome.json"), JSON.stringify(done.state.outcome) + "\n");
await harness.close(context);
process.exit(0);
