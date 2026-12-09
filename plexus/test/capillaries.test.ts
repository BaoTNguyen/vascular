import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	DEFAULT_CAPILLARIES_SKILLS_DIR,
	equip,
	loadCapillariesSkills,
	materializeKitDir,
} from "../src/capillaries.ts";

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

test("capillaries offline skill library loads, maps across runners, and materializes safely", () => {
	const lib = loadCapillariesSkills(DEFAULT_CAPILLARIES_SKILLS_DIR);
	const skillNames = new Set(Object.keys(lib).map((k) => k.split("/")[0]!));
	assert.equal(skillNames.size, 20, `expected 20 curated skills, got ${skillNames.size}`);
	assert.ok(lib["blast-radius/SKILL.md"]);
	assert.ok(lib["no-comments/references/comment-sicko.md"]);
	assert.ok(lib["typescript-best-practices/references/patterns.md"]);
	assert.ok(lib["quality-refactor/scripts/check-metrics.sh"]);

	const agyKit = equip({
		project: "vascular",
		role: "builder-high",
		runner: "agy",
		skillsDir: DEFAULT_CAPILLARIES_SKILLS_DIR,
	});
	const codexKit = equip({
		project: "vascular",
		role: "builder-mid",
		runner: "codex",
		skillsDir: DEFAULT_CAPILLARIES_SKILLS_DIR,
	});
	const claudeKit = equip({
		project: "vascular",
		role: "builder-mid",
		runner: "claude-code",
		skillsDir: DEFAULT_CAPILLARIES_SKILLS_DIR,
	});

	assert.ok(agyKit.files[".agents/skills/blast-radius/SKILL.md"]);
	assert.ok(codexKit.files[".codex/skills/tdd/SKILL.md"]);
	assert.ok(claudeKit.files[".claude/skills/quality-refactor/SKILL.md"]);
	assert.ok(claudeKit.files[".claude/skills/no-comments/references/comment-sicko.md"]);

	const dir = mkdtempSync(join(tmpdir(), "capillaries-lib-"));
	try {
		materializeKitDir(dir, agyKit.files);
		const helper = join(dir, ".agents/skills/quality-refactor/scripts/check-metrics.sh");
		assert.ok(existsSync(helper));
		assert.notEqual(statSync(helper).mode & 0o111, 0, ".sh helper must remain executable");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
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
