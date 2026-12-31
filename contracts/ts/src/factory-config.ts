// Generated from contracts/schemas/factory-config.schema.json by scripts/gen.ts. Do not edit.

/**
 * Single declarative factory configuration (factory.toml): runtime, seats, roles with ceilings and fallback chains, and default lymph checks.
 */
export interface FactoryConfig {
	version: 1;
	runtime: {
		sandbox_runtime: "runc" | "runsc";
		docker_socket: string;
		pulse_schema: string;
		default_image?: string;
	};
	seats: {
		[k: string]:
			| {
					vendor: "claude-code" | "codex" | "agy" | "local" | "pi";
					cli_version: string;
					max_concurrency: number;
					model?: string;
					endpoint?: string;
			  }
			| undefined;
	};
	roles: {
		[k: string]:
			| {
					/**
					 * @minItems 1
					 */
					fallback_chain: [string, ...string[]];
					allow_network: boolean;
					allowed_network?: {
						host: string;
						port: number;
					}[];
					/**
					 * Whose Pulse logs this role may search: none (the default), its own project, or every project that is not private. Checkers never get log access, whatever this says.
					 */
					log_reach?: "none" | "project" | "factory";
					/**
					 * full shows everything; facts (the default) shows only allowlisted fields such as status, file and commit, never text an agent wrote.
					 */
					log_detail?: "full" | "facts";
					allowed_secrets?: {
						[k: string]: "proxy" | "file" | undefined;
					};
					allowed_writable_paths?: string[];
					max_limits: {
						memory_mb: number;
						cpus: number;
						pids: number;
						disk_mb: number;
						nofile: number;
						timeout_s: number;
					};
			  }
			| undefined;
	};
	/**
	 * Settings for individual projects, keyed by the project name used in Pulse.
	 */
	projects?: {
		[k: string]:
			| {
					/**
					 * Keeps this project's logs out of every other project's reach, and runs in it from searching beyond it.
					 */
					private?: boolean;
					/**
					 * Pushes this project's finished work to its repo's origin and merges it unless it needs the user. Off when unset; a private project is never pushed.
					 */
					auto_merge?: boolean;
					/**
					 * Files and folders in this project whose changes always wait for the user before merging, whatever the decision model says. Written on one line.
					 */
					always_review?: string[];
			  }
			| undefined;
	};
	checks: {
		[k: string]:
			| {
					/**
					 * @minItems 1
					 */
					command: [string, ...string[]];
					blocking: boolean;
					phase: "pre_land" | "post_land" | "surveillance";
					parser?: "exit_code" | "quality_json" | "cargo_test";
			  }
			| undefined;
	};
}
