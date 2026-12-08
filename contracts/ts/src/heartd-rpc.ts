// Generated from contracts/schemas/heartd-rpc.schema.json by scripts/gen.ts. Do not edit.

/**
 * Unix-socket RPC messages exchanged between plexus / vascular CLI and heartd. Unknown fields are rejected.
 */
export type HeartdRpc = StartRun | ResumeRun | ReleaseWriter | CancelRun | GetStatus | ResolvePolicy | Ok | Error;
export type RpcV = 1;
export type IdempotencyKey = string;
export type RpcId = string;
export type RunState = "queued" | "running" | "completed" | "failed" | "timeout" | "killed" | "crashed";

export interface StartRun {
	v: RpcV;
	op: "start_run";
	idempotency_key: IdempotencyKey;
	manifest: {
		[k: string]: unknown | undefined;
	};
	profile: {
		[k: string]: unknown | undefined;
	};
	brief_dir: string;
	kit_dir?: string;
	seat_id?: RpcId;
	/**
	 * @minItems 1
	 */
	command?: [string, ...string[]];
}
export interface ResumeRun {
	v: RpcV;
	op: "resume_run";
	run_id: RpcId;
	mode: "headless" | "pty";
	message?: string;
	owner?: string;
}
export interface ReleaseWriter {
	v: RpcV;
	op: "release_writer";
	run_id: RpcId;
	owner: string;
}
export interface CancelRun {
	v: RpcV;
	op: "cancel_run";
	run_id: RpcId;
	reason?: string;
}
export interface GetStatus {
	v: RpcV;
	op: "get_status";
	idempotency_key: IdempotencyKey;
}
export interface ResolvePolicy {
	v: RpcV;
	op: "resolve_policy";
	role: string;
	env_grants: GrantSet;
	kit_grants: GrantSet;
	overrides?: GrantSet;
}
export interface GrantSet {
	network_allow?: {
		host: string;
		port: number;
	}[];
	secrets?: string[];
	writable_paths?: string[];
}
export interface Ok {
	v: RpcV;
	op: "ok";
	run_id?: RpcId;
	status?: RunState;
	exit_code?: number | null;
	profile?: {
		[k: string]: unknown | undefined;
	};
	artifact_hashes?: {
		[k: string]: string | undefined;
	};
	session_id?: string | null;
	writer_owner?: string | null;
	resume_command?: string[];
	child_run_id?: RpcId;
}
export interface Error {
	v: RpcV;
	op: "error";
	code:
		"invalid_request" | "policy_denied" | "not_found" | "seat_unavailable" | "conflict" | "sandbox_error" | "internal";
	message: string;
	retryable: boolean;
}
