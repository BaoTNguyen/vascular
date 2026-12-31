import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Dedicated exit code instructing scripts/start-factory.sh supervisor to hot-restart plexus. */
export const PLEXUS_RELOAD_EXIT_CODE = 42;

export interface ChangedAreas {
	web: boolean;
	plexus: boolean;
	rust: boolean;
}

export interface SelfUpdateResult {
	status: "ok" | "rolled_back" | "failed" | "noop";
	fromSha: string;
	toSha: string;
	rebuiltWeb: boolean;
	restartedPlexus: boolean;
	message: string;
	at: string;
}

export interface SelfUpdateStatus {
	bootId: string;
	webVersion: number;
	bootSha: string;
	headSha: string;
	branch: string;
	behindCount: number;
	changedAreas: ChangedAreas;
	updateAvailable: boolean;
	dirty: boolean;
	supervisorActive: boolean;
	autoReloadActive: boolean;
	reloading: boolean;
	lastResult: SelfUpdateResult | null;
}

export function classifyChangedAreas(paths: string[]): ChangedAreas {
	let web = false;
	let plexus = false;
	let rust = false;
	for (const raw of paths) {
		const p = raw.replace(/\\/g, "/").trim();
		if (!p) continue;
		if (p.startsWith("web/src/") || p === "web/index.html" || p === "web/package.json" || p === "web/vite.config.ts") {
			web = true;
		} else if (p.startsWith("plexus/src/") || p === "factory.toml" || p.startsWith("contracts/")) {
			plexus = true;
		} else if (p.startsWith("crates/")) {
			rust = true;
		}
	}
	return { web, plexus, rust };
}

function newestMtimeMs(dir: string): number {
	if (!existsSync(dir)) return 0;
	let newest = 0;
	const stack = [dir];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		let entries: string[];
		try {
			entries = readdirSync(cur);
		} catch {
			continue;
		}
		for (const name of entries) {
			if (name === "node_modules" || name === "dist" || name === ".git") continue;
			const full = join(cur, name);
			try {
				const st = statSync(full);
				if (st.isDirectory()) {
					stack.push(full);
				} else if (st.mtimeMs > newest) {
					newest = st.mtimeMs;
				}
			} catch {
				// Ignore transient files.
			}
		}
	}
	return newest;
}

/**
 * Returns true if any file under `web/src` (or `web/index.html`) is newer than `web/dist/index.html`,
 * enabling zero-commit hot-reloads during active UI iteration.
 */
export function detectWebNeedsRebuild(workdir: string): boolean {
	const distIndex = join(workdir, "web", "dist", "index.html");
	const webSrc = join(workdir, "web", "src");
	if (!existsSync(webSrc)) return false;
	if (!existsSync(distIndex)) return true;
	let distMtime = 0;
	try {
		distMtime = statSync(distIndex).mtimeMs;
	} catch {
		return true;
	}
	const srcNewest = newestMtimeMs(webSrc);
	const htmlPath = join(workdir, "web", "index.html");
	const htmlMtime = existsSync(htmlPath) ? statSync(htmlPath).mtimeMs : 0;
	return Math.max(srcNewest, htmlMtime) > distMtime + 500;
}

