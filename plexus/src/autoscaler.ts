import { readFileSync } from "node:fs";
import { cpus, freemem, loadavg, totalmem } from "node:os";

export interface HostResources {
	totalMemMb: number;
	availableMemMb: number;
	cpuCount: number;
	load1m: number;
}

export interface SandboxLimits {
	memory_mb: number;
	cpus: number;
	pids: number;
	disk_mb: number;
	nofile: number;
	timeout_s: number;
}

export interface AutoscalerConfig {
	/** Hard lower bound so at least one run can always make progress (default 1). */
	minConcurrency?: number;
	/** Hard upper bound (default 10). */
	maxConcurrency?: number;
	/** Minimum host RAM to keep free before launching additional concurrent sandboxes (default 2048 MB). */
	reserveMemMb?: number;
	/** Estimated RAM budget per additional concurrent sandbox for scaling decisions (default 1536 MB). */
	memPerSandboxMb?: number;
	/** Max 1-minute loadavg / cpuCount ratio before applying CPU backpressure (default 1.5). */
	maxLoadRatio?: number;
	/** Optional override for testing. */
	readHost?: () => HostResources;
}

export interface AutoscalerDecision {
	allowDispatch: boolean;
	targetConcurrency: number;
	inFlight: number;
	reason: string;
	host: HostResources;
}

/**
 * Reads live host memory and CPU stats.
 * On Linux, prefers `/proc/meminfo` `MemAvailable` over `os.freemem()` because
 * reclaimable page cache is available for builds without swapping.
 */
export function readHostResources(): HostResources {
	const totalMemMb = Math.max(256, Math.floor(totalmem() / (1024 * 1024)));
	let availableMemMb = Math.floor(freemem() / (1024 * 1024));
	try {
		const meminfo = readFileSync("/proc/meminfo", "utf8");
		const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
		if (m) {
			availableMemMb = Math.floor(Number(m[1]!) / 1024);
		}
	} catch {
		// Non-Linux or unreadable /proc/meminfo: keep os.freemem() fallback.
	}
	const cpuCount = Math.max(1, cpus().length || 1);
	const load1m = loadavg()[0] ?? 0;
	return { totalMemMb, availableMemMb, cpuCount, load1m };
}

/**
 * Computes elastic host-protection sandbox limits automatically from host hardware
 * (clamped by optional role ceiling and `crates/policy` hard floor).
 * Uses a generous safety wall-clock ceiling (`3600s` default) paired with a
 * progress/stall watchdog so healthy long builds are never killed prematurely.
 */
export function computeElasticSandboxLimits(opts?: {
	host?: HostResources;
	ceiling?: Partial<SandboxLimits>;
}): SandboxLimits {
	const host = opts?.host ?? readHostResources();
	const c = opts?.ceiling;

	const rawMem = Math.min(16_384, Math.max(1024, Math.floor(host.totalMemMb * 0.5)));
	const rawCpus = Math.min(16, Math.max(2, host.cpuCount));
	const clamp = (val: number, max?: number) => (typeof max === "number" && max > 0 ? Math.min(val, max) : val);

	return {
		memory_mb: Math.max(256, Math.floor(clamp(rawMem, c?.memory_mb))),
		cpus: Math.max(1, clamp(rawCpus, c?.cpus)),
		pids: Math.max(128, Math.floor(clamp(2048, c?.pids))),
		disk_mb: Math.max(256, Math.floor(clamp(4096, c?.disk_mb))),
		nofile: Math.max(512, Math.floor(clamp(8192, c?.nofile))),
		timeout_s: Math.max(60, Math.floor(clamp(3600, c?.timeout_s))),
	};
}

/**
 * Level 1 Single-Host Concurrency Autoscaler:
 * Dynamically adjusts concurrent sandbox capacity based on live host MemAvailable
 * and CPU load, applying smooth backpressure under memory/CPU pressure without
 * ever starving the factory (`minConcurrency >= 1`).
 */
export class HostAutoscaler {
	readonly #minConcurrency: number;
	readonly #maxConcurrency: number;
	readonly #reserveMemMb: number;
	readonly #memPerSandboxMb: number;
	readonly #maxLoadRatio: number;
	readonly #readHost: () => HostResources;

	constructor(cfg: AutoscalerConfig = {}) {
		this.#minConcurrency = Math.max(1, Math.floor(cfg.minConcurrency ?? 1));
		this.#maxConcurrency = Math.max(this.#minConcurrency, Math.floor(cfg.maxConcurrency ?? 10));
		this.#reserveMemMb = Math.max(256, Math.floor(cfg.reserveMemMb ?? 2048));
		this.#memPerSandboxMb = Math.max(256, Math.floor(cfg.memPerSandboxMb ?? 1536));
		this.#maxLoadRatio = cfg.maxLoadRatio ?? 1.5;
		this.#readHost = cfg.readHost ?? readHostResources;
	}

	evaluate(inFlight: number): AutoscalerDecision {
		const host = this.#readHost();
		const loadRatio = host.load1m / Math.max(1, host.cpuCount);
		const usableMemMb = Math.max(0, host.availableMemMb - this.#reserveMemMb);
		const memSlots = Math.floor(usableMemMb / this.#memPerSandboxMb);

		let target = Math.min(this.#maxConcurrency, Math.max(this.#minConcurrency, inFlight + memSlots));
		let reason = "headroom available";

		if (inFlight >= this.#minConcurrency && host.availableMemMb < this.#reserveMemMb) {
			target = Math.max(this.#minConcurrency, inFlight);
			return {
				allowDispatch: false,
				targetConcurrency: target,
				inFlight,
				reason: `memory backpressure (${host.availableMemMb}MB available < ${this.#reserveMemMb}MB reserve)`,
				host,
			};
		}

		if (inFlight >= this.#minConcurrency && loadRatio > this.#maxLoadRatio) {
			target = Math.max(this.#minConcurrency, inFlight);
			return {
				allowDispatch: false,
				targetConcurrency: target,
				inFlight,
				reason: `CPU backpressure (load ${host.load1m.toFixed(1)} across ${host.cpuCount} cores, ratio ${loadRatio.toFixed(2)} > ${this.#maxLoadRatio})`,
				host,
			};
		}

		const allowDispatch = inFlight < target;
		if (!allowDispatch) {
			reason = `at dynamic target concurrency (${inFlight}/${target})`;
		}
		return { allowDispatch, targetConcurrency: target, inFlight, reason, host };
	}

	async waitForCapacity(
		getInFlight: () => number,
		opts?: {
			pollMs?: number;
			maxWaitMs?: number;
			onBackpressure?: (decision: AutoscalerDecision) => Promise<void> | void;
		},
	): Promise<AutoscalerDecision> {
		const pollMs = opts?.pollMs ?? 2_000;
		const deadline = opts?.maxWaitMs ? Date.now() + opts.maxWaitMs : Number.POSITIVE_INFINITY;
		let notified = false;
		for (;;) {
			const decision = this.evaluate(getInFlight());
			if (decision.allowDispatch || Date.now() >= deadline) {
				return decision;
			}
			if (!notified) {
				notified = true;
				await opts?.onBackpressure?.(decision);
			}
			await new Promise((r) => setTimeout(r, pollMs));
		}
	}
}
