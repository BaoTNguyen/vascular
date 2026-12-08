import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

const TRIALS = Number(process.argv[2] ?? 20);
const KILLS_PER_TRIAL = 3;
const rand = (lo: number, hi: number) => lo + Math.floor(Math.random() * (hi - lo));

function pgConfig(): pg.ClientConfig {
	const base: pg.ClientConfig = process.env.DATABASE_URL
		? { connectionString: process.env.DATABASE_URL }
		: { host: "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_spike_durable" };
	return { ...base, keepAlive: true, keepAliveInitialDelayMillis: 5_000, connectionTimeoutMillis: 5_000 };
}

function runWorker(dir: string, schema: string, killAfterMs: number | null): Promise<{ code: number | null; killed: boolean }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "worker.ts", dir, schema], {
			stdio: "inherit",
			env: { ...process.env, SIGNAL_MODE: "outbox" },
		});
		let killed = false;
		const timer =
			killAfterMs === null
				? null
				: setTimeout(() => {
						killed = true;
						child.kill("SIGKILL");
					}, killAfterMs);
		const guard = setTimeout(() => child.kill("SIGKILL"), 60_000);
		child.on("exit", (code) => {
			if (timer) clearTimeout(timer);
			clearTimeout(guard);
			resolve({ code, killed });
		});
	});
}

const lines = (dir: string) =>
	existsSync(join(dir, "effects.ndjson"))
		? readFileSync(join(dir, "effects.ndjson"), "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l))
		: [];

const admin = new pg.Client(pgConfig());
await admin.connect();

const runTag = `${Date.now().toString(36)}_${Math.floor(Math.random() * 1e5).toString(36)}`;
let passed = 0;
let sqliteSeen = 0;
const summary: unknown[] = [];

for (let t = 1; t <= TRIALS; t++) {
	const schema = `spike_t${t}_${runTag}`;
	const dir = mkdtempSync(join(tmpdir(), "durable-kill-pg-"));
	await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
	await admin.query(`DROP SCHEMA IF EXISTS "${schema}_ext" CASCADE`);
	await admin.query(`CREATE SCHEMA "${schema}"`);
	await admin.query(`CREATE SCHEMA "${schema}_ext"`);
	await admin.query(`
		CREATE TABLE "${schema}_ext".signal_outbox (
			id SERIAL PRIMARY KEY,
			approved_by TEXT NOT NULL,
			delivered BOOLEAN NOT NULL DEFAULT false
		)
	`);

	let signalSent = false;
	const sendOnce = async () => {
		if (signalSent) return;
		signalSent = true;
		await admin.query(`INSERT INTO "${schema}_ext".signal_outbox (approved_by) VALUES ('operator')`);
		await admin.query(`SELECT pg_notify($1, 'operator')`, [`spike_sig_${schema}`]);
	};

	const approveAt = rand(200, 2500);
	const started = Date.now();
	const approver = setTimeout(() => {
		void sendOnce();
	}, approveAt);

	let kills = 0;
	let finished = false;
	for (let i = 0; i < KILLS_PER_TRIAL + 1 && !finished; i++) {
		const killAt = i < KILLS_PER_TRIAL ? rand(30, 1200) : null;
		const r = await runWorker(dir, schema, killAt);
		if (r.killed) kills++;
		finished = r.code === 0 && !r.killed;
	}
	clearTimeout(approver);
	await sendOnce();
	if (!finished) finished = (await runWorker(dir, schema, null)).code === 0;

	const fx = lines(dir);
	const once = fx.filter((e) => e.kind === "once").length;
	const journalSteps = new Set(fx.filter((e) => e.kind === "journal").map((e) => e.key)).size;
	const journalRepeats = fx.filter((e) => e.kind === "journal").length - journalSteps;
	const signalCalls = fx.filter((e) => e.kind === "signal_call").length;
	const hasSqlite = readdirSync(dir).some((f) => f.endsWith(".sqlite") || f.endsWith(".sqlite-wal") || f.endsWith(".db"));
	if (hasSqlite) sqliteSeen++;
	const outcomes = existsSync(join(dir, "outcome.json"))
		? readFileSync(join(dir, "outcome.json"), "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l))
		: [];
	const outcome = outcomes.at(-1);
	const ok =
		finished &&
		!hasSqlite &&
		once === 1 &&
		journalSteps === 8 &&
		outcome?.status === "completed" &&
		outcome.result.total === 360 &&
		outcome.result.approvedBy === "operator";
	if (ok) passed++;
	const row = {
		trial: t,
		ok,
		kills,
		once,
		journalSteps,
		journalRepeats,
		signalCalls,
		hasSqlite,
		outcome: outcome?.status,
		total: outcome?.result?.total,
		ms: Date.now() - started,
	};
	summary.push(row);
	console.log(JSON.stringify(row));

	await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
	await admin.query(`DROP SCHEMA IF EXISTS "${schema}_ext" CASCADE`);
	rmSync(dir, { recursive: true, force: true });
}

await admin.end();
console.log(JSON.stringify({ passed, trials: TRIALS, sqliteSeen }));
writeFileSync("out-summary.json", JSON.stringify(summary, null, 2));
process.exit(passed === TRIALS && sqliteSeen === 0 ? 0 : 1);
