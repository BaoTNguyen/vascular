import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ChiefToolRegistry, type ChiefToolDeps, type ToolContext } from "../src/chief/tools.ts";

const user: ToolContext = { threadId: "chat", project: "current", trigger: "user", userMessageId: 1 };

function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "chief-repos-")));
	const home = join(root, "home");
	const env = process.env;
	process.env = { ...env, PLEXUS_HOST: "127.0.0.1", PLEXUS_PORT: "9876" };
	t.after(() => {
		process.env = env;
		rmSync(root, { recursive: true, force: true });
	});
	function repo(folder: string) {
		const path = join(home, folder);
		mkdirSync(join(path, ".git"), { recursive: true });
		return path;
	}
	const registered = repo("work/jarvis-cua");
	const registry = new ChiefToolRegistry({
		schema: "public",
		homeDir: home,
		privateProjects: [],
		pulse: { listProjects: async () => [{ name: "taken", repo_path: registered }] },
	} as unknown as ChiefToolDeps);
	return {
		home, repo, registered,
		find: (query: string) => registry.execute("find_local_repos", { query }, user),
		connect: (args: Record<string, unknown>, ctx = user) => registry.execute("connect_project", args, ctx),
	};
}

test("discovery matches separators and case, respects boundaries and reports registration", async (t) => {
	const { home, repo, registered, find } = fixture(t);
	const other = repo("one/two/three/four/five/Jarvis_CUA");
	for (const folder of [".hidden", "node_modules", "target", "dist", "venv", "__pycache__", "work/jarvis-cua", "a/b/c/d/e/f"]) {
		repo(folder + "/jarvis-cua");
	}
	repo(".jarvis-cua");
	repo("unrelated");
	symlinkSync(repo("../jarvis-cua"), join(home, "linked-jarvis-cua"), "dir");
	assert.equal((await find(" ")).ok, false);
	for (const query of ["Jarvis CUA", "jarvis_cua", "JARVIS-CUA"]) {
		const result = await find(query);
		assert.equal(result.ok, true, result.refusal);
		const data = result.data as { truncated: boolean; matches: unknown[] };
		assert.equal(data.truncated, false);
		assert.deepEqual(new Set(data.matches), new Set([
			{ name: "jarvis-cua", path: registered, registered: true },
			{ name: "Jarvis_CUA", path: other, registered: false },
		]));
	}
});

test("discovery flags a capped result", async (t) => {
	const { repo, find } = fixture(t);
	for (let i = 0; i < 21; i++) repo("sample-" + i);
	const data = (await find("sample")).data as { truncated: boolean; matches: unknown[] };
	assert.equal(data.matches.length, 20);
	assert.equal(data.truncated, true);
});

test("connect refuses missing consent, unsafe paths, invalid names and collisions before posting", async (t) => {
	const { home, repo, connect } = fixture(t);
	const path = repo("example");
	const outside = repo("../example");
	const link = join(home, "linked");
	symlinkSync(outside, link, "dir");
	const post = t.mock.method(globalThis, "fetch", async () => Response.json({}));
	assert.match((await connect({ path }, { ...user, trigger: "operation" })).refusal!, /consent/);
	for (const candidate of [outside, link, repo(".hidden/example"), join(home, "work"), repo(".")]) {
		assert.equal((await connect({ path: candidate })).ok, false);
	}
	assert.match((await connect({ path, name: "bad name" })).refusal!, /bad-name/);
	assert.match((await connect({ path, name: "taken" })).refusal!, /already registered/);
	assert.equal(post.mock.callCount(), 0);
});

test("connect posts the canonical path and options and returns indexing counts or route errors", async (t) => {
	const { repo, connect } = fixture(t);
	const path = repo("example");
	const result = { project: { name: "demo" }, indexed_chunks: 17, arteries_indexed: 12 };
	const requests: unknown[] = [];
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		requests.push([init.method, url, JSON.parse(String(init.body))]);
		return requests.length === 1 ? Response.json(result, { status: 201 }) : Response.json({ error: "Import failed" }, { status: 400 });
	});
	assert.deepEqual(await connect({ path: "~/example", name: "demo", default_branch: "dev" }), { ok: true, data: result });
	assert.deepEqual(await connect({ path }), { ok: false, refusal: "Import failed" });
	assert.deepEqual(requests, [
		["POST", "http://127.0.0.1:9876/api/projects", { repo_path: path, name: "demo", default_branch: "dev" }],
		["POST", "http://127.0.0.1:9876/api/projects", { repo_path: path, name: "example" }],
	]);
});
