import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FactoryRoutingConfig } from "./dispatcher.ts";

export interface DiscoveredModel {
	seatId: string;
	model: string;
	vendor: string;
	endpoint: string | null;
	isDefault: boolean;
	pinned: boolean;
	source: "factory" | "agy-cli" | "codex-cache" | "llama-swap";
	loaded?: boolean;
}

export interface ModelCatalogSnapshot {
	models: DiscoveredModel[];
	lastRefreshedAt: string | null;
	refreshing: boolean;
	sources: {
		localCount: number;
		agyCount: number;
		codexCount: number;
		factoryCount: number;
	};
}

const EFFORT_SUFFIX_RE = /-(xhigh|high|medium|low)$/i;

/** Strips effort-level suffixes so each model appears once regardless of reasoning effort. */
export function stripEffortSuffix(modelId: string): string {
	return modelId.trim().replace(EFFORT_SUFFIX_RE, "");
}

/** Parses `agy models` tab-separated output, removing Orchestrator meta-models and effort duplicates. */
export function parseAgyModelsOutput(stdout: string): Array<{ model: string; vendor: string }> {
	const seen = new Set<string>();
	const out: Array<{ model: string; vendor: string }> = [];

	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("Fetching ") || !line.includes("\t")) continue;
		const [rawId] = line.split("\t");
		const id = rawId?.trim();
		if (!id) continue;
		const lower = id.toLowerCase();
		if (lower.includes("orchestrator")) continue;

		const baseModel = stripEffortSuffix(id);
		if (!baseModel || seen.has(baseModel)) continue;
		seen.add(baseModel);

		const vendor = baseModel.toLowerCase().startsWith("claude-")
			? "claude-code"
			: baseModel.toLowerCase().startsWith("gpt-")
				? "codex"
				: "agy";
		out.push({ model: baseModel, vendor });
	}
	return out;
}

export async function probeAgyModels(bin = "agy"): Promise<Array<{ model: string; vendor: string }>> {
	return new Promise((resolve) => {
		execFile(bin, ["models"], { timeout: 8_000, maxBuffer: 512 * 1024 }, (err, stdout) => {
			if (err || !stdout) {
				resolve([]);
				return;
			}
			resolve(parseAgyModelsOutput(stdout));
		});
	});
}

export async function probeLocalModels(
	endpoint = process.env.VASCULAR_LOCAL_LLM_URL ?? "http://127.0.0.1:8001/v1",
): Promise<Array<{ model: string; loaded: boolean; endpoint: string }>> {
	const base = endpoint.replace(/\/$/, "");
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 2_500);
	try {
		const res = await fetch(`${base}/models`, { signal: ctrl.signal });
		if (!res.ok) return [];
		const json = (await res.json()) as {
			data?: Array<{ id?: string; status?: { value?: string } }>;
		};
		const items = Array.isArray(json.data) ? json.data : [];
		return items
			.filter((item) => {
				const id = (item.id ?? "").trim();
				if (!id) return false;
				// Exclude pure embedding models from chat/coding pickers.
				return !id.toLowerCase().includes("embed");
			})
			.map((item) => ({
				model: item.id!.trim(),
				loaded: item.status?.value === "loaded",
				endpoint: base,
			}));
	} catch {
		return [];
	} finally {
		clearTimeout(timer);
	}
}

export function parseCodexModelsCache(rawJson: string): Array<{ model: string; vendor: string }> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch {
		return [];
	}
	const list = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === "object" && Array.isArray((parsed as { models?: unknown }).models)
			? (parsed as { models: unknown[] }).models
			: [];

	const seen = new Set<string>();
	const out: Array<{ model: string; vendor: string }> = [];
	for (const entry of list) {
		if (!entry || typeof entry !== "object") continue;
		const rec = entry as { slug?: unknown; id?: unknown; visibility?: unknown };
		if (typeof rec.visibility === "string" && rec.visibility.toLowerCase() === "hide") continue;
		const rawId = typeof rec.slug === "string" ? rec.slug : typeof rec.id === "string" ? rec.id : "";
		const model = stripEffortSuffix(rawId);
		if (!model || seen.has(model)) continue;
		seen.add(model);
		out.push({ model, vendor: "codex" });
	}
	return out;
}

