import { readFileSync, writeFileSync } from "node:fs";
import { compile } from "json-schema-to-typescript";

const NAMES = [
	"envelope",
	"runner-event",
	"run-manifest",
	"sandbox-profile",
	"heartd-rpc",
	"factory-config",
	"project-config",
];
const root = new URL("../../", import.meta.url);
const check = process.argv.includes("--check");
const stale: string[] = [];

for (const name of NAMES) {
	const schema = JSON.parse(readFileSync(new URL(`schemas/${name}.schema.json`, root), "utf8"));
	const ts = await compile(schema, schema.title, {
		bannerComment: `// Generated from contracts/schemas/${name}.schema.json by scripts/gen.ts. Do not edit.`,
		additionalProperties: false,
		strictIndexSignatures: true,
		style: { useTabs: true },
	});
	const out = new URL(`ts/src/${name}.ts`, root);
	let current = "";
	try { current = readFileSync(out, "utf8"); } catch {}
	if (current === ts) continue;
	if (check) stale.push(name);
	else writeFileSync(out, ts);
}

const index =
	[...NAMES.map((n) => `export * from "./${n}.ts";`), `export * from "./validate.ts";`].join("\n") + "\n";
const indexPath = new URL("ts/src/index.ts", root);
let currentIndex = "";
try { currentIndex = readFileSync(indexPath, "utf8"); } catch {}
if (currentIndex !== index) {
	if (check) stale.push("index");
	else writeFileSync(indexPath, index);
}

if (stale.length) {
	console.error(`stale generated types: ${stale.join(", ")}. Run: npm run gen -w @vascular/contracts`);
	process.exit(1);
}
