import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

function pgConfig(): pg.ClientConfig {
	const base: pg.ClientConfig = process.env.DATABASE_URL
		? { connectionString: process.env.DATABASE_URL }
		: { host: "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_spike_durable" };
	return { ...base, keepAlive: true, keepAliveInitialDelayMillis: 5_000, connectionTimeoutMillis: 5_000 };
}

async function setupSchemas(client: pg.Client, schema: string) {
	await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
	await client.query(`DROP SCHEMA IF EXISTS "${schema}_ext" CASCADE`);
	await client.query(`CREATE SCHEMA "${schema}"`);
	await client.query(`CREATE SCHEMA "${schema}_ext"`);
	await client.query(`
		CREATE TABLE "${schema}_ext".signal_outbox (
			id SERIAL PRIMARY KEY,
			approved_by TEXT NOT NULL,
			delivered BOOLEAN NOT NULL DEFAULT false
		)
	`);
}

async function dropSchemas(client: pg.Client, schema: string) {
	await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
	await client.query(`DROP SCHEMA IF EXISTS "${schema}_ext" CASCADE`);
}

async function sendSignalOnce(client: pg.Client, schema: string, by: string) {
	await client.query(`INSERT INTO "${schema}_ext".signal_outbox (approved_by) VALUES ($1)`, [by]);
	await client.query(`SELECT pg_notify($1, $2)`, [`spike_sig_${schema}`, by]);
}

function readEffects(dir: string) {
	const p = join(dir, "effects.ndjson");
	if (!existsSync(p)) return [];
	return readFileSync(p, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as { kind: string; key: string });
}

function hasSqliteFiles(dir: string): boolean {
	return readdirSync(dir).some((f) => f.endsWith(".sqlite") || f.endsWith(".sqlite-wal") || f.endsWith(".db"));
}

async function waitForParked(dir: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (readEffects(dir).some((e) => e.kind === "parked")) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error("timed out waiting for task to park");
}

function spawnWorker(dir: string, schema: string, signalMode: string) {
	return spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "worker.ts", dir, schema], {
		stdio: "inherit",
		env: { ...process.env, SIGNAL_MODE: signalMode },
	});
}

function waitExit(child: ReturnType<typeof spawn>, timeoutMs = 30_000): Promise<number | null> {
	return new Promise((resolve, reject) => {
		const guard = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error("worker timed out"));
		}, timeoutMs);
		child.on("exit", (code) => {
			clearTimeout(guard);
			resolve(code);
		});
	});
}

const admin = new pg.Client(pgConfig());
await admin.connect();

const results: Record<string, unknown>[] = [];
const suffix = `${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;

// Case 1: Signal delivered ONCE before task reaches sleep/approve phase.
{
	const schema = `sig_before_${suffix}`;
	const dir = mkdtempSync(join(tmpdir(), "durable-sig-before-"));
	await setupSchemas(admin, schema);
	try {
		const child = spawnWorker(dir, schema, "before_sleep");
		const code = await waitExit(child);
		const fx = readEffects(dir);
		const signalCalls = fx.filter((e) => e.kind === "signal_call");
		const outcome = JSON.parse(readFileSync(join(dir, "outcome.json"), "utf8").trim());
		const ok =
			code === 0 &&
			!hasSqliteFiles(dir) &&
			signalCalls.length === 1 &&
			outcome.status === "completed" &&
			outcome.result.total === 360 &&
			outcome.result.approvedBy === "before-sleep";
		results.push({ case: "before_sleep", ok, signalCalls, outcome: outcome.result });
	} finally {
		await dropSchemas(admin, schema);
		rmSync(dir, { recursive: true, force: true });
	}
}

// Case 2: Signal delivered ONCE while task is actively sleeping (via Postgres NOTIFY/LISTEN).
{
	const schema = `sig_during_${suffix}`;
	const dir = mkdtempSync(join(tmpdir(), "durable-sig-during-"));
	await setupSchemas(admin, schema);
	try {
		const child = spawnWorker(dir, schema, "during_sleep");
		await waitForParked(dir);
		await new Promise((r) => setTimeout(r, 150));
		await sendSignalOnce(admin, schema, "during-sleep");
		const code = await waitExit(child);
		const fx = readEffects(dir);
		const signalCalls = fx.filter((e) => e.kind === "signal_call");
		const outcome = JSON.parse(readFileSync(join(dir, "outcome.json"), "utf8").trim());
		const ok =
			code === 0 &&
			!hasSqliteFiles(dir) &&
			signalCalls.length === 1 &&
			outcome.status === "completed" &&
			outcome.result.total === 360 &&
			outcome.result.approvedBy === "during-sleep";
		results.push({ case: "during_sleep", ok, signalCalls, outcome: outcome.result });
	} finally {
		await dropSchemas(admin, schema);
		rmSync(dir, { recursive: true, force: true });
	}
}

// Case 3: Signal delivered ONCE while worker is dead (missed NOTIFY, recovered via startup reconciliation).
{
	const schema = `sig_dead_${suffix}`;
	const dir = mkdtempSync(join(tmpdir(), "durable-sig-dead-"));
	await setupSchemas(admin, schema);
	try {
		const child1 = spawnWorker(dir, schema, "outbox");
		await waitForParked(dir);
		child1.kill("SIGKILL");
		await waitExit(child1);
		// Worker is now completely dead; send signal ONCE (NOTIFY goes nowhere, outbox persists).
		await sendSignalOnce(admin, schema, "while-dead");
		await new Promise((r) => setTimeout(r, 100));
		// Restart worker: startup reconciliation must deliver the missed signal once.
		const child2 = spawnWorker(dir, schema, "outbox");
		const code = await waitExit(child2);
		const fx = readEffects(dir);
		const signalCalls = fx.filter((e) => e.kind === "signal_call");
		const outcome = JSON.parse(readFileSync(join(dir, "outcome.json"), "utf8").trim());
		const ok =
			code === 0 &&
			!hasSqliteFiles(dir) &&
			signalCalls.length === 1 &&
			outcome.status === "completed" &&
			outcome.result.total === 360 &&
			outcome.result.approvedBy === "while-dead";
		results.push({ case: "while_dead", ok, signalCalls, outcome: outcome.result });
	} finally {
		await dropSchemas(admin, schema);
		rmSync(dir, { recursive: true, force: true });
	}
}

await admin.end();
for (const r of results) console.log(JSON.stringify(r));
const allOk = results.every((r) => r.ok === true);
console.log(JSON.stringify({ allOk, cases: results.length }));
process.exit(allOk ? 0 : 1);
