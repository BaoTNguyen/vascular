import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const DEFAULT_CAPILLARIES_SKILLS_DIR = resolve(
	new URL("../../capillaries/skills", import.meta.url).pathname,
);

export type EquipRunner = "claude-code" | "codex" | "agy" | "local" | "command";

export interface EquipInput {
	project: string;
	role: string;
	runner: EquipRunner;
	/** Optional directory of offline skills (`<skillsDir>/<skill-name>/SKILL.md` + `references/`, `scripts/`). */
	skillsDir?: string;
	/** Optional allowlist of skill folder names to include from `skillsDir` (defaults to all valid skills). */
	includeSkills?: string[];
}

export interface RequestedGrants {
	network_allow: { host: string; port: number }[];
	secrets: string[];
	writable_paths: string[];
}

export interface EquippedKit {
	lock_hash: string;
	files: Record<string, string>;
	requested_grants: RequestedGrants;
}

const CORE_SKILL_MD = `# Vascular Builder Skill

- Read \`/vascular/brief/task.md\` before editing anything.
- Write idiomatic, strongly-typed code; prefer early returns and small cohesive functions.
- Run the project's test and check commands before finishing; never weaken acceptance tests.
- Write a concise summary of changes and test outcomes to \`/vascular/out/report.md\`.
`;

const QUALITY_SKILL_MD = `# Vascular Code Quality Skill

- Check code quality as you go, not just at the end: run \`vascular quality --functions\` after finishing a function or feature slice.
- Look for anything that stands out — a function far more complex, more nested, or longer than the rest — and simplify it while context is fresh and tests stay green.
- Prefer expressive domain ADTs/enums over stringly-typed primitives, early returns over nested \`if\`/\`else\` pyramids, and functional container transforms (\`.filter()\`, \`.map()\`, \`.flat_map()\`) over nested mutating loops.
- Do NOT hill-climb the numbers or fragment a clear function into tiny single-caller wrappers: metrics are pointers for a second look, never a score to game.
`;

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(canonicalJson).join(",")}]`;
	}
	if (value !== null && typeof value === "object") {
		const keys = Object.keys(value as Record<string, unknown>).sort();
		const pairs = keys.map(
			(k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`,
		);
		return `{${pairs.join(",")}}`;
	}
	return JSON.stringify(value);
}

function grantsFor(role: string, runner: EquipRunner): RequestedGrants {
	if (runner === "command" || role === "checker") {
		return {
			network_allow: [],
			secrets: [],
			writable_paths: ["/work", "/vascular/out"],
		};
	}
	if (runner === "claude-code") {
		return {
			network_allow: [{ host: "api.anthropic.com", port: 443 }],
			secrets: ["claude-seat"],
			writable_paths: ["/work", "/vascular/out"],
		};
	}
	if (runner === "agy") {
		return {
			network_allow: [{ host: "generativelanguage.googleapis.com", port: 443 }],
			secrets: ["agy-seat"],
			writable_paths: ["/work", "/vascular/out"],
		};
	}
	if (runner === "local") {
		return {
			network_allow: [{ host: "127.0.0.1", port: 8001 }],
			secrets: [],
			writable_paths: ["/work", "/vascular/out"],
		};
	}
	return {
		network_allow: [
			{ host: "api.openai.com", port: 443 },
			{ host: "chatgpt.com", port: 443 },
		],
		secrets: ["codex-seat"],
		writable_paths: ["/work", "/vascular/out"],
	};
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

function hasValidSkillFrontmatter(md: string): boolean {
	if (!md.startsWith("---\n") && !md.startsWith("---\r\n")) return false;
	const end = md.indexOf("\n---", 4);
	if (end === -1) return false;
	const head = md.slice(4, end);
	return /^name:\s*\S+/m.test(head) && /^description:\s*\S+/m.test(head);
}

function collectSkillFiles(rootDir: string, relPrefix: string, out: Record<string, string>): void {
	const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
		a.name.localeCompare(b.name),
	);
	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue;
		const full = join(rootDir, entry.name);
		const rel = `${relPrefix}/${entry.name}`;
		if (entry.isDirectory()) {
			collectSkillFiles(full, rel, out);
		} else if (entry.isFile()) {
			out[rel] = readFileSync(full, "utf8");
		}
	}
}

/**
 * Loads all validated offline skills from `skillsDir` (`<skill-name>/SKILL.md` plus optional
 * `references/` and `scripts/` files) in deterministic sorted order.
 */
