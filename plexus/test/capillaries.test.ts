import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { equip, materializeKitDir } from "../src/capillaries.ts";

test("capillaries equip is deterministic and matches golden fixture", () => {
	const kit1 = equip({ project: "vascular", role: "builder", runner: "claude-code" });
	const kit2 = equip({ project: "vascular", role: "builder", runner: "claude-code" });
	assert.equal(kit1.lock_hash, kit2.lock_hash);
	assert.deepEqual(kit1, kit2);

	const golden = JSON.parse(
		readFileSync(new URL("./fixtures/claude-builder-kit.golden.json", import.meta.url), "utf8"),
	);
	assert.deepEqual(kit1, golden);

	const checker = equip({ project: "vascular", role: "checker", runner: "command" });
	assert.deepEqual(checker.requested_grants.network_allow, []);
	assert.deepEqual(checker.requested_grants.secrets, []);
});

test("materializeKitDir writes kit files safely and rejects traversal/non-kit paths", () => {
	const dir = mkdtempSync(join(tmpdir(), "capillaries-kit-"));
	try {
		const kit = equip({ project: "vascular", role: "builder", runner: "claude-code" });
		materializeKitDir(dir, kit.files);
		const settings = JSON.parse(readFileSync(join(dir, ".claude/managed-settings.json"), "utf8"));
		assert.equal(settings.allowManagedPermissionRulesOnly, true);
		assert.throws(() => materializeKitDir(dir, { "../escape.txt": "bad" }), /non-kit/);
		assert.throws(() => materializeKitDir(dir, { ".claude/../../escape.txt": "bad" }), /escapes/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
