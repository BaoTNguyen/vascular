import { createHash } from "node:crypto";

export type EquipRunner = "claude-code" | "codex" | "command";

export interface EquipInput {
	project: string;
	role: string;
	runner: EquipRunner;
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
	return {
		network_allow: [{ host: "api.openai.com", port: 443 }],
		secrets: ["codex-seat"],
		writable_paths: ["/work", "/vascular/out"],
	};
}

function renderFiles(input: EquipInput): Record<string, string> {
	if (input.runner === "command") return {};
	if (input.runner === "claude-code") {
		const managedSettings = {
			permissions: {
				allow: ["Read", "Edit", "Write", "Glob", "Grep", "Bash"],
				deny: ["Read(/home/**)", "Write(/vascular/brief/**)", "Write(.git/**)"],
			},
			allowManagedPermissionRulesOnly: true,
			vascular: { project: input.project, role: input.role },
		};
		return {
			".claude/managed-settings.json": `${JSON.stringify(managedSettings, null, 2)}\n`,
			".claude/skills/vascular-core/SKILL.md": CORE_SKILL_MD,
		};
	}
	return {
		".codex/skills/vascular-core/SKILL.md": CORE_SKILL_MD,
	};
}

export function equip(input: EquipInput): EquippedKit {
	const files = renderFiles(input);
	const requested_grants = grantsFor(input.role, input.runner);
	const payload = canonicalJson({ input, files, requested_grants });
	const lock_hash = `sha256:${createHash("sha256").update(payload).digest("hex")}`;
	return { lock_hash, files, requested_grants };
}
