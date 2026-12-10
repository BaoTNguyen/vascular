import { randomBytes } from "node:crypto";
import type { PulseClient } from "./pulse.ts";

export interface TraceSpanRecord {
	id: number;
	ts: string;
	kind: string;
	trace_id: string | null;
	span_id: string | null;
	parent_span_id: string | null;
	start_offset_us: number;
	duration_us: number;
	depth: number;
	category: string;
	label: string;
	payload: Record<string, unknown>;
}

export interface ActiveSpan {
	readonly traceId: string;
	readonly spanId: string;
	readonly parentSpanId: string | null;
	readonly startOffsetUs: number;
	end(extraPayload?: Record<string, unknown>): number;
}

const US_PER_NS = 1_000n;

function newHexId(bytes: number): string {
	return randomBytes(bytes).toString("hex");
}

/**
 * Monotonic high-resolution tracer built on `process.hrtime.bigint()`.
 * Never subtracts wall-clock timestamps, so NTP adjustments can never produce
 * negative or skewed flame graph bars.
 */
export class TraceTimer {
	readonly traceId: string;
	readonly project: string;
	readonly runId: string;
	readonly #pulse: PulseClient;
	readonly #rootNs: bigint;

	constructor(opts: { pulse: PulseClient; project: string; runId: string; traceId?: string }) {
		this.#pulse = opts.pulse;
		this.project = opts.project;
		this.runId = opts.runId;
		this.traceId = opts.traceId ?? newHexId(16);
		this.#rootNs = process.hrtime.bigint();
	}

	offsetUs(): number {
		return Number((process.hrtime.bigint() - this.#rootNs) / US_PER_NS);
	}

	startSpan(kind: string, parentSpanId: string | null = null, basePayload: Record<string, unknown> = {}): ActiveSpan {
		const spanId = newHexId(8);
		const startNs = process.hrtime.bigint();
		const startOffsetUs = Number((startNs - this.#rootNs) / US_PER_NS);
		let finished = false;

		return {
			traceId: this.traceId,
			spanId,
			parentSpanId,
			startOffsetUs,
			end: (extraPayload: Record<string, unknown> = {}) => {
				if (finished) return 0;
				finished = true;
				const endNs = process.hrtime.bigint();
				const durationUs = Math.max(1, Number((endNs - startNs) / US_PER_NS));
				const durationMs = Math.round((durationUs / 1000) * 1000) / 1000;

				this.#pulse.emitBuffered({
					ts: new Date().toISOString(),
					source: "plexus",
					kind,
					project: this.project,
					run_id: this.runId,
					trace_id: this.traceId,
					span_id: spanId,
					parent_span_id: parentSpanId,
					duration_ms: durationMs,
					payload: {
						...basePayload,
						...extraPayload,
						start_offset_us: startOffsetUs,
						duration_us: durationUs,
					},
				});
				return durationUs;
			},
		};
	}
}

export function classifySpanCategory(kind: string): string {
	if (kind.startsWith("sandbox.")) return "sandbox";
	if (kind.startsWith("seat.")) return "queue";
	if (kind.startsWith("arteries.") || kind.startsWith("knowledge.")) return "memory";
	if (kind.startsWith("model.") || kind.startsWith("review.")) return "model";
	if (kind.startsWith("tool.") || kind.startsWith("runner.")) return "tool";
	if (kind.startsWith("lymph.") || kind.startsWith("quality.")) return "verify";
	if (kind.startsWith("land.")) return "land";
	return "orchestration";
}

export function computeSpanDepths(spans: Omit<TraceSpanRecord, "depth">[]): TraceSpanRecord[] {
	const parentById = new Map<string, string | null>();
	for (const s of spans) {
		if (s.span_id) parentById.set(s.span_id, s.parent_span_id);
	}
	return spans.map((s) => {
		let depth = 0;
		let cur = s.parent_span_id;
		const seen = new Set<string>();
		while (cur && !seen.has(cur) && depth < 16) {
			seen.add(cur);
			depth++;
			cur = parentById.get(cur) ?? null;
		}
		return { ...s, depth };
	});
}

/**
 * Exports run spans in Chrome Trace Event Format (`ph: "X"` complete events with microsecond
 * `ts` and `dur`) — drop directly into `https://ui.perfetto.dev` for zoomable flame graphs.
 */
export function buildPerfettoChromeTrace(
	runId: string,
	spans: TraceSpanRecord[],
): {
	displayTimeUnit: "ms";
	metadata: { run_id: string; span_count: number };
	traceEvents: {
		name: string;
		cat: string;
		ph: "X";
		ts: number;
		dur: number;
		pid: number;
		tid: number;
		args: Record<string, unknown>;
	}[];
} {
	const traceEvents = spans.map((s) => ({
		name: s.label || s.kind,
		cat: s.category,
		ph: "X" as const,
		ts: Math.max(0, Math.round(s.start_offset_us)),
		dur: Math.max(1, Math.round(s.duration_us)),
		pid: 1,
		tid: s.depth + 1,
		args: {
			span_id: s.span_id,
			parent_span_id: s.parent_span_id,
			trace_id: s.trace_id,
			kind: s.kind,
			...s.payload,
		},
	}));
	return {
		displayTimeUnit: "ms",
		metadata: { run_id: runId, span_count: traceEvents.length },
		traceEvents,
	};
}
