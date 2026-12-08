import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { equip } from "../src/capillaries.ts";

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