export async function probeCodexModels(
	codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex"),
): Promise<Array<{ model: string; vendor: string }>> {
	const out: Array<{ model: string; vendor: string }> = [];
	const seen = new Set<string>();

	const configPath = join(codexHome, "config.toml");
	if (existsSync(configPath)) {
		try {
			const toml = readFileSync(configPath, "utf8");
			const m = /^\s*model\s*=\s*"([^"]+)"/m.exec(toml);
			if (m?.[1]) {
				const model = stripEffortSuffix(m[1]);
				if (model && !seen.has(model)) {
					seen.add(model);
					out.push({ model, vendor: "codex" });
				}
			}
		} catch {
			// Ignore unreadable config.toml
		}
	}

	const cachePath = join(codexHome, "models_cache.json");
	if (existsSync(cachePath)) {
		try {
			for (const item of parseCodexModelsCache(readFileSync(cachePath, "utf8"))) {
				if (seen.has(item.model)) continue;
				seen.add(item.model);
				out.push(item);
			}
		} catch {
			// Ignore unreadable models_cache.json
		}
	}
	return out;
}

export interface ModelDiscoveryServiceOptions {
	routing: FactoryRoutingConfig;
	localEndpoint?: string;
	agyBin?: string;
	codexHome?: string;
	refreshIntervalMs?: number;
	probeAgy?: () => Promise<Array<{ model: string; vendor: string }>>;
	probeCodex?: () => Promise<Array<{ model: string; vendor: string }>>;
	probeLocal?: () => Promise<Array<{ model: string; loaded: boolean; endpoint: string }>>;
}

export class ModelDiscoveryService {
	readonly #routing: FactoryRoutingConfig;
	readonly #probeAgy: () => Promise<Array<{ model: string; vendor: string }>>;
	readonly #probeCodex: () => Promise<Array<{ model: string; vendor: string }>>;
	readonly #probeLocal: () => Promise<Array<{ model: string; loaded: boolean; endpoint: string }>>;
	readonly #refreshIntervalMs: number;
	#agyDiscovered: Array<{ model: string; vendor: string }> = [];
	#codexDiscovered: Array<{ model: string; vendor: string }> = [];
	#localDiscovered: Array<{ model: string; loaded: boolean; endpoint: string }> = [];
	#lastRefreshedAt: string | null = null;
	#refreshing = false;
	#timer: ReturnType<typeof setInterval> | null = null;

	constructor(opts: ModelDiscoveryServiceOptions) {
		this.#routing = opts.routing;
		this.#refreshIntervalMs = opts.refreshIntervalMs ?? 4 * 60 * 60 * 1000;
		const localEndpoint =
			opts.localEndpoint ??
			opts.routing.seats.local?.endpoint ??
			process.env.VASCULAR_LOCAL_LLM_URL ??
			"http://127.0.0.1:8001/v1";
		this.#probeAgy = opts.probeAgy ?? (() => probeAgyModels(opts.agyBin ?? "agy"));
		this.#probeCodex = opts.probeCodex ?? (() => probeCodexModels(opts.codexHome));
		this.#probeLocal = opts.probeLocal ?? (() => probeLocalModels(localEndpoint));
	}

	start(): void {
		if (this.#timer) return;
		// Non-blocking boot refresh ("nothing waits on a read")
		void this.refreshNow();
		this.#timer = setInterval(() => {
			void this.refreshNow();
		}, this.#refreshIntervalMs);
		this.#timer.unref?.();
	}

