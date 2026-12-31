import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { classifyChange, countChange, createDecisionModel, hardReasons, type ModelAnswer } from "../src/blast-radius.ts";
import { parseFactoryRoutingConfig } from "../src/dispatcher.ts";

const repo = mkdtempSync(join(tmpdir(), "blast-"));
after(() => rmSync(repo, { recursive: true, force: true }));
const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args], { encoding: "utf8" }).trim();
const write = (path: string, text: string) => {
	mkdirSync(dirname(join(repo, path)), { recursive: true });
	writeFileSync(join(repo, path), text);
};
git("init", "-q", "-b", "main");
write("src/net/retry.ts", "export const retry = 1;\n");
write("src/a.ts", 'import { retry } from "./net/retry.ts";\n');
write("src/b.ts", 'import { retry } from "./net/retry.ts";\n');
write("test/retry.test.ts", 'test("one", () => {});\ntest("two", () => {});\n');
write("db/migrations/001.sql", "create table t (id int);\n");
git("add", ".");
git("commit", "-qm", "base");
const base = git("rev-parse", "HEAD");

function change(files: Record<string, string | null>) {
	git("checkout", "-q", "--detach", base);
	for (const [path, text] of Object.entries(files)) {
		if (text === null) git("rm", "-q", path);
		else write(path, text);
	}
	git("add", "-A");
	git("commit", "-qm", "change");
	return countChange(repo, base, git("rev-parse", "HEAD"));
}
const answer = (over: Partial<ModelAnswer>) => async (): Promise<ModelAnswer> => ({ why: "w", reach: "one part", importance: "normal", directionId: null, ...over });
const eager = answer({ importance: "minor" });

test("counts what the commit really changed", () => {
	const f = change({ "src/net/retry.ts": "export const retry = 2;\n", "test/retry.test.ts": 'test.skip("one", () => {});\n' });
	assert.equal(f.usedBy, 2);
	assert.deepEqual(f.areas, ["src/net"]);
	assert.deepEqual([f.testsAdded, f.testsRemoved, f.testsSkipped], [1, 2, 1]);
	assert.match(hardReasons(f).join(" "), /Turns off 1 test,.*Removes 1 more test than/);
	assert.throws(() => countChange(repo, base, "0".repeat(40)), "an unreadable change must not look empty");
});

test("fundamental changes always ask, whatever the model says", async () => {
	const cases: [Record<string, string | null>, RegExp][] = [
		[{ "db/migrations/002.sql": "drop table t;\n" }, /database migration/],
		[{ "db/migrations/001.sql": null, "old/001.txt": "create table t (id int);\n" }, /database migration/],
		[{ "src/store.ts": "await q(`ALTER TABLE users ADD x int`);\n" }, /database structure in src\/store\.ts/],
		[{ "src/AuthGuard.ts": "x\n" }, /sign-in/],
		[{ ".github/workflows/ci.yml": "x\n" }, /checks or rules/],
		[{ "contracts/user.json": "{}\n" }, /shared contract/],
		[{ "src/core.ts": "x\n" }, /marked for review: src\/core\.ts/],
	];
	for (const [files, why] of cases) {
		const got = await classifyChange({ facts: change(files), task: "tiny, safe", alwaysReview: ["src/core.ts", "vital"], model: eager });
		assert.equal(got.action, "ask", Object.keys(files).join());
		assert.match(got.reasons.join(" "), why);
	}
	for (const path of ["src/author.ts", "src/vitality.ts", "docs/security.md", "web/tokens.css"]) {
		const got = await classifyChange({ facts: change({ [path]: "x\n" }), task: "t", alwaysReview: ["vital"], model: eager });
		assert.equal(got.action, "merge", path);
	}
});

test("the model's rating, the user's directions and a silent model each decide as documented", async () => {
	const facts = change({ "src/net/retry.ts": "export const retry = 3;\n" });
	const run = (model?: Parameters<typeof classifyChange>[0]["model"], directions = [] as { id: number; title: string; body: string }[], f = facts) =>
		classifyChange({ facts: f, task: "t", model, directions }).then((r) => `${r.action}/${r.decidedBy}`);
	const dir = [{ id: 7, title: "Home", body: "ask first" }];
	assert.equal(await run(answer({})), "merge/model");
	assert.equal(await run(answer({ importance: "vital" })), "ask/model");
	assert.equal(await run(answer({ reach: "whole system" })), "ask/model");
	assert.equal(await run(answer({ reach: "whole system", importance: "minor" })), "merge/model");
	assert.equal(await run(answer({ directionId: 7 }), dir), "ask/direction");
	assert.equal(await run(answer({}), dir), "merge/model");
	assert.equal(await run(async () => null), "merge/facts");
	assert.equal(await run(async () => { throw new Error("down"); }), "merge/facts");
	assert.equal(await run(undefined, [], { ...facts, usedBy: 50 }), "ask/facts");
	assert.equal(await run(undefined, dir), "ask/facts");
});

test("an answer outside the offered options is no answer", async () => {
	let reply = "";
	const srv = createServer((_req, res) => res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }))).listen(0, "127.0.0.1");
	await new Promise((r) => srv.once("listening", r));
	const model = createDecisionModel({ endpoint: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`, model: "m" });
	const ask = (a: unknown, directions = [] as { id: number; title: string; body: string }[]) => {
		reply = typeof a === "string" ? a : JSON.stringify(a);
		return model({ task: "t", facts: change({ "src/a.ts": `${Math.random()}\n` }), directions });
	};
	const good = { why: "w", reach: "one part", harm: "none", importance: "minor" };
	try {
		assert.deepEqual(await ask(good), { why: "w", reach: "one part", importance: "minor", directionId: null });
		assert.equal((await ask({ ...good, harm: "data" }))?.importance, "vital");
		assert.equal(await ask("merge it"), null);
		assert.equal(await ask({ ...good, reach: "tiny" }), null);
		assert.equal(await ask({ ...good, harm: "fine" }), null);
		assert.equal(await ask({ ...good, ask_first: "d9" }, [{ id: 7, title: "t", body: "b" }]), null);
	} finally {
		srv.close();
	}
});

test("always_review is read whole or refused", () => {
	const read = (line: string) => parseFactoryRoutingConfig(`[projects.shop]\nalways_review = ${line}\n`).alwaysReview;
	assert.deepEqual(read('["src/billing/", "src/core.ts"]'), { shop: ["src/billing/", "src/core.ts"] });
	assert.throws(() => read('["src/billing/",'), /one line/);
	assert.throws(() => read("['src/billing/']"), /one line/);
});
