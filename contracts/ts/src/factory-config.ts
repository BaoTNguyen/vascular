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
