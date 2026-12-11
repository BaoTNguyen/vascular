#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * Standalone Single Metered Model Gateway (MiniMax Code Technical Report Section 2 & Appendix D.2)
 *
 * Routes every harness (Vascular, claude, codex, pi, opencode, minimax-code) through ONE
 * OpenAI/Anthropic-compatible proxy with pinned controls and append-only JSONL metering:
 *   - Unmodified third-party harnesses auto-tag via BASE_URL:
 *       OPENAI_BASE_URL=http://127.0.0.1:8799/arm/codex/task/swe-001/attempt/1/role/solo/v1
 *       ANTHROPIC_BASE_URL=http://127.0.0.1:8799/arm/claude/task/swe-001/attempt/1/role/solo
 *   - Judge and simulated-user calls tagged with `/kind/judge` or `x-vascular-call-kind: judge`
 *     are logged for auditability and strictly excluded from candidate totals.
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings scripts/metered-gateway.ts \
 *     --upstream=http://127.0.0.1:8001 --port=8799 --pinned-model=qwen4-35b-a3b \
 *     --max-output-tokens=4096 --ledger=/tmp/vascular-gateway-ledger.jsonl
 */
import { startMeteredGateway } from "../lib/metered-gateway.ts";

const args = new Map<string, string>();
for (const a of process.argv.slice(2)) {
	if (!a.startsWith("--")) continue;
	const eq = a.indexOf("=");
	if (eq === -1) args.set(a.slice(2), "1");
	else args.set(a.slice(2, eq), a.slice(eq + 1));
}

const upstreamBaseUrl = args.get("upstream") ?? process.env.VASCULAR_UPSTREAM_LLM_URL ?? "http://127.0.0.1:8001";
const host = args.get("host") ?? "127.0.0.1";
const port = Number(args.get("port") ?? "8799");
const pinnedModel = args.get("pinned-model") ?? process.env.VASCULAR_PINNED_MODEL;
const maxOutputTokens = args.has("max-output-tokens") ? Number(args.get("max-output-tokens")) : undefined;
const upstreamTimeoutMs = Number(args.get("timeout-ms") ?? "120000");
const ledgerPath = args.get("ledger") ?? "/tmp/vascular-metered-gateway.jsonl";

const gw = await startMeteredGateway({
	upstreamBaseUrl,
	upstreamApiKey: process.env.VASCULAR_UPSTREAM_API_KEY,
	host,
	port,
	ledgerPath,
	controls: {
		...(pinnedModel ? { pinnedModel } : {}),
		...(maxOutputTokens ? { maxOutputTokens } : {}),
		upstreamTimeoutMs,
	},
});

console.log(`[metered-gateway] listening on ${gw.baseUrl}`);
console.log(`[metered-gateway] upstream=${upstreamBaseUrl} ledger=${ledgerPath}`);
console.log(`[metered-gateway] pinned_model=${pinnedModel ?? "(passthrough)"} max_output_tokens=${maxOutputTokens ?? "(passthrough)"}`);
console.log(`[metered-gateway] inspect ledger: ${gw.baseUrl}/_gateway/ledger`);
console.log(`[metered-gateway] example arm URL: ${gw.armBaseUrl({ harness: "vascular", taskId: "task-01", attempt: 1, role: "worker" })}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
	process.on(sig, async () => {
		console.log(`\n[metered-gateway] shutting down (${gw.getRecords().length} metered requests recorded)`);
		await gw.close();
		process.exit(0);
	});
}
