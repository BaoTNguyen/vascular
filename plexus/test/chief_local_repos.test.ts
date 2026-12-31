import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ChiefToolRegistry, type ChiefToolDeps, type ToolContext } from "../src/chief/tools.ts";

const user: ToolContext = { threadId: "chat", project: "current", trigger: "user", userMessageId: 1 };

function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "chief-")));
	const home = join(root, "home");
	mkdirSync(home);
	const settings = { HOME: home, PLEXUS_HOST: "127.0.0.1", PLEXUS_PORT: "0" };
	const original = Object.keys(settings).map((key) => [key, process.env[key]] as const);
	Object.assign(process.env, settings);
	t.after(() => {
		for (const [key, value] of original) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});
	function repo(folder: string) {
		const path = join(home, folder);
		mkdirSync(join(path, ".git"), { recursive: true });
		return path;
	}
	const projects = [{ name: "taken", repo_path: repo("jarvis-cua") }];
	const tools = new ChiefToolRegistry({
		schema: "public",
		privateProjects: [],
		pulse: { listProjects: async () => projects },
	} as unknown as ChiefToolDeps);
	return { home, repo, tools };
}

test("find_local_repos matches separators and case, stops at repos and skips excluded paths", async (t) => {
	const { home, repo, tools } = fixture(t);
	const other = repo("src/Jarvis_CUA");
	for (const dir of [".hidden", "node_modules", "target", "dist", "venv", "__pycache__", "jarvis-cua", "a/b/c/d/e/f"]) {
		repo(dir + "/jarvis cua");
	}
	repo("unrelated");
	symlinkSync(repo("../jarvis-cua"), join(home, "jarvis-cua-link"));
	for (const query of ["Jarvis CUA", "jarvis-cua", "JARVIS_CUA"]) {
		assert.deepEqual(await tools.execute("find_local_repos", { query }, user), {
			ok: true,
			data: {
				matches: [
					{ name: "jarvis-cua", path: join(home, "jarvis-cua"), registered: true },
					{ name: "Jarvis_CUA", path: other, registered: false },
				],
				truncated: false,
			},
		});
	}
	assert.equal((await tools.execute("find_local_repos", { query: " " }, user)).ok, false);
});

test("find_local_repos caps results", async (t) => {
	const { repo, tools } = fixture(t);
	for (let i = 0; i < 21; i++) repo("match-" + i);
	const result = await tools.execute("find_local_repos", { query: "match" }, user);
	const data = result.data as { matches: unknown[]; truncated: boolean };
	assert.equal(data.matches.length, 20);
	assert.equal(data.truncated, true);
});

test("connect_project refuses unsafe paths, missing consent, invalid or conflicting names", async (t) => {
	const { home, repo, tools } = fixture(t);
	const path = repo("local");
	const outside = repo("../outside");
	const link = join(home, "link");
	symlinkSync(outside, link);
	const hidden = repo(".hidden/project");
	const alias = join(home, ".hidden", "alias");
	symlinkSync(path, alias);
	const plain = join(home, "plain");
	mkdirSync(plain);
	for (const path of [outside, link, hidden, alias, home, plain]) {
		const result = await tools.execute("connect_project", { path }, user);
		assert.match(result.refusal ?? "", /inside your home/);
	}
	const wake: ToolContext = { threadId: "chat", project: "current", trigger: "operation" };
	assert.match((await tools.execute("connect_project", { path }, wake)).refusal ?? "", /consent/);
	assert.match((await tools.execute("connect_project", { path, name: "bad name" }, user)).refusal ?? "", /bad-name/);
	assert.match((await tools.execute("connect_project", { path, name: "taken" }, user)).refusal ?? "", /already registered/);
});

test("connect_project posts canonical paths, forwards indexing counts and reports route errors", async (t) => {
	const { repo, tools } = fixture(t);
	const path = repo("local");
	const requests: unknown[] = [];
	const data = { project: { name: "custom" }, indexed_chunks: 17, arteries_indexed: 4 };
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		requests.push([req.method, req.url, JSON.parse(body)]);
		res.writeHead(requests.length === 1 ? 201 : 400);
		res.end(JSON.stringify(requests.length === 1 ? data : { error: "import failed" }));
	});
	t.after(() => { server.close(); });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address === "object");
	process.env.PLEXUS_PORT = String(address.port);
	const args = { path: "~/local", name: "custom", default_branch: "dev" };
	assert.deepEqual(await tools.execute("connect_project", args, user), { ok: true, data });
	assert.deepEqual(await tools.execute("connect_project", { path }, user), { ok: false, refusal: "import failed" });
	assert.deepEqual(requests, [
		["POST", "/api/projects", { repo_path: path, name: "custom", default_branch: "dev" }],
		["POST", "/api/projects", { repo_path: path, name: "local" }],
	]);
});