function gitText(workdir: string, args: string[], fallback = ""): string {
	try {
		return execFileSync("git", ["-C", workdir, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trimEnd(); // `status --porcelain` lines can start with a space that matters
	} catch {
		return fallback;
	}
}

export type WebBuildRunner = (webDir: string) => Promise<{ ok: boolean; output: string }>;

/**
 * Checks that the edited control plane can start, so a half-saved edit never replaces a working process.
 * Types catch a name that was never imported, which only fails once it is used; loading catches the rest.
 */
async function checkPlexusLoads(workdir: string): Promise<{ ok: boolean; output: string }> {
	const run = (bin: string, args: string[], cwd: string) =>
		new Promise<{ ok: boolean; output: string }>((resolve) => {
			execFile(
				bin,
				args,
				{ cwd, timeout: 60_000, env: { ...process.env, VASCULAR_PREFLIGHT: "1", VASCULAR_WORKDIR: workdir } },
				(err, stdout, stderr) => resolve({ ok: !err, output: `${stdout}\n${stderr}`.trim() }),
			);
		});
	const plexus = join(workdir, "plexus");
	const tsc = [plexus, workdir].map((dir) => join(dir, "node_modules", ".bin", "tsc")).find((p) => existsSync(p));
	if (tsc) {
		const types = await run(tsc, ["--noEmit", "--pretty", "false", "-p", "."], plexus);
		// An unfinished test does not stop the daemon, so only errors in src count.
		const errors = types.output.split("\n").filter((line) => line.startsWith("src/"));
		if (!types.ok && errors.length > 0) return { ok: false, output: errors.join("\n") };
	}
	// A workdir that is some other project's repo has no plexus of its own; its factory.toml still gets checked.
	const edited = join(plexus, "src", "daemon.ts");
	const daemon = existsSync(edited) ? edited : fileURLToPath(new URL("./daemon.ts", import.meta.url));
	return run(process.execPath, ["--experimental-strip-types", "--no-warnings", daemon], workdir);
}

function defaultWebBuildRunner(webDir: string): Promise<{ ok: boolean; output: string }> {
	return new Promise((resolve) => {
		execFile(
			"npm",
			["run", "build"],
			{ cwd: webDir, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
			(err, stdout, stderr) => {
				if (err) {
					resolve({ ok: false, output: `${stdout}\n${stderr}\n${err.message}`.trim() });
					return;
				}
				resolve({ ok: true, output: stdout.trim() });
			},
		);
	});
}

export interface SelfUpdateServiceOptions {
	workdir: string;
	homeDir?: string;
	bootSha?: string;
	supervisorActive?: boolean;
	buildWeb?: WebBuildRunner;
	onRequestProcessExit?: (code: number) => void;
	onReloaded?: (result: SelfUpdateResult, meta: { bootId: string; webVersion: number }) => void;
}

export class SelfUpdateService {
	readonly #workdir: string;
	readonly #homeDir: string;
	readonly #bootId: string;
	readonly #bootSha: string;
	readonly #supervisorActive: boolean;
	readonly #buildWeb: WebBuildRunner;
	readonly #onRequestProcessExit: (code: number) => void;
	readonly #onReloaded?: (result: SelfUpdateResult, meta: { bootId: string; webVersion: number }) => void;
	#webVersion = 1;
	#reloading = false;
	#lastResult: SelfUpdateResult | null = null;
	#watchers: FSWatcher[] = [];
	#debounceTimer: ReturnType<typeof setTimeout> | null = null;
	#autoReloadActive = false;

	constructor(opts: SelfUpdateServiceOptions) {
		this.#workdir = opts.workdir;
		this.#homeDir = opts.homeDir ?? process.env.VASCULAR_HOME ?? "/tmp/vascular-home";
		this.#bootId = randomUUID().slice(0, 12);
		this.#bootSha = opts.bootSha ?? gitText(this.#workdir, ["rev-parse", "HEAD"], "unknown");
		this.#supervisorActive = opts.supervisorActive ?? process.env.VASCULAR_SUPERVISOR === "1";
		this.#buildWeb = opts.buildWeb ?? defaultWebBuildRunner;
		this.#onReloaded = opts.onReloaded;
		this.#onRequestProcessExit =
			opts.onRequestProcessExit ??
			((code) => {
				setTimeout(() => process.exit(code), 120);
			});
	}

	/**
	 * Starts background file watchers on `web/src`, `plexus/src`, and `factory.toml`
	 * so UI rebuilds and plexus hot-restarts happen automatically without manual clicks.
	 */
	startAutoWatch(opts?: { debounceMs?: number }): () => void {
		if (this.#autoReloadActive) return () => this.stopAutoWatch();
		this.#autoReloadActive = true;
		const debounceMs = opts?.debounceMs ?? 600;
		let pendingWeb = false;
		let pendingPlexus = false;

		const schedule = (kind: "web" | "plexus") => {
			if (kind === "web") pendingWeb = true;
			if (kind === "plexus") pendingPlexus = true;
			if (this.#debounceTimer) clearTimeout(this.#debounceTimer);
			this.#debounceTimer = setTimeout(() => {
				this.#debounceTimer = null;
				// A file saved during a reload would otherwise be dropped, so look again once it is done.
				if (this.#reloading) return schedule(kind);
				const doWeb = pendingWeb;
				const doPlexus = pendingPlexus;
				pendingWeb = false;
				pendingPlexus = false;
				if (!doWeb && !doPlexus) return;
				const target = doPlexus ? "all" : "web";
				void this.applyUpdate({ target, force: doWeb && !doPlexus });
			}, debounceMs);
			this.#debounceTimer.unref?.();
		};

		const watchTargets: Array<{ path: string; kind: "web" | "plexus"; recursive: boolean }> = [
			{ path: join(this.#workdir, "web", "src"), kind: "web", recursive: true },
			{ path: join(this.#workdir, "web", "index.html"), kind: "web", recursive: false },
			{ path: join(this.#workdir, "plexus", "src"), kind: "plexus", recursive: true },
			{ path: join(this.#workdir, "factory.toml"), kind: "plexus", recursive: false },
		];

		for (const t of watchTargets) {
			if (!existsSync(t.path)) continue;
			try {
				const w = watch(t.path, { recursive: t.recursive }, (_ev, filename) => {
					if (typeof filename === "string" && (filename.includes("node_modules") || filename.startsWith("."))) {
						return;
					}
					schedule(t.kind);
				});
				w.on("error", () => {});
				this.#watchers.push(w);
			} catch {
				// Fallback if recursive watch isn't supported on a directory.
			}
		}

		return () => this.stopAutoWatch();
	}

	stopAutoWatch(): void {
		this.#autoReloadActive = false;
		if (this.#debounceTimer) {
			clearTimeout(this.#debounceTimer);
			this.#debounceTimer = null;
		}
		for (const w of this.#watchers) {
			try {
				w.close();
			} catch {
				// Ignore close errors.
			}
		}
		this.#watchers = [];
	}

	getStatus(): SelfUpdateStatus {
		const headSha = gitText(this.#workdir, ["rev-parse", "HEAD"], this.#bootSha);
		const branch = gitText(this.#workdir, ["rev-parse", "--abbrev-ref", "HEAD"], "main");
		const porcelain = gitText(this.#workdir, ["status", "--porcelain"], "");
		const dirtyFiles = porcelain
			.split("\n")
			.map((l) => l.slice(3).trim())
			.filter(Boolean);
		const dirty = dirtyFiles.length > 0;

		let committedChanged: string[] = [];
		let behindCount = 0;
		if (this.#bootSha !== "unknown" && headSha !== "unknown" && this.#bootSha !== headSha) {
			const diffOut = gitText(this.#workdir, ["diff", "--name-only", `${this.#bootSha}..${headSha}`], "");
			committedChanged = diffOut
				.split("\n")
				.map((s) => s.trim())
				.filter(Boolean);
			const revCount = gitText(this.#workdir, ["rev-list", "--count", `${this.#bootSha}..${headSha}`], "0");
			behindCount = Number.parseInt(revCount, 10) || committedChanged.length;
		}

		const areas = classifyChangedAreas([...committedChanged, ...dirtyFiles]);
		if (detectWebNeedsRebuild(this.#workdir)) {
			areas.web = true;
		}
		const updateAvailable = areas.web || areas.plexus;

		return {
			bootId: this.#bootId,
			webVersion: this.#webVersion,
			bootSha: this.#bootSha,
			headSha,
			branch,
			behindCount,
			changedAreas: areas,
			updateAvailable,
			dirty,
			supervisorActive: this.#supervisorActive,
			autoReloadActive: this.#autoReloadActive,
			reloading: this.#reloading,
			lastResult: this.#lastResult,
		};
	}

	/**
	 * Applies a safe hot-reload:
	 * - Rebuilds `web/dist` atomically (backing up existing `web/dist` and rolling back on build failure).
	 * - If `plexus/` changed and supervisor mode is active, checks the new code loads, writes reload metadata and triggers exit code 42.
	 */
	async applyUpdate(opts?: { target?: "web" | "all"; force?: boolean; restart?: boolean }): Promise<SelfUpdateResult> {
		if (this.#reloading) {
			return {
				status: "noop",
				fromSha: this.#bootSha,
				toSha: this.#bootSha,
				rebuiltWeb: false,
				restartedPlexus: false,
				message: "Hot reload is already in progress",
				at: new Date().toISOString(),
			};
		}

		const status = this.getStatus();
		const target = opts?.target ?? "all";
		const shouldBuildWeb = Boolean(opts?.force || status.changedAreas.web || target === "web");
		const shouldRestartPlexus =
			target === "all" &&
			(Boolean(opts?.restart) || Boolean(opts?.force) || status.changedAreas.plexus) &&
			this.#supervisorActive;

		if (!shouldBuildWeb && !shouldRestartPlexus) {
			const noop: SelfUpdateResult = {
				status: "noop",
				fromSha: status.bootSha,
				toSha: status.headSha,
				rebuiltWeb: false,
				restartedPlexus: false,
				message: "UI and control plane are already up to date",
				at: new Date().toISOString(),
			};
			this.#lastResult = noop;
			return noop;
		}

		this.#reloading = true;
		let rebuiltWeb = false;
		let backupDir: string | null = null;
		const webDir = join(this.#workdir, "web");
		const distDir = join(webDir, "dist");

		try {
			if (shouldBuildWeb && existsSync(webDir)) {
				if (existsSync(distDir)) {
					backupDir = mkdtempSync(join(tmpdir(), "vascular-web-dist-bak-"));
					cpSync(distDir, backupDir, { recursive: true });
				}
				const build = await this.#buildWeb(webDir);
				if (!build.ok) {
					// Automatic rollback: restore the last known-good web/dist so the live UI never breaks.
					if (backupDir && existsSync(backupDir)) {
						rmSync(distDir, { recursive: true, force: true });
						cpSync(backupDir, distDir, { recursive: true });
					}
					const rolledBack: SelfUpdateResult = {
						status: "rolled_back",
						fromSha: status.bootSha,
						toSha: status.headSha,
						rebuiltWeb: false,
						restartedPlexus: false,
						message: `Web build failed — rolled back to previous bundle: ${build.output.slice(0, 240)}`,
						at: new Date().toISOString(),
					};
					this.#lastResult = rolledBack;
					this.#onReloaded?.(rolledBack, { bootId: this.#bootId, webVersion: this.#webVersion });
					return rolledBack;
				}
				rebuiltWeb = true;
				this.#webVersion += 1;
			}

			const loads = shouldRestartPlexus ? await checkPlexusLoads(this.#workdir) : { ok: true, output: "" };
			if (!loads.ok) {
				const refused: SelfUpdateResult = {
					status: "failed",
					fromSha: status.bootSha,
					toSha: status.headSha,
					rebuiltWeb,
					restartedPlexus: false,
					message: `New control plane code does not load, so the running one stays up: ${loads.output.slice(0, 400)}`,
					at: new Date().toISOString(),
				};
				this.#lastResult = refused;
				this.#onReloaded?.(refused, { bootId: this.#bootId, webVersion: this.#webVersion });
				return refused;
			}

			if (shouldRestartPlexus) {
				try {
					writeFileSync(
						join(this.#homeDir, "reload.json"),
						JSON.stringify({
							fromSha: status.bootSha,
							toSha: status.headSha,
							at: new Date().toISOString(),
						}),
					);
				} catch {
					// Best-effort marker write.
				}
				const result: SelfUpdateResult = {
					status: "ok",
					fromSha: status.bootSha,
					toSha: status.headSha,
					rebuiltWeb,
					restartedPlexus: true,
					message: rebuiltWeb
						? "Rebuilt web UI and restarting plexus control plane"
						: "Restarting plexus control plane",
					at: new Date().toISOString(),
				};
				this.#lastResult = result;
				this.#onRequestProcessExit(PLEXUS_RELOAD_EXIT_CODE);
				return result;
			}

			const result: SelfUpdateResult = {
				status: "ok",
				fromSha: status.bootSha,
				toSha: status.headSha,
				rebuiltWeb,
				restartedPlexus: false,
				message: "Rebuilt web UI — ready to reload in place",
				at: new Date().toISOString(),
			};
			this.#lastResult = result;
			this.#onReloaded?.(result, { bootId: this.#bootId, webVersion: this.#webVersion });
			return result;
		} finally {
			this.#reloading = false;
			if (backupDir) {
				rmSync(backupDir, { recursive: true, force: true });
			}
		}
	}
}
