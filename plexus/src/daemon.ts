import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import pg from "pg";
import { ControlPlane, type ChiefAction, type ChiefExecutor } from "./control-plane.ts";
import {
	createFactoryGoalDispatcher,
	ensureFactorySeatsRegistered,
	loadFactoryRoutingConfig,
	type FactoryRoutingConfig,
} from "./dispatcher.ts";
import { HeartdClient } from "./heartd-client.ts";
import { LedgerClient } from "./ledger.ts";
import { PasskeyApprovalStore, startManagerServer } from "./manager.ts";
import { createSystem1HttpClassifier } from "./planner.ts";
import { PulseClient } from "./pulse.ts";
import { startPeriodicWormCheckpointer } from "./pulse-worm.ts";

type ChiefVendor = "claude-code" | "codex" | "agy";

interface ChiefCandidate {
	bin: string;
	vendor: ChiefVendor;
	model: string;
}

function inferChiefVendor(bin: string, explicit?: string): ChiefVendor {
	if (explicit === "claude-code" || explicit === "codex" || explicit === "agy") return explicit;
	const name = basename(bin).toLowerCase();
	if (name.includes("codex")) return "codex";
	if (name.includes("agy")) return "agy";
	return "claude-code";
}

function defaultBinForVendor(vendor: ChiefVendor): string {
	if (vendor === "claude-code") return "claude";
	if (vendor === "codex") return "codex";
	return "agy";
}

function buildChiefCliArgs(candidate: ChiefCandidate, prompt: string): string[] {
	switch (candidate.vendor) {
		case "claude-code":
			return ["-p", "--model", candidate.model, "--output-format", "json", prompt];
		case "codex":
			return ["exec", "--json", "--model", candidate.model, prompt];
		case "agy":
			return ["-p", "--model", candidate.model, "--output-format", "json", prompt];
	}
}

function parseChiefTextPayload(text: string): { reply: string; actions: ChiefAction[] } {
	const cleaned = text
		.trim()
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/, "")
		.trim();
	try {
		const parsed = JSON.parse(cleaned) as { reply?: string; actions?: ChiefAction[] };
		if (typeof parsed.reply === "string") {
			return {
				reply: parsed.reply,
				actions: Array.isArray(parsed.actions) ? parsed.actions : [],
			};
		}
	} catch {
		// Plain-text response fallback.
	}
	return { reply: cleaned || text.trim(), actions: [] };
}

function parseChiefStdout(vendor: ChiefVendor, stdout: string): { reply: string; actions: ChiefAction[] } {
	const trimmed = stdout.trim();
	if (!trimmed) return { reply: "", actions: [] };

	if (vendor === "codex") {
		const lines = trimmed.split(/\r?\n/).reverse();
		for (const line of lines) {
			try {
				const ev = JSON.parse(line) as {
					type?: string;
					item?: { type?: string; text?: string };
					message?: { content?: string };
					reply?: string;
					actions?: ChiefAction[];
				};
				if (typeof ev.reply === "string") {
					return { reply: ev.reply, actions: Array.isArray(ev.actions) ? ev.actions : [] };
				}
				const text = ev.item?.text ?? ev.message?.content;
				if (typeof text === "string" && text.trim()) {
					return parseChiefTextPayload(text);
				}
			} catch {
				// Ignore non-JSON lines.
			}
		}
		return parseChiefTextPayload(trimmed);
	}

	try {
		const parsed = JSON.parse(trimmed) as {
			reply?: string;
			actions?: ChiefAction[];
			result?: string;
		};
		if (typeof parsed.reply === "string") {
			return {
				reply: parsed.reply,
				actions: Array.isArray(parsed.actions) ? parsed.actions : [],
			};
		}
		if (typeof parsed.result === "string") {
			return parseChiefTextPayload(parsed.result);
		}
	} catch {
		// Fall through to plain-text parser.
	}
	return parseChiefTextPayload(trimmed);
}