export function loadCapillariesSkills(
	skillsDir = DEFAULT_CAPILLARIES_SKILLS_DIR,
	includeSkills?: string[],
): Record<string, string> {
	if (!existsSync(skillsDir)) return {};
	const allow = includeSkills ? new Set(includeSkills) : null;
	const entries = readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) =>
		a.name.localeCompare(b.name),
	);
	const files: Record<string, string> = {};
	for (const entry of entries) {
		if (!entry.isDirectory() || !SKILL_NAME_RE.test(entry.name)) continue;
		if (allow && !allow.has(entry.name)) continue;
		const skillRoot = join(skillsDir, entry.name);
		const skillMdPath = join(skillRoot, "SKILL.md");
		if (!existsSync(skillMdPath)) continue;
		const skillMd = readFileSync(skillMdPath, "utf8");
		if (!hasValidSkillFrontmatter(skillMd)) {
			throw new Error(`invalid SKILL.md frontmatter in ${skillMdPath}`);
		}
		collectSkillFiles(skillRoot, entry.name, files);
	}
	return files;
}

function skillPrefixForRunner(runner: EquipRunner): string | null {
	if (runner === "agy") return ".agents/skills";
	if (runner === "claude-code") return ".claude/skills";
	if (runner === "codex") return ".codex/skills";
	return null;
}

function renderFiles(input: EquipInput): Record<string, string> {
	if (input.runner === "command" || input.runner === "local") return {};
	const prefix = skillPrefixForRunner(input.runner);
	if (!prefix) return {};

	const files: Record<string, string> = {};
	if (input.runner === "claude-code") {
		const managedSettings = {
			permissions: {
				allow: ["Read", "Edit", "Write", "Glob", "Grep", "Bash"],
				deny: ["Read(/home/**)", "Write(/vascular/brief/**)", "Write(.git/**)"],
			},
			allowManagedPermissionRulesOnly: true,
			vascular: { project: input.project, role: input.role },
		};
		files[".claude/managed-settings.json"] = `${JSON.stringify(managedSettings, null, 2)}\n`;
	}
	files[`${prefix}/vascular-core/SKILL.md`] = CORE_SKILL_MD;
	files[`${prefix}/vascular-quality/SKILL.md`] = QUALITY_SKILL_MD;

	if (input.skillsDir) {
		const lib = loadCapillariesSkills(input.skillsDir, input.includeSkills);
		for (const [rel, content] of Object.entries(lib)) {
			files[`${prefix}/${rel}`] = content;
		}
	}
	return files;
}

export function equip(input: EquipInput): EquippedKit {
	const files = renderFiles(input);
	const requested_grants = grantsFor(input.role, input.runner);
	const payload = canonicalJson({ input, files, requested_grants });
	const lock_hash = `sha256:${createHash("sha256").update(payload).digest("hex")}`;
	return { lock_hash, files, requested_grants };
}

/**
 * Materializes `kit.files` safely into `kitDir` so `heartd` can mount them read-only
 * into the sandbox container (`.claude/**` and `.codex/**`).
 */
export function materializeKitDir(kitDir: string, files: Record<string, string>): void {
	const root = resolve(kitDir);
	mkdirSync(root, { recursive: true });
	for (const [rel, content] of Object.entries(files)) {
		if (!rel.startsWith(".claude/") && !rel.startsWith(".codex/") && !rel.startsWith(".agents/")) {
			throw new Error(`refusing non-kit file path: ${rel}`);
		}
		const target = resolve(root, rel);
		if (!target.startsWith(`${root}/`)) {
			throw new Error(`kit file escapes kitDir: ${rel}`);
		}
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content, "utf8");
		if (rel.endsWith(".sh")) {
			chmodSync(target, 0o755);
		}
	}
}

/**
 * Produces a byte-stable static prompt prefix (project conventions, accepted decisions,
 * and sorted skill texts) so provider prompt caches hit consistently across runs.
 */
export function buildCachedBriefPrefix(input: {
	project: string;
	decisionsMd: string;
	skills: Record<string, string>;
}): { prefix: string; prefixHash: string } {
	const skillBlocks = Object.keys(input.skills)
		.sort()
		.map((k) => `<!-- skill:${k} -->\n${input.skills[k]!.trim()}\n`)
		.join("\n");
	const prefix = [
		`# Project Context (${input.project})`,
		"",
		input.decisionsMd.trim(),
		"",
		skillBlocks.trim(),
		"",
	].join("\n");
	const prefixHash = `sha256:${createHash("sha256").update(prefix).digest("hex")}`;
	return { prefix, prefixHash };
}
