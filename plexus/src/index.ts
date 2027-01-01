import {
	parseEnvelope,
	parseHeartdRpc,
	parseRunManifest,
	parseRunnerEvent,
	parseSandboxProfile,
	type HeartdRpc,
} from "@vascular/contracts";

export const PLEXUS_RPC_VERSION = 1 as const;

export function decodeHeartdReply(line: string): HeartdRpc {
	return parseHeartdRpc(line);
}

export {
	parseEnvelope,
	parseHeartdRpc,
	parseRunManifest,
	parseRunnerEvent,
	parseSandboxProfile,
};

export * from "./pulse.ts";
export * from "./pulse-socket.ts";
export * from "./capillaries.ts";
export * from "./heartd-client.ts";
export * from "./lymph.ts";
export * from "./seats.ts";
export * from "./workflow.ts";
export * from "./valve.ts";
export * from "./forge.ts";
export * from "./worktree.ts";
export * from "./land.ts";
export * from "./promoter.ts";
export * from "./reconciler.ts";
export * from "./merge-queue.ts";
export * from "./tia-cache.ts";
export * from "./trunk-guard.ts";
export * from "./vcs-backend.ts";
export * from "./autoscaler.ts";
export * from "./blast-radius.ts";
export * from "./ledger.ts";
export * from "./planner.ts";
export * from "./reviewer.ts";
export * from "./rex.ts";
export * from "./control-plane.ts";
export * from "./dispatcher.ts";
export * from "./manager.ts";
export * from "./attack-suite.ts";
export * from "./metrics.ts";
export * from "./evals.ts";
export * from "./api-extended.ts";
export * from "./tracer.ts";
export * from "./pulse-worm.ts";
export * from "./arteries.ts";
export * from "./otel.ts";
export * from "./iceberg.ts";
export * from "./project-view.ts";
export * from "./pulse-search.ts";