function resolveChiefCandidates(routing: FactoryRoutingConfig): ChiefCandidate[] {
	const primaryBin = process.env.VASCULAR_CHIEF_BIN?.trim();
	if (!primaryBin) return [];

	const primaryVendor = inferChiefVendor(primaryBin, process.env.VASCULAR_CHIEF_VENDOR?.trim());
	const chiefChain = routing.roles.chief?.fallbackChain ?? ["claude-high", "codex-high"];
	const firstSeat = chiefChain.map((id) => routing.seats[id]).find(Boolean);
	const primaryModel =
		process.env.VASCULAR_CHIEF_MODEL?.trim() ||
		(firstSeat?.vendor === primaryVendor ? firstSeat.model : undefined) ||
		(primaryVendor === "claude-code"
			? "claude-opus-5-5"
			: primaryVendor === "codex"
				? "gpt-6.2-astra"
				: "gemini-4-neon-high");

	const candidates: ChiefCandidate[] = [
		{ bin: primaryBin, vendor: primaryVendor, model: primaryModel },
	];

	const fallbackBin = process.env.VASCULAR_CHIEF_FALLBACK_BIN?.trim();
	const fallbackModel = process.env.VASCULAR_CHIEF_FALLBACK_MODEL?.trim();
	if (fallbackBin) {
		const fbVendor = inferChiefVendor(fallbackBin, process.env.VASCULAR_CHIEF_FALLBACK_VENDOR?.trim());
		candidates.push({
			bin: fallbackBin,
			vendor: fbVendor,
			model: fallbackModel || (fbVendor === "codex" ? "gpt-6.2-astra" : "claude-opus-5-5"),
		});
	}

	for (const seatId of chiefChain) {
		const seat = routing.seats[seatId];
		if (!seat || (seat.vendor !== "claude-code" && seat.vendor !== "codex" && seat.vendor !== "agy")) {
			continue;
		}
		const model = seat.model ?? seatId;
		if (candidates.some((c) => c.vendor === seat.vendor && c.model === model)) continue;
		candidates.push({
			bin: defaultBinForVendor(seat.vendor),
			vendor: seat.vendor,
			model,
		});
	}

	return candidates;
}

function runChiefCandidate(
	candidate: ChiefCandidate,
	prompt: string,
): Promise<{ reply: string; actions: ChiefAction[] }> {
	return new Promise((resolve, reject) => {
		execFile(
			candidate.bin,
			buildChiefCliArgs(candidate, prompt),
			{ timeout: 60_000, maxBuffer: 2 * 1024 * 1024 },
			(err, stdout) => {
				if (err) {
					reject(err);
					return;
				}
				resolve(parseChiefStdout(candidate.vendor, stdout));
			},
		);
	});
}

/**
 * Chief-of-Staff executor backed by the configured inner-loop CLI fallback chain
 * (`claude-high` / `claude-opus-5-5` -> `codex-high` / `gpt-6.2-astra` by default).
 * Falls back cleanly across candidates and degrades gracefully if all CLIs are unavailable.
 */
function createCliChiefExecutor(candidates: ChiefCandidate[]): ChiefExecutor {
	return async ({ userMessage, briefing, decisionsMd }) => {
		const prompt = [
			"You are the Vascular Factory Chief of Staff.",
			"Respond concisely in JSON: {\"reply\": \"...\", \"actions\": [{\"tool\": \"create_goal|briefing|steer_run|handoff_rex|none\", \"params\": {}}]}",
			`Current briefing: ${JSON.stringify(briefing.counts)}`,
			`Needs attention: ${JSON.stringify(briefing.needsAttention.slice(0, 5))}`,
			`Decisions:\n${decisionsMd.slice(0, 1500)}`,
			`Operator message: ${userMessage}`,
		].join("\n\n");

		let lastErr = "no chief candidate configured";
		let lastModel = candidates[0]?.model ?? "chief";
		for (const candidate of candidates) {
			lastModel = candidate.model;
			try {
				const out = await runChiefCandidate(candidate, prompt);
				if (out.reply) return out;
			} catch (err) {
				lastErr = err instanceof Error ? err.message : String(err);
			}
		}

		return {
			reply: `Chief (${lastModel}) unavailable (${lastErr}); status: ${briefing.counts.active} active, ${briefing.counts.awaitingApproval} awaiting approval.`,
			actions: [],
		};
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

	const chiefCandidates = resolveChiefCandidates(routing);
	const chiefExecutor =
		chiefCandidates.length > 0 ? createCliChiefExecutor(chiefCandidates) : undefined;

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
