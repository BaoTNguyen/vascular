import { execFile } from "node:child_process";

export type Osc7501State = "idle" | "working" | "waiting" | "done" | "error";

export function buildOsc7501(state: Osc7501State, message?: string): string {
	const safeMsg = message ? `;message=${message.replace(/[\x00-\x1f;]/g, " ").trim()}` : "";
	return `\x1b]7501;state=${state}${safeMsg}\x07`;
}

export interface RexTakeoverOptions {
	runId: string;
	/** Materialized host worktree directory for the task branch. */
	cwd: string;
	/** Canonical task branch (e.g. `vascular/<task-id>`). */
	branch?: string;
	/** Commit SHA when takeover started (used for return-path diff detection). */
	headSha?: string;
	/** Command to execute inside the worktree. Defaults to interactive user shell (`$SHELL -l` or `sh`). */
	command?: string[];
	/** Backwards-compatible alias for `command`. */
	resumeCommand?: string[];
	owner?: string;
	rexBin?: string;
	vascularBin?: string;
	env?: Record<string, string>;
}

/** Backwards-compatible alias. */
export type RexHandoffOptions = RexTakeoverOptions;

export interface RexTakeoverResult {
	rexSessionId: string;
	label: string;
	cwd: string;
	branch: string | null;
	headSha: string | null;
	args: string[];
}

/** Backwards-compatible alias. */
export type RexHandoffResult = RexTakeoverResult;

export type RexLauncher = (
	rexBin: string,
	args: string[],
) => Promise<{ stdout: string; stderr: string }>;

function defaultInteractiveShell(): string[] {
	const shell = process.env.SHELL?.trim();
	return shell ? [shell, "-l"] : ["sh"];
}

/**
 * Builds the `rex new` argv array for a worktree-backed human takeover:
 * - Opens inside the materialized host worktree (`--cwd <worktreePath>`)
 * - Drops into a real interactive shell (or explicit command) — never a broken container session ID
 * - Prints a concise Vascular takeover banner (branch, HEAD, return instructions)
 * - Emits OSC 7501 (`working` -> `done`/`error`) so Rex Activity Mode tracks the pane live
 * - Guarantees `vascular attach <runId> --owner <owner> --release` on shell EXIT trap
 */
export function buildRexTakeoverArgs(opts: RexTakeoverOptions): {
	label: string;
	args: string[];
	command: string[];
} {
	const owner = opts.owner ?? "rex";
	const vascularBin = opts.vascularBin ?? "vascular";
	const label = `vascular-${opts.runId}`.slice(0, 64);
	const command =
		opts.command && opts.command.length > 0
			? opts.command
			: opts.resumeCommand && opts.resumeCommand.length > 0
				? opts.resumeCommand
				: defaultInteractiveShell();

	const branchDisplay = opts.branch ?? "(detached)";
	const shaDisplay = opts.headSha ? opts.headSha.slice(0, 10) : "HEAD";

	const wrapper = [
		'VASCULAR_BIN="$1"; RUN_ID="$2"; OWNER="$3"; BRANCH="$4"; SHA="$5"; shift 5',
		'cleanup() { "$VASCULAR_BIN" attach "$RUN_ID" --owner "$OWNER" --release >/dev/null 2>&1 || true; }',
		"trap cleanup EXIT",
		'printf "\\033]7501;state=working;message=Vascular %s\\007" "$RUN_ID"',
		'printf "\\n[vascular takeover] run=%s branch=%s base=%s\\n" "$RUN_ID" "$BRANCH" "$SHA"',
		'printf "[vascular takeover] Make edits/commits here, then exit to release lease & re-verify.\\n\\n"',
		'"$@"',
		"code=$?",
		'if [ "$code" -eq 0 ]; then printf "\\033]7501;state=done\\007"; else printf "\\033]7501;state=error\\007"; fi',
		'exit "$code"',
	].join("; ");

	const args = ["new", label, "--cwd", opts.cwd, "--json"];
	const mergedEnv: Record<string, string> = {
		VASCULAR_TAKEOVER_RUN_ID: opts.runId,
		...(opts.branch ? { VASCULAR_TAKEOVER_BRANCH: opts.branch } : {}),
		...(opts.headSha ? { VASCULAR_TAKEOVER_BASE_SHA: opts.headSha } : {}),
		...(opts.env ?? {}),
	};
	for (const [k, v] of Object.entries(mergedEnv)) {
		args.push("--env", `${k}=${v}`);
	}
	args.push(
		"--",
		"sh",
		"-c",
		wrapper,
		"_",
		vascularBin,
		opts.runId,
		owner,
		branchDisplay,
		shaDisplay,
		...command,
	);
	return { label, args, command };
}

/** Backwards-compatible alias. */
export const buildRexHandoffArgs = buildRexTakeoverArgs;

function defaultRexLauncher(rexBin: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(rexBin, args, { timeout: 10_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
			if (err) {
				reject(new Error(`rex launch failed: ${stderr || err.message}`));
				return;
			}
			resolve({ stdout, stderr });
		});
	});
}

export async function launchRexTakeover(
	opts: RexTakeoverOptions,
	launcher: RexLauncher = defaultRexLauncher,
): Promise<RexTakeoverResult> {
	const rexBin = opts.rexBin ?? process.env.VASCULAR_REX_BIN ?? "rex";
	const { label, args } = buildRexTakeoverArgs(opts);
	const { stdout } = await launcher(rexBin, args);
	let rexSessionId = label;
	const trimmed = stdout.trim();
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed) as { id?: string; session_id?: string; session?: { id?: string } };
			rexSessionId = parsed.id ?? parsed.session_id ?? parsed.session?.id ?? label;
		} catch {
			// Fall back to raw label if output isn't JSON.
		}
	} else if (trimmed.length > 0) {
		rexSessionId = trimmed.split(/\s+/)[0]!;
	}
	return {
		rexSessionId,
		label,
		cwd: opts.cwd,
		branch: opts.branch ?? null,
		headSha: opts.headSha ?? null,
		args,
	};
}

/** Backwards-compatible alias. */
export const launchRexHandoff = launchRexTakeover;
