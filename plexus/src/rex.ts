import { execFile } from "node:child_process";

export type Osc7501State = "idle" | "working" | "waiting" | "done" | "error";

export function buildOsc7501(state: Osc7501State, message?: string): string {
	const safeMsg = message ? `;message=${message.replace(/[\x00-\x1f;]/g, " ").trim()}` : "";
	return `\x1b]7501;state=${state}${safeMsg}\x07`;
}

export type RexLauncher = (
	rexBin: string,
	args: string[],
	timeoutMs?: number,
) => Promise<{ stdout: string; stderr: string; exitCode?: number }>;

export interface RexSessionSummary {
	sessionId: string;
	label: string;
}

export interface TaskTerminalOptions {
	/** Task or run identifier; mapped 1:1 to canonical Rex session `vascular-<taskId>`. */
	runId: string;
	/** Materialized host worktree directory for this task. */
	cwd: string;
	/** Canonical task branch (e.g. `vascular/<task-id>`). */
	branch?: string;
	/** Commit SHA when the session opened (used for return-path diff detection). */
	headSha?: string;
	/** Command to run inside the main pane. Defaults to interactive login shell (`$SHELL -l` or `sh`). */
	command?: string[];
	/** Backwards-compatible alias for `command`. */
	resumeCommand?: string[];
	/** Optional non-secret summary banner shown in the side context pane (`rex split`). */
	contextSummary?: string;
	/** Open a right-hand context pane (`git status`, `git diff --stat`, summary). Default false for headless unit tests. */
	withContextPane?: boolean;
	/** Keep the terminal block open after the command exits (default true so output/scrollback is preserved). */
	keepOpen?: boolean;
	/** Reuse an existing Rex session with the same label if one is already running (default true). */
	reuseExisting?: boolean;
	owner?: string;
	rexBin?: string;
	vascularBin?: string;
	/** Non-secret metadata ONLY (Rex persists `--env` with terminal state; never pass API keys/tokens here). */
	env?: Record<string, string>;
}

/** Backwards-compatible aliases. */
export type RexTakeoverOptions = TaskTerminalOptions;
export type RexHandoffOptions = TaskTerminalOptions;

export interface TaskTerminalSession {
	rexSessionId: string;
	windowId: string | null;
	blockId: string | null;
	label: string;
	cwd: string;
	branch: string | null;
	headSha: string | null;
	reused: boolean;
	args: string[];
}

/** Backwards-compatible aliases. */
export type RexTakeoverResult = TaskTerminalSession;
export type RexHandoffResult = TaskTerminalSession;

export interface RexWaitResult {
	ended: boolean;
	alreadyClosed: boolean;
	exitCode: number | null;
	rawPayload: Record<string, unknown> | null;
}

export function taskSessionLabel(runId: string): string {
	const cleaned = runId
		.replace(/^vascular-/, "")
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return `vascular-${cleaned || "task"}`.slice(0, 64);
}

function defaultInteractiveShell(): string[] {
	const shell = process.env.SHELL?.trim();
	return shell ? [shell, "-l"] : ["sh"];
}

