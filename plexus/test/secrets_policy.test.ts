import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { CardService, PreferencesService } from "../src/cards.ts";
import { scanDiffForSecrets } from "../src/lymph.ts";
import { PasskeyApprovalStore, startManagerServer } from "../src/manager.ts";
import { PulseClient } from "../src/pulse.ts";

test("lymph scanDiffForSecrets catches real keys/PEMs/dotenv leaks, ignores removed lines & safe refs, never echoes raw secrets", () => {
	const fakeAnthropic = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890";
	const fakeOpenAi = "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890";
	const fakeGoogle = "AIzaSyD1234567890abcdefghij1234567890ab";
	const fakeGh = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
	const fakeAws = "AKIAIOSFODNN7PRODKEY";

	const diff = [
		"diff --git a/.env b/.env",
		"--- a/.env",
		"+++ b/.env",
		"@@ -1,4 +1,11 @@",
		`-ANTHROPIC_API_KEY=${fakeAnthropic}`,
		"+# Safe refs and placeholders must pass:",
		"+CLAUDE_REF=keyring://vascular/claude",
		"+OPENAI_REF=vault://secret/data/team/openai#api_key",
		"+EXAMPLE_KEY=YOUR_API_KEY_HERE",
		`+ANTHROPIC_API_KEY=${fakeAnthropic}`,
		`+const k1 = "${fakeOpenAi}";`,
		`+const k2 = "${fakeGoogle}";`,
		`+const k3 = "${fakeGh}";`,
		`+const k4 = "${fakeAws}";`,
		"+-----BEGIN OPENSSH PRIVATE KEY-----",
	].join("\n");

	const findings = scanDiffForSecrets(diff);
	const rules = findings.map((f) => f.rule);
	assert.ok(rules.includes("anthropic_api_key"));
	assert.ok(rules.includes("openai_api_key"));
	assert.ok(rules.includes("google_api_key"));
	assert.ok(rules.includes("github_pat"));
	assert.ok(rules.includes("aws_access_key"));
	assert.ok(rules.includes("private_key_pem"));
	assert.equal(findings.length, 6, "Removed lines, keyring://, vault://, and placeholders must not trigger");

	// Findings must NEVER echo the raw secret value back into logs/verdicts.
	for (const f of findings) {
		assert.ok(!f.redactedSnippet.includes(fakeAnthropic));
		assert.ok(!f.redactedSnippet.includes(fakeOpenAi));
		assert.ok(!f.redactedSnippet.includes(fakeGoogle));
		assert.ok(!f.redactedSnippet.includes(fakeGh));
		assert.ok(!f.redactedSnippet.includes(fakeAws));
	}
});

test("Preferences secrets API: rejects raw API keys & op://, stores keyring:// & vault:// refs, clears back to subscription seat", async (t) => {
	const suffix = `sec_${Date.now()}_${Math.floor(Math.random() * 100_000)}`;
	const schema = `sec_test_${suffix}`;
	const pool = new pg.Pool(
		process.env.DATABASE_URL
			? { connectionString: process.env.DATABASE_URL }
			: { host: process.env.PGHOST ?? "/var/run/postgresql", database: process.env.PGDATABASE ?? "vascular_test" },
	);
	const home = mkdtempSync(join(tmpdir(), "vascular-sec-test-"));
	await pool.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
	const pulse = new PulseClient({ pool, schema, home });
	const preferences = new PreferencesService(pool, schema);
	const cards = new CardService(pool, schema, preferences);
	await pulse.ensureSchema();
	await preferences.ensureSchema();
	await cards.ensureSchema();

	const srv = await startManagerServer({
		pool,
		pulse,
		approvals: new PasskeyApprovalStore(),
		cards,
		preferences,
		defaultWorkdir: join(process.cwd(), ".."),
	});
	t.after(async () => {
		await srv.close();
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
		await pulse.close().catch(() => {});
		await pool.end().catch(() => {});
		rmSync(home, { recursive: true, force: true });
	});

	// 1. Default state: all providers use subscription seat.
	const initRes = await fetch(`${srv.url}/api/preferences/secrets`);
	assert.equal(initRes.status, 200);
	const initJson = (await initRes.json()) as {
		providers: Array<{ provider: string; secret_ref: string | null; mode: string }>;
	};
	assert.equal(initJson.providers.find((p) => p.provider === "claude")?.mode, "subscription");

	// 2. Reject raw API keys, op://, and path traversal with 400.
	for (const bad of [
		"sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890",
		"AIzaSyD1234567890abcdefghij1234567890ab",
		"op://Engineering/Anthropic/credential",
		"vault://secret/../admin#root",
		"keyring://vascular/a/b",
	]) {
		const res = await fetch(`${srv.url}/api/preferences/secrets`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ provider: "claude", secret_ref: bad }),
		});
		assert.equal(res.status, 400, `Expected 400 for invalid/raw ref: ${bad}`);
	}

	// 3. Accept valid keyring:// and vault:// references.
	const okKeyring = await fetch(`${srv.url}/api/preferences/secrets`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ provider: "claude", secret_ref: "keyring://vascular/claude" }),
	});
	assert.equal(okKeyring.status, 200);

	const okVault = await fetch(`${srv.url}/api/preferences/secrets`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ provider: "codex", secret_ref: "vault://secret/data/team/openai#api_key" }),
	});
	assert.equal(okVault.status, 200);

	// 4. Clearing secret_ref returns provider to subscription seat mode.
	const cleared = await fetch(`${srv.url}/api/preferences/secrets`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ provider: "claude", secret_ref: "" }),
	});
	assert.equal(cleared.status, 200);
	const clearedJson = (await cleared.json()) as { secret_ref: string | null; mode: string };
	assert.equal(clearedJson.secret_ref, null);
	assert.equal(clearedJson.mode, "subscription");
});
