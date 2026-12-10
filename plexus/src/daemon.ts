import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { ControlPlane, type ChiefExecutor } from "./control-plane.ts";
import {
	createFactoryGoalDispatcher,
	ensureFactorySeatsRegistered,
	loadFactoryRoutingConfig,
} from "./dispatcher.ts";
import { HeartdClient } from "./heartd-client.ts";
import { LedgerClient } from "./ledger.ts";
import { PasskeyApprovalStore, startManagerServer } from "./manager.ts";
import { createSystem1HttpClassifier } from "./planner.ts";
import { PulseClient } from "./pulse.ts";
import { startPeriodicWormCheckpointer } from "./pulse-worm.ts";

/**
 * Chief-of-Staff executor backed by the official unmodified `agy` CLI
 * (`gemini-4-neon-high` by default). Falls back cleanly if `agy` is unavailable.
 */
function createAgyChiefExecutor(opts: { agyBin: string; model: string }): ChiefExecutor {
	return async ({ userMessage, briefing, decisionsMd }) => {
		const prompt = [
			"You are the Vascular Factory Chief of Staff.",
			"Respond concisely in JSON: {\"reply\": \"...\", \"actions\": [{\"tool\": \"create_goal|briefing|steer_run|handoff_rex|none\", \"params\": {}}]}",
			`Current briefing: ${JSON.stringify(briefing.counts)}`,
			`Needs attention: ${JSON.stringify(briefing.needsAttention.slice(0, 5))}`,
			`Decisions:\n${decisionsMd.slice(0, 1500)}`,
			`Operator message: ${userMessage}`,
		].join("\n\n");

		return new Promise((resolve) => {
			execFile(
				opts.agyBin,
				["-p", "--model", opts.model, "--output-format", "json", prompt],
				{ timeout: 60_000, maxBuffer: 2 * 1024 * 1024 },
				(err, stdout) => {
					if (err) {
						resolve({
							reply: `Chief (${opts.model}) unavailable (${err.message}); status: ${briefing.counts.active} active, ${briefing.counts.awaitingApproval} awaiting approval.`,
							actions: [],
						});
						return;
					}
					try {
						const parsed = JSON.parse(stdout.trim()) as { reply?: string; actions?: never[] };
						resolve({
							reply: parsed.reply ?? stdout.trim(),
							actions: Array.isArray(parsed.actions) ? parsed.actions : [],
						});
					} catch {
						resolve({ reply: stdout.trim(), actions: [] });
					}
				},
			);
		});
	};
}

async function main() {
	const home = process.env.VASCULAR_HOME ?? "/tmp/vascular-home";
	const pulseSchema = process.env.VASCULAR_PULSE_SCHEMA ?? "pulse";
	const ledgerSchema = process.env.VASCULAR_LEDGER_SCHEMA ?? "ledger";
	const host = process.env.PLEXUS_HOST ?? "127.0.0.1";
	const port = Number(process.env.PLEXUS_PORT ?? "8787");
	const heartdSocket = process.env.HEARTD_SOCKET ?? join(home, "heartd.sock");
	const pulseSocketCandidate = process.env.PULSE_SOCKET ?? join(home, "pulse.sock");
	const pulseSocketPath = existsSync(pulseSocketCandidate) ? pulseSocketCandidate : undefined;

	const pgConfig: pg.PoolConfig = process.env.DATABASE_URL
		? { connectionString: process.env.DATABASE_URL, max: 12 }
		: {
				host: process.env.PGHOST ?? "/var/run/postgresql",
				database: process.env.PGDATABASE ?? "vascular_test",
				max: 12,
			};

	const pool = new pg.Pool(pgConfig);
	pool.on("error", (err) => {
		console.error(JSON.stringify({ service: "plexus", event: "pg_pool_error", error: err.message }));
	});
	const pulse = new PulseClient({ pool, schema: pulseSchema, home, pulseSocketPath });
	const ledger = new LedgerClient(pool, ledgerSchema);
	const heartd = new HeartdClient(heartdSocket);
	const approvals = new PasskeyApprovalStore();
	const workdir = process.env.VASCULAR_WORKDIR ?? process.cwd();
	const routing = loadFactoryRoutingConfig(workdir);

	const classifier = process.env.VASCULAR_SYSTEM1_URL
		? createSystem1HttpClassifier({
				endpoint: process.env.VASCULAR_SYSTEM1_URL,
				kind: process.env.VASCULAR_SYSTEM1_KIND === "laya" ? "laya" : "gliner",
			})
		: undefined;

	const chiefExecutor = process.env.VASCULAR_CHIEF_BIN
		? createAgyChiefExecutor({
				agyBin: process.env.VASCULAR_CHIEF_BIN,
				model: process.env.VASCULAR_CHIEF_MODEL ?? "gemini-4-neon-high",
			})
		: undefined;

	const dispatchEnabled =
		process.env.VASCULAR_ENABLE_DISPATCH === "1" ||
		(process.env.VASCULAR_ENABLE_DISPATCH !== "0" && existsSync(heartdSocket));
	const builderCmdEnv = process.env.VASCULAR_BUILDER_CMD?.trim();
	const builderCommand = builderCmdEnv
		? (["sh", "-lc", builderCmdEnv] as [string, ...string[]])
		: undefined;

	const goalDispatcher = dispatchEnabled
		? createFactoryGoalDispatcher({
				pool,
				pgConfig,
				pulse,
				routing,
				workdir,
				home,
				heartdSocket,
				pulseSchema,
				plexusSchema: process.env.VASCULAR_PLEXUS_SCHEMA ?? "plexus_goals",
				pushRemote: process.env.VASCULAR_PUSH_REMOTE,
				image: process.env.VASCULAR_DEV_IMAGE ?? routing.defaultImage,
				builderCommand,
				networkMode: process.env.VASCULAR_NETWORK_MODE === "proxy" ? "proxy" : "none",
			})
		: undefined;

	const controlPlane = new ControlPlane({
		pool,
		pulse,
		ledger,
		heartd,
		schema: pulseSchema,
		workdir,
		classifier,
		goalDispatcher,
		rexBin: process.env.VASCULAR_REX_BIN,
		vascularBin: process.env.VASCULAR_CLI_BIN,
		localLlmUrl: process.env.VASCULAR_LOCAL_LLM_URL ?? "http://127.0.0.1:8001/v1",
		localLlmModel: process.env.VASCULAR_LOCAL_LLM_MODEL ?? "qwen4-35b-a3b",
		chiefExecutor,
	});
	await controlPlane.ensureSchema();
	await ensureFactorySeatsRegistered(pulse, routing);

	const wormCheckpointer = startPeriodicWormCheckpointer({
		pulse,
		wormDir: process.env.VASCULAR_WORM_DIR ?? join(home, "worm"),
	});

	const srv = await startManagerServer({
		pool,
		pulse,
		approvals,
		controlPlane,
		wormCheckpointer,
		defaultWorkdir: workdir,
		host,
		port,
	});
	console.log(JSON.stringify({ ok: true, service: "plexus", url: srv.url }));

	const shutdown = async () => {
		wormCheckpointer.stop();
		await srv.close();
		await pulse.close();
		process.exit(0);
	};
	process.on("SIGTERM", () => void shutdown());
	process.on("SIGINT", () => void shutdown());
}

void main();