function defaultRexLauncher(
	rexBin: string,
	args: string[],
	timeoutMs = 15_000,
): Promise<{ stdout: string; stderr: string; exitCode?: number }> {
	return new Promise((resolve, reject) => {
		execFile(
			rexBin,
			args,
			{ timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
			(err, stdout, stderr) => {
				if (err) {
					const code = typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : undefined;
					const wrapped = new Error(`rex ${args[0] ?? ""} failed: ${stderr || err.message}`) as Error & {
						exitCode?: number;
						stdout?: string;
						stderr?: string;
					};
					wrapped.exitCode = code;
					wrapped.stdout = stdout;
					wrapped.stderr = stderr;
					reject(wrapped);
					return;
				}
				resolve({ stdout, stderr, exitCode: 0 });
			},
		);
	});
}

/**
 * Lists all active Rex sessions (`rex ls --json`), parsing stdout only
 * (ignoring informational stderr like "No sessions. Run 'rex new' to create one.").
 */
export async function listRexSessions(
	opts: { rexBin?: string } = {},
	launcher: RexLauncher = defaultRexLauncher,
): Promise<RexSessionSummary[]> {
	const rexBin = opts.rexBin ?? process.env.VASCULAR_REX_BIN ?? "rex";
	try {
		const { stdout } = await launcher(rexBin, ["ls", "--json"]);
		const parsed = JSON.parse(stdout.trim() || "{}") as {
			sessions?: Array<{ session_id?: string; id?: string; label?: string }>;
		};
		return (parsed.sessions ?? [])
			.map((s) => ({
				sessionId: s.session_id ?? s.id ?? "",
				label: s.label ?? "",
			}))
			.filter((s) => Boolean(s.sessionId));
	} catch {
		return [];
	}
}

/**
 * Builds the `rex new` argv array for a 1:1 durable task terminal:
 * - `--keep-open`: preserves output & scrollback after command exit (while `rex wait` still returns on exit)
 * - `--shell=none`: deterministic execution without login-shell quoting/PATH interference
 * - Emits OSC 7501 (`working` -> `done`/`error`) so Rex Activity Mode tracks the entire task fleet
 * - Never passes secrets in `--env` (Rex persists `--env` values with terminal state)
 */
export function buildTaskTerminalArgs(opts: TaskTerminalOptions): {
	label: string;
	args: string[];
	command: string[];
} {
	const owner = opts.owner ?? "rex";
	const vascularBin = opts.vascularBin ?? "vascular";
	const label = taskSessionLabel(opts.runId);
	const keepOpen = opts.keepOpen !== false;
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
		'printf "\\n[vascular terminal] task=%s branch=%s base=%s\\n" "$RUN_ID" "$BRANCH" "$SHA"',
		'"$@"',
		"code=$?",
		'if [ "$code" -eq 0 ]; then printf "\\033]7501;state=done\\007"; else printf "\\033]7501;state=error\\007"; fi',
		'exit "$code"',
	].join("; ");

	const args = ["new", label, "--cwd", opts.cwd, "--shell=none", "--json"];
	if (keepOpen) args.push("--keep-open");

	// Non-secret task metadata only (Rex persists --env with terminal state).
	const mergedEnv: Record<string, string> = {
		VASCULAR_TASK_ID: opts.runId,
		VASCULAR_TAKEOVER_RUN_ID: opts.runId,
		...(opts.branch ? { VASCULAR_BRANCH: opts.branch, VASCULAR_TAKEOVER_BRANCH: opts.branch } : {}),
		...(opts.headSha ? { VASCULAR_BASE_SHA: opts.headSha, VASCULAR_TAKEOVER_BASE_SHA: opts.headSha } : {}),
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

/** Backwards-compatible aliases. */
export const buildRexTakeoverArgs = buildTaskTerminalArgs;
export const buildRexHandoffArgs = buildTaskTerminalArgs;

/**
 * Ensures the canonical 1:1 Rex session (`vascular-<runId>`) exists for a task:
 * - Idempotent: if `reuseExisting` is true and `rex ls --json` already shows `label`, reuses it.
 * - Otherwise spawns a new durable session with `--keep-open --shell=none --json`.
 * - Optionally opens a non-focused right-hand context pane (`rex split`) with git diff/status.
 */
export async function ensureTaskSession(
	opts: TaskTerminalOptions,
	launcher: RexLauncher = defaultRexLauncher,
): Promise<TaskTerminalSession> {
	const rexBin = opts.rexBin ?? process.env.VASCULAR_REX_BIN ?? "rex";
	const { label, args } = buildTaskTerminalArgs(opts);

	// Check for an existing session only when using the real launcher or when explicitly requested.
	const shouldCheckExisting = opts.reuseExisting ?? launcher === defaultRexLauncher;
	if (shouldCheckExisting) {
		const existing = (await listRexSessions({ rexBin }, launcher)).find((s) => s.label === label);
		if (existing) {
			return {
				rexSessionId: existing.sessionId,
				windowId: null,
				blockId: null,
				label,
				cwd: opts.cwd,
				branch: opts.branch ?? null,
				headSha: opts.headSha ?? null,
				reused: true,
				args: ["ls", "--json"],
			};
		}
	}

	const { stdout } = await launcher(rexBin, args);
	let rexSessionId = label;
	let windowId: string | null = null;
	let blockId: string | null = null;

	const trimmed = stdout.trim();
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed) as {
				id?: string;
				session_id?: string;
				session?: { id?: string };
				initial_windows?: Array<{ window_id?: string; block_ids?: string[] }>;
			};
			rexSessionId = parsed.session_id ?? parsed.id ?? parsed.session?.id ?? label;
			const w0 = parsed.initial_windows?.[0];
			windowId = w0?.window_id ?? null;
			blockId = w0?.block_ids?.[0] ?? null;
		} catch {
			// Fall back to raw label if output isn't JSON.
		}
	} else if (trimmed.length > 0) {
		rexSessionId = trimmed.split(/\s+/)[0]!;
	}

	if (opts.withContextPane) {
		const summary = (opts.contextSummary ?? "").replace(/['\x00-\x1f]/g, " ").slice(0, 400);
		const ctxScript = [
			`printf '=== Vascular Task Context: %s ===\\n' '${opts.runId.replace(/'/g, "")}'`,
			...(summary ? [`printf '%s\\n\\n' '${summary}'`] : []),
			"git status -sb 2>/dev/null || true",
			"printf '\\n--- diff vs main ---\\n'",
			"git diff --stat main...HEAD 2>/dev/null || git diff --stat HEAD~1..HEAD 2>/dev/null || true",
		].join("; ");
		await launcher(rexBin, [
			"split",
			"-s",
			label,
			"--split=right",
			"--ratio=35",
			"--focus=false",
			"--keep-open",
			"--shell=none",
			"--cwd",
			opts.cwd,
			"--",
			"sh",
			"-c",
			ctxScript,
		]).catch(() => {});
	}

	return {
		rexSessionId,
		windowId,
		blockId,
		label,
		cwd: opts.cwd,
		branch: opts.branch ?? null,
		headSha: opts.headSha ?? null,
		reused: false,
		args,
	};
}

/**
 * Best-effort focus of a task's Rex session in any attached Rex client.
 * Never throws if no GUI client is currently attached.
 */
export async function focusTaskSession(
	labelOrId: string,
	opts: { rexBin?: string } = {},
	launcher: RexLauncher = defaultRexLauncher,
): Promise<boolean> {
	const rexBin = opts.rexBin ?? process.env.VASCULAR_REX_BIN ?? "rex";
	try {
		await launcher(rexBin, ["focus", "-s", labelOrId, "1"]);
		return true;
	} catch {
		return false;
	}
}

/**
 * Waits for a Rex terminal block's child command to exit via `rex wait <target> --json`.
 * Works even when the block was created with `--keep-open`.
 * Distinguishes child exit codes from Rex CLI errors via JSON stdout parsing.
 */
export async function waitTaskBlock(
	target: string,
	opts: { rexBin?: string; duration?: string; timeoutMs?: number } = {},
	launcher: RexLauncher = defaultRexLauncher,
): Promise<RexWaitResult> {
	const rexBin = opts.rexBin ?? process.env.VASCULAR_REX_BIN ?? "rex";
	const args = ["wait", "--json"];
	if (opts.duration) args.push("--for", opts.duration);
	args.push(target);

	try {
		const { stdout } = await launcher(rexBin, args, opts.timeoutMs ?? 0);
		const raw = stdout.trim();
		const payload = raw.startsWith("{") ? (JSON.parse(raw) as Record<string, unknown>) : null;
		const exitCode =
			typeof payload?.exit_status === "number"
				? payload.exit_status
				: typeof payload?.exit_code === "number"
					? payload.exit_code
					: 0;
		return { ended: true, alreadyClosed: false, exitCode, rawPayload: payload };
	} catch (err) {
		const e = err as Error & { exitCode?: number; stdout?: string };
		const raw = (e.stdout ?? "").trim();
		if (raw.startsWith("{")) {
			try {
				const payload = JSON.parse(raw) as Record<string, unknown>;
				const exitCode =
					typeof payload.exit_status === "number"
						? payload.exit_status
						: typeof payload.exit_code === "number"
							? payload.exit_code
							: (e.exitCode ?? 1);
				return { ended: true, alreadyClosed: false, exitCode, rawPayload: payload };
			} catch {
				// Fall through.
			}
		}
		if (e.exitCode === 3) {
			return { ended: true, alreadyClosed: true, exitCode: null, rawPayload: null };
		}
		return { ended: true, alreadyClosed: false, exitCode: e.exitCode ?? 1, rawPayload: null };
	}
}

/**
 * Captures scrollback from a task's Rex block (`rex capture`) for reflection/debugging.
 */
export async function captureTaskBlock(
	target: string,
	opts: { rexBin?: string } = {},
	launcher: RexLauncher = defaultRexLauncher,
): Promise<string> {
	const rexBin = opts.rexBin ?? process.env.VASCULAR_REX_BIN ?? "rex";
	try {
		const { stdout } = await launcher(rexBin, ["capture", target]);
		return stdout;
	} catch {
		return "";
	}
}

/**
 * Idempotently closes a task's Rex session (`rex kill <label>`).
 * Safe to call when the session is already gone (e.g. on land or discard).
 */
export async function closeTaskSession(
	labelOrRunId: string,
	opts: { rexBin?: string } = {},
	launcher: RexLauncher = defaultRexLauncher,
): Promise<boolean> {
	const rexBin = opts.rexBin ?? process.env.VASCULAR_REX_BIN ?? "rex";
	const label = labelOrRunId.startsWith("session:") ? labelOrRunId : taskSessionLabel(labelOrRunId);
	try {
		await launcher(rexBin, ["kill", label]);
		return true;
	} catch {
		return false;
	}
}

/** Backwards-compatible aliases that delegate to `ensureTaskSession`. */
export const launchRexTakeover = ensureTaskSession;
export const launchRexHandoff = ensureTaskSession;
