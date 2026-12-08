import { readFileSync, writeFileSync } from "node:fs";
import { runTracerWorkflow, type TracerWorkflowConfig } from "./workflow.ts";

const configPath = process.argv[2];
const outPath = process.argv[3];
if (!configPath) {
	console.error("usage: node worker-cli.ts <config.json> [outcome.json]");
	process.exit(2);
}

const cfg = JSON.parse(readFileSync(configPath, "utf8")) as TracerWorkflowConfig;
const outcome = await runTracerWorkflow(cfg);
if (outPath) {
	writeFileSync(outPath, `${JSON.stringify(outcome, null, 2)}\n`);
} else {
	console.log(JSON.stringify(outcome));
}
process.exit(outcome.ok ? 0 : 1);
