import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TRIALS = Number(process.argv[2] ?? 20);
const KILLS_PER_TRIAL = 3;
const rand = (lo: number, hi: number) => lo + Math.floor(Math.random() * (hi - lo));

function runWorker(dir: string, killAfterMs: number | null): Promise<{ code: number | null; killed: boolean }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "worker.ts", dir], { stdio: "inherit" });
		let killed = false;
		const timer = killAfterMs === null ? null : setTimeout(() => { killed = true; child.kill("SIGKILL"); }, killAfterMs);
		const guard = setTimeout(() => child.kill("SIGKILL"), 60_000);
		child.on("exit", (code) => { if (timer) clearTimeout(timer); clearTimeout(guard); resolve({ code, killed }); });
	});
}

const lines = (dir: string) =>
	existsSync(join(dir, "effects.ndjson"))
		? readFileSync(join(dir, "effects.ndjson"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
		: [];

let passed = 0;
const summary: unknown[] = [];
for (let t = 1; t <= TRIALS; t++) {
	const dir = mkdtempSync(join(tmpdir(), "durable-kill-"));
	const approveAt = rand(200, 2500);
	const started = Date.now();
	const approver = setTimeout(() => writeFileSync(join(dir, "approve"), ""), approveAt);
	let kills = 0;
	let finished = false;
	for (let i = 0; i < KILLS_PER_TRIAL + 1 && !finished; i++) {
		const killAt = i < KILLS_PER_TRIAL ? rand(30, 1200) : null;
		const r = await runWorker(dir, killAt);
		if (r.killed) kills++;
		finished = r.code === 0 && !r.killed;
	}
	clearTimeout(approver);
	if (!existsSync(join(dir, "approve"))) writeFileSync(join(dir, "approve"), "");
	if (!finished) finished = (await runWorker(dir, null)).code === 0;

	const fx = lines(dir);
	const once = fx.filter((e) => e.kind === "once").length;
	const journalSteps = new Set(fx.filter((e) => e.kind === "journal").map((e) => e.key)).size;
	const journalRepeats = fx.filter((e) => e.kind === "journal").length - journalSteps;
	const outcomes = existsSync(join(dir, "outcome.json")) ? readFileSync(join(dir, "outcome.json"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
	const outcome = outcomes.at(-1);
	const ok =
		finished &&
		once === 1 &&
		journalSteps === 8 &&
		outcome?.status === "completed" &&
		outcome.result.total === 360 &&
		outcome.result.approvedBy === "operator";
	if (ok) passed++;
	const row = { trial: t, ok, kills, once, journalSteps, journalRepeats, outcome: outcome?.status, total: outcome?.result?.total, ms: Date.now() - started };
	summary.push(row);
	console.log(JSON.stringify(row));
}
console.log(JSON.stringify({ passed, trials: TRIALS }));
writeFileSync("out-summary.json", JSON.stringify(summary, null, 2));
process.exit(passed === TRIALS ? 0 : 1);
