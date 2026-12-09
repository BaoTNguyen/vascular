import { execFile } from "node:child_process";

export type Osc7501State = "idle" | "working" | "waiting" | "done" | "error";

export function buildOsc7501(state: Osc7501State, message?: string): string {
	const safeMsg = message ? `;message=${message.replace(/[\x00-\x1f;]/g, " ").trim()}` : "";
	return `\x1b]7501;state=${state}${safeMsg}\x07`;
}

export interface RexHandoffOptions {
	runId: string;
	resumeCommand: string[];
	cwd: string;
	owner?: string;
	rexBin?: string;
	vascularBin?: string;
	env?: Record<string, string>;
}

export interface RexHandoffResult {
	rexSessionId: string;
	label: string;
	args: string[];
}

export type RexLauncher = (
	rexBin: string,
	args: string[],
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Builds the `rex new` argv array for a single-writer terminal deep dive:
 * - Launches inside Rex Server (`rex new <label> --cwd <dir> --json -- sh -c ...`)
 * - Emits OSC 7501 (`working` -> `done`/`error`) so Rex Activity Mode tracks the pane live
 * - Uses positional args (`"$@"`) so resume arguments can never be shell-injected
 * - Guarantees `vascular attach <runId> --owner <owner> --release` on shell EXIT trap
 */
export function buildRexHandoffArgs(opts: RexHandoffOptions): {
	label: string;
	args: string[];
} {
	const owner = opts.owner ?? "rex";
	const vascularBin = opts.vascularBin ?? "vascular";
	const label = `vascular-${opts.runId}`.slice(0, 64);

	const wrapper = [
		'VASCULAR_BIN="$1"; RUN_ID="$2"; OWNER="$3"; shift 3',
		'cleanup() { "$VASCULAR_BIN" attach "$RUN_ID" --owner "$OWNER" --release >/dev/null 2>&1 || true; }',
		"trap cleanup EXIT",
		'printf "\\033]7501;state=working;message=Vascular %s\\007" "$RUN_ID"',
		'"$@"',
		"code=$?",
		'if [ "$code" -eq 0 ]; then printf "\\033]7501;state=done\\007"; else printf "\\033]7501;state=error\\007"; fi',
		'exit "$code"',
	].join("; ");

	const args = ["new", label, "--cwd", opts.cwd, "--json"];
	if (opts.env) {
		for (const [k, v] of Object.entries(opts.env)) {
			args.push("--env", `${k}=${v}`);
		}
	}
	args.push("--", "sh", "-c", wrapper, "_", vascularBin, opts.runId, owner, ...opts.resumeCommand);
	return { label, args };
}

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

export async function launchRexHandoff(
	opts: RexHandoffOptions,
	launcher: RexLauncher = defaultRexLauncher,
): Promise<RexHandoffResult> {
	if (opts.resumeCommand.length === 0) {
		throw new Error("resumeCommand must be non-empty for Rex handoff");
	}
	const rexBin = opts.rexBin ?? process.env.VASCULAR_REX_BIN ?? "rex";
	const { label, args } = buildRexHandoffArgs(opts);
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
	return { rexSessionId, label, args };
}
