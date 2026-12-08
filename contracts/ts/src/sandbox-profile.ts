// Generated from contracts/schemas/sandbox-profile.schema.json by scripts/gen.ts. Do not edit.

/**
 * Normalized non-root absolute path; rejects bare '/', '.', and '..' path segments.
 */
export type AbsPath = string;

/**
 * What one run's sandbox may do, resolved by heartd as (env ∪ kit) ∩ ceiling ∩ hard_floor. Mount sources are logical names that heartd resolves; a profile can never name a host path. Unknown fields are rejected.
 */
export interface SandboxProfile {
	profile_version: 1;
	runtime: "runsc" | "runc";
	image: string;
	user: {
		uid: number;
		gid: number;
	};
	mounts: {
		source: "worktree" | "brief" | "out" | "cache" | "config";
		target: AbsPath;
		mode: "ro" | "rw";
	}[];
	network: {
		mode: "none" | "proxy";
		allow: {
			host: string;
			port: number;
		}[];
	};
	/**
	 * Secrets by name only; values never appear in a profile.
	 */
	secrets: {
		name: string;
		via: "proxy" | "file";
	}[];
	/**
	 * The whole environment of the run's process; nothing is inherited from the host.
	 */
	env: {
		[k: string]: string | undefined;
	};
	limits: {
		memory_mb: number;
		cpus: number;
		pids: number;
		disk_mb: number;
		nofile?: number;
		timeout_s: number;
	};
	readonly_paths?: AbsPath[];
}
