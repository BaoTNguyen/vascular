import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface EditorDescriptor {
	id: string;
	label: string;
	command: string;
	resolvedPath: string | null;
	available: boolean;
	kind: "gui" | "terminal";
}

export interface EditorLaunchResult {
	ok: boolean;
	editorId: string;
	label: string;
	command: string;
	worktreePath: string;
	pid?: number;
	error?: string;
}

export interface RunDiffFile {
	path: string;
	added: number;
	removed: number;
	symbols: string[];
	hunkDiff: string;
	fullContextDiff: string;
}

interface EditorSpec {
	id: string;
	label: string;
	bins: string[];
	macApps?: string[];
	kind: "gui" | "terminal";
}

const KNOWN_EDITORS: readonly EditorSpec[] = [
	{ id: "codium", label: "VSCodium", bins: ["codium"], macApps: ["/Applications/VSCodium.app/Contents/Resources/app/bin/codium"], kind: "gui" },
	{ id: "cursor", label: "Cursor", bins: ["cursor"], macApps: ["/Applications/Cursor.app/Contents/Resources/app/bin/cursor"], kind: "gui" },
	{ id: "code", label: "VS Code", bins: ["code"], macApps: ["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"], kind: "gui" },
	{ id: "agy", label: "Antigravity", bins: ["agy"], kind: "gui" },
	{ id: "grok-build", label: "Grok Build", bins: ["grok-build", "grok"], kind: "gui" },
	{ id: "zed", label: "Zed", bins: ["zed", "zeditor"], macApps: ["/Applications/Zed.app/Contents/MacOS/cli"], kind: "gui" },
	{ id: "windsurf", label: "Windsurf", bins: ["windsurf"], macApps: ["/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf"], kind: "gui" },
	{ id: "subl", label: "Sublime Text", bins: ["subl"], macApps: ["/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl"], kind: "gui" },
	{ id: "rustrover", label: "RustRover", bins: ["rustrover"], kind: "gui" },
	{ id: "idea", label: "IntelliJ IDEA", bins: ["idea"], kind: "gui" },
	{ id: "webstorm", label: "WebStorm", bins: ["webstorm"], kind: "gui" },
	{ id: "pycharm", label: "PyCharm", bins: ["pycharm"], kind: "gui" },
	{ id: "nvim", label: "Neovim", bins: ["nvim"], kind: "terminal" },
	{ id: "hx", label: "Helix", bins: ["hx"], kind: "terminal" },
	{ id: "emacs", label: "Emacs", bins: ["emacs"], kind: "gui" },
];

export function resolveExecutableOnPath(
	bin: string,
	envPath = process.env.PATH ?? "",
	platform = process.platform,
): string | null {
	if (bin.includes("/") || bin.includes("\\")) {
		return existsSync(bin) ? bin : null;
	}
	const dirs = envPath.split(delimiter).filter(Boolean);
	const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
	for (const dir of dirs) {
		for (const ext of exts) {
			const candidate = join(dir, `${bin}${ext}`);
			if (existsSync(candidate)) return candidate;
		}
	}
	return null;
}

/**
 * Discovers any installed IDE/editor on the user's system (Linux, macOS, Windows),
 * plus optional custom commands from `VASCULAR_EDITORS` (format: `id:Label:cmd,id2:Label2:cmd2`).
 */
export function discoverInstalledEditors(
	customEntries: { id: string; label: string; command: string; kind?: "gui" | "terminal" }[] = [],
): EditorDescriptor[] {
	const found: EditorDescriptor[] = [];
	const seen = new Set<string>();

	const envCustom = (process.env.VASCULAR_EDITORS ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean)
		.map((entry) => {
			const [id, label, command] = entry.split(":").map((p) => p.trim());
			return id && command ? { id, label: label || id, command, kind: "gui" as const } : null;
		})
		.filter((x): x is { id: string; label: string; command: string; kind: "gui" } => x !== null);

	for (const c of [...customEntries, ...envCustom]) {
		if (seen.has(c.id)) continue;
		seen.add(c.id);
		const resolved = resolveExecutableOnPath(c.command);
		found.push({
			id: c.id,
			label: c.label,
			command: c.command,
			resolvedPath: resolved,
			available: resolved !== null,
			kind: c.kind ?? "gui",
		});
	}

	for (const spec of KNOWN_EDITORS) {
		if (seen.has(spec.id)) continue;
		seen.add(spec.id);
		let resolved: string | null = null;
		let matchedBin = spec.bins[0]!;
		for (const bin of spec.bins) {
			const p = resolveExecutableOnPath(bin);
			if (p) {
				resolved = p;
				matchedBin = bin;
				break;
			}
		}
		if (!resolved && process.platform === "darwin" && spec.macApps) {
			for (const appBin of spec.macApps) {
				if (existsSync(appBin)) {
					resolved = appBin;
					matchedBin = appBin;
					break;
				}
			}
		}
		found.push({
			id: spec.id,
			label: spec.label,
			command: matchedBin,
			resolvedPath: resolved,
			available: resolved !== null,
			kind: spec.kind,
		});
	}

	// Put installed editors first so UI pickers default to a working editor on any machine.
	return found.sort((a, b) => Number(b.available) - Number(a.available));
}

