import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	parseEnvelope,
	parseHeartdRpc,
	parseRunManifest,
	parseRunnerEvent,
	parseSandboxProfile,
	type Envelope,
	type HeartdRpc,
	type RunManifest,
	type RunnerEvent,
	type SandboxProfile,
} from "../src/index.ts";

const root = new URL("../../", import.meta.url);

function lines(name: string, set: string): [string, string][] {
	const dir = new URL(`fixtures/${name}/${set}/`, root);
	const out: [string, string][] = [];
	for (const file of readdirSync(dir).sort()) {
		readFileSync(new URL(file, dir), "utf8").split("\n").forEach((line, i) => {
			if (line.trim()) out.push([`${name}/${set}/${file}:${i + 1}`, line]);
		});
	}
	assert.ok(out.length > 0, `${name}/${set} has fixtures`);
	return out;
}

const parsers: Record<string, (line: string) => Envelope | RunnerEvent | RunManifest | SandboxProfile | HeartdRpc> = {
	envelope: parseEnvelope,
	"runner-event": parseRunnerEvent,
	"run-manifest": parseRunManifest,
	"sandbox-profile": parseSandboxProfile,
	"heartd-rpc": parseHeartdRpc,
};

for (const [name, parse] of Object.entries(parsers)) {
	test(`${name}: valid fixtures pass`, () => {
		const failures: string[] = [];
		for (const [at, line] of lines(name, "valid")) {
			try {
				parse(line);
			} catch (err) {
				failures.push(`${at}: ${String(err)}`);
			}
		}
		assert.deepEqual(failures, []);
	});
	test(`${name}: invalid fixtures fail`, () => {
		const failures: string[] = [];
		for (const [at, line] of lines(name, "invalid")) {
			try {
				parse(line);
				failures.push(at);
			} catch {}
		}
		assert.deepEqual(failures, []);
	});
}

test("generated TS types preserve ACP update fields and envelope payload", () => {
	const ev = parseRunnerEvent(lines("runner-event", "valid")[1]![1]);
	assert.equal(ev.kind, "update");
	assert.equal(ev.update.sessionUpdate, "tool_call");
	assert.equal(ev.update["toolCallId"], "toolu_01PHbUcN8QJhygBuvGohQH88");

	const env = parseEnvelope(lines("envelope", "valid")[6]![1]);
	assert.equal(env.payload?.["tool"], "demo");
});
