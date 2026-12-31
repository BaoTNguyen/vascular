// Generated from contracts/schemas/project-config.schema.json by scripts/gen.ts. Do not edit.

/**
 * Per-project vascular.toml declaring build/test commands, extra lymph checks, quality exclusions, and structural crate/module guardrails.
 */
export interface ProjectConfig {
	version: 1;
	project: string;
	publish?: {
		mode?: "local" | "push" | "pr";
	};
	env: {
		image?: string;
		setup?: string[];
		/**
		 * @minItems 1
		 */
		test: [string, ...string[]];
		lint?: string[];
	};
	checks?: {
		[k: string]:
			| {
					/**
					 * @minItems 1
					 */
					command: [string, ...string[]];
					/**
					 * @minItems 1
					 */
					paths?: [string, ...string[]];
					blocking: boolean;
					phase: "pre_land" | "post_land" | "surveillance";
					parser?: "exit_code" | "quality_json" | "cargo_test";
			  }
			| undefined;
	};
	quality?: {
		exclude?: string[];
	};
	structure?: {
		banned_crates?: string[];
		allowed_crate_deps?: {
			[k: string]: string[] | undefined;
		};
	};
}
