// Generated from contracts/schemas/run-manifest.schema.json by scripts/gen.ts. Do not edit.

export type Id = string;
export type Name = string;
export type Commit = string;
export type Hash = string;

/**
 * Everything that decided what one run was: inputs by hash, versions, runner, and opaque orchestration labels. Written before the run starts; its hash goes on every pulse event of the run.
 */
export interface RunManifest {
	manifest_version: 1;
	run_id: Id;
	idempotency_key: string;
	project: Name;
	role?: Name;
	seat_id?: Id;
	goal_id?: Id;
	plan_version?: number;
	milestone_id?: Id;
	attempt: number;
	/**
	 * run_id of the attempt this one resumes from, if any
	 */
	fork_of?: string;
	experiment_id?: Id;
	arm?: Id;
	/**
	 * Opaque orchestration metadata (e.g. factory goal/milestone or check name).
	 */
	labels?: {
		[k: string]: string | undefined;
	};
	runner: {
		vendor: "claude-code" | "codex" | "agy" | "local" | "pi" | "command";
		cli_version: string;
		/**
		 * the model the picker selected; the run reports what actually ran
		 */
		model?: string;
	};
	base_commit: Commit;
	vascular_commit: Commit;
	env_image_digest?: Hash;
	definition_hash: Hash;
	profile_hash: Hash;
	kit_lock: Hash;
	brief_hash: Hash;
	traceparent: string;
	created_at: string;
}