	stop(): void {
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = null;
		}
	}

	async refreshNow(): Promise<ModelCatalogSnapshot> {
		if (this.#refreshing) return this.getSnapshot();
		this.#refreshing = true;
		try {
			const [localRes, agyRes, codexRes] = await Promise.all([
				this.#probeLocal().catch(() => []),
				this.#probeAgy().catch(() => []),
				this.#probeCodex().catch(() => []),
			]);
			if (localRes.length > 0) this.#localDiscovered = localRes;
			if (agyRes.length > 0) this.#agyDiscovered = agyRes;
			if (codexRes.length > 0) this.#codexDiscovered = codexRes;
			this.#lastRefreshedAt = new Date().toISOString();
		} finally {
			this.#refreshing = false;
		}
		return this.getSnapshot();
	}

	getSnapshot(): ModelCatalogSnapshot {
		const pinnedOrder = this.#routing.roles.chief?.fallbackChain ?? [
			"agy-neon",
			"local",
			"claude-high",
			"codex-high",
		];
		const pinnedSet = new Set(pinnedOrder);
		const localLoadedMap = new Map(this.#localDiscovered.map((m) => [m.model, m.loaded]));

		const byModel = new Map<string, DiscoveredModel>();

		// 1. Seed from factory.toml seats (preserves pinned order and default)
		for (const [seatId, seat] of Object.entries(this.#routing.seats)) {
			const model = stripEffortSuffix(seat.model ?? seatId);
			byModel.set(model, {
				seatId,
				model,
				vendor: seat.vendor,
				endpoint: seat.endpoint ?? null,
				isDefault: pinnedOrder[0] === seatId,
				pinned: pinnedSet.has(seatId),
				source: "factory",
				loaded: seat.vendor === "local" ? (localLoadedMap.get(model) ?? false) : undefined,
			});
		}

		// 2. Merge live local models from llama-swap
		for (const item of this.#localDiscovered) {
			const existing = byModel.get(item.model);
			if (existing) {
				existing.loaded = item.loaded;
				continue;
			}
			byModel.set(item.model, {
				seatId: item.model,
				model: item.model,
				vendor: "local",
				endpoint: item.endpoint,
				isDefault: false,
				pinned: false,
				source: "llama-swap",
				loaded: item.loaded,
			});
		}

		// 3. Merge live models from Codex (`~/.codex/models_cache.json` + `config.toml`)
		for (const item of this.#codexDiscovered) {
			if (byModel.has(item.model)) continue;
			byModel.set(item.model, {
				seatId: item.model,
				model: item.model,
				vendor: "codex",
				endpoint: null,
				isDefault: false,
				pinned: false,
				source: "codex-cache",
			});
		}

		// 4. Merge live models from `agy models` (effort-deduped)
		for (const item of this.#agyDiscovered) {
			if (byModel.has(item.model)) continue;
			byModel.set(item.model, {
				seatId: item.model,
				model: item.model,
				vendor: item.vendor,
				endpoint: null,
				isDefault: false,
				pinned: false,
				source: "agy-cli",
			});
		}

		// Order pinned models in exact fallbackChain order first, then discovered models.
		const all = Array.from(byModel.values());
		const pinned = pinnedOrder
			.map((id) => all.find((m) => m.seatId === id))
			.filter((m): m is DiscoveredModel => Boolean(m));
		const pinnedModels = new Set(pinned.map((m) => m.model));
		const rest = all
			.filter((m) => !pinnedModels.has(m.model))
			.sort((a, b) => a.vendor.localeCompare(b.vendor) || a.model.localeCompare(b.model));

		return {
			models: [...pinned, ...rest],
			lastRefreshedAt: this.#lastRefreshedAt,
			refreshing: this.#refreshing,
			sources: {
				localCount: this.#localDiscovered.length,
				agyCount: this.#agyDiscovered.length,
				codexCount: this.#codexDiscovered.length,
				factoryCount: Object.keys(this.#routing.seats).length,
			},
		};
	}
}