export function launchEditor(opts: {
	editorId: string;
	worktreePath: string;
	targetFile?: string;
	customCommand?: string;
}): EditorLaunchResult {
	if (!existsSync(opts.worktreePath)) {
		return {
			ok: false,
			editorId: opts.editorId,
			label: opts.editorId,
			command: opts.customCommand ?? opts.editorId,
			worktreePath: opts.worktreePath,
			error: `worktree path does not exist: ${opts.worktreePath}`,
		};
	}

	const editors = discoverInstalledEditors();
	const match = editors.find((e) => e.id === opts.editorId || e.label.toLowerCase() === opts.editorId.toLowerCase());
	const cmd = opts.customCommand
		? resolveExecutableOnPath(opts.customCommand) ?? opts.customCommand
		: match?.resolvedPath ?? resolveExecutableOnPath(opts.editorId);

	if (!cmd) {
		return {
			ok: false,
			editorId: opts.editorId,
			label: match?.label ?? opts.editorId,
			command: opts.editorId,
			worktreePath: opts.worktreePath,
			error: `editor '${opts.editorId}' is not installed or not on PATH`,
		};
	}

	const args = [opts.worktreePath];
	if (opts.targetFile) {
		const fullTarget = opts.targetFile.startsWith("/") ? opts.targetFile : join(opts.worktreePath, opts.targetFile);
		if (existsSync(fullTarget)) args.push(fullTarget);
	}

	try {
		const child = spawn(cmd, args, {
			cwd: opts.worktreePath,
			detached: true,
			stdio: "ignore",
		});
		child.unref();
		return {
			ok: true,
			editorId: match?.id ?? opts.editorId,
			label: match?.label ?? opts.editorId,
			command: cmd,
			worktreePath: opts.worktreePath,
			pid: child.pid,
		};
	} catch (err) {
		return {
			ok: false,
			editorId: match?.id ?? opts.editorId,
			label: match?.label ?? opts.editorId,
			command: cmd,
			worktreePath: opts.worktreePath,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

function runGit(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		maxBuffer: 8 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function extractSymbolsFromDiff(diffText: string): string[] {
	const out = new Set<string>();
	for (const line of diffText.split("\n")) {
		const m = /^@@[^@]+@@\s*(.+)$/.exec(line);
		if (m && m[1]?.trim()) {
			out.add(m[1].trim().slice(0, 72));
		}
	}
	return [...out];
}

/**
 * Loads structured full-context diffs (`-U8 --function-context` plus expandable full file context)
 * for a task's git worktree so the Diff Preview gives real surrounding function context.
 */
export function loadWorktreeGitDiff(worktreePath: string, baseRef = "HEAD"): RunDiffFile[] {
	if (!existsSync(worktreePath)) return [];
	let numstatRaw = "";
	try {
		numstatRaw = runGit(worktreePath, ["diff", "--numstat", baseRef]).trim();
		if (!numstatRaw) {
			numstatRaw = runGit(worktreePath, ["diff", "--numstat", `${baseRef}~1`, baseRef]).trim();
			baseRef = `${baseRef}~1`;
		}
	} catch {
		return [];
	}
	if (!numstatRaw) return [];

	const files: RunDiffFile[] = [];
	for (const line of numstatRaw.split("\n")) {
		const parts = line.split("\t");
		if (parts.length < 3) continue;
		const added = Number.parseInt(parts[0]!, 10) || 0;
		const removed = Number.parseInt(parts[1]!, 10) || 0;
		const filePath = parts.slice(2).join("\t").trim();
		if (!filePath) continue;

		let hunkDiff = "";
		let fullContextDiff = "";
		try {
			hunkDiff = runGit(worktreePath, ["diff", "-U8", "--function-context", baseRef, "--", filePath]);
		} catch {
			hunkDiff = "";
		}
		try {
			fullContextDiff = runGit(worktreePath, ["diff", "-U200", baseRef, "--", filePath]);
		} catch {
			fullContextDiff = hunkDiff;
		}
		files.push({
			path: filePath,
			added,
			removed,
			symbols: extractSymbolsFromDiff(hunkDiff),
			hunkDiff,
			fullContextDiff,
		});
	}
	return files;
}
