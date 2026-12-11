import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Envelope } from "@vascular/contracts";

export const VASCULAR_OTEL_SCHEMA_URL = "https://vascular.dev/schemas/otel/1.0.0";

export interface OtlpAnyValue {
	stringValue?: string;
	intValue?: string;
	doubleValue?: number;
	boolValue?: boolean;
}

export interface OtlpKeyValue {
	key: string;
	value: OtlpAnyValue;
}

export interface OtlpLogRecord {
	timeUnixNano: string;
	severityNumber: number;
	severityText: string;
	eventName: string;
	body: OtlpAnyValue;
	traceId?: string;
	spanId?: string;
	attributes: OtlpKeyValue[];
}

export interface OtlpSpan {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	kind: number;
	startTimeUnixNano: string;
	endTimeUnixNano: string;
	attributes: OtlpKeyValue[];
	status: { code: number; message?: string };
}

export interface OtlpResourceLogs {
	resource: { attributes: OtlpKeyValue[] };
	scopeLogs: {
		scope: { name: string; version: string };
		logRecords: OtlpLogRecord[];
	}[];
	schemaUrl: string;
}

export interface OtlpResourceSpans {
	resource: { attributes: OtlpKeyValue[] };
	scopeSpans: {
		scope: { name: string; version: string };
		spans: OtlpSpan[];
	}[];
	schemaUrl: string;
}

export interface OtlpExportLine {
	resourceLogs: OtlpResourceLogs[];
	resourceSpans?: OtlpResourceSpans[];
}

export interface OtlpRedactOptions {
	redact?: boolean;
	extraCanaryPatterns?: RegExp[];
}

const SECRET_KEY_RE =
	/(api[_-]?key|token|secret|password|passwd|authorization|credential|private[_-]?key|cookie|bearer)/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
	/\bsk-[A-Za-z0-9_-]{12,}\b/g,
	/\bAIza[0-9A-Za-z_-]{20,}\b/g,
	/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
	/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
	/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
	/\b(?:VASCULAR_)?CANARY_[A-Za-z0-9_-]{4,}\b/g,
];

/**
 * Scrubs API keys, Bearer tokens, PEM blocks, secret-named keys, and Vascular canary tokens
 * before any Pulse payload is exported to an external OTel backend or file.
 */
export function redactOtlpValue(
	value: unknown,
	opts?: { extraCanaryPatterns?: RegExp[]; stats?: { redactedCount: number } },
): unknown {
	const patterns = opts?.extraCanaryPatterns
		? [...SECRET_VALUE_PATTERNS, ...opts.extraCanaryPatterns]
		: SECRET_VALUE_PATTERNS;

	if (typeof value === "string") {
		let out = value;
		for (const re of patterns) {
			const next = out.replace(re, "[REDACTED]");
			if (next !== out) {
				if (opts?.stats) opts.stats.redactedCount++;
				out = next;
			}
		}
		return out;
	}
	if (Array.isArray(value)) {
		return value.map((item) => redactOtlpValue(item, opts));
	}
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			if (SECRET_KEY_RE.test(k)) {
				if (opts?.stats) opts.stats.redactedCount++;
				out[k] = "[REDACTED]";
			} else {
				out[k] = redactOtlpValue(v, opts);
			}
		}
		return out;
	}
	return value;
}

export function normalizeW3cTraceId(raw: string | null | undefined): string | undefined {
	if (!raw) return undefined;
	if (/^[0-9a-f]{32}$/i.test(raw)) return raw.toLowerCase();
	return createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 32);
}

export function normalizeW3cSpanId(raw: string | null | undefined): string | undefined {
	if (!raw) return undefined;
	if (/^[0-9a-f]{16}$/i.test(raw)) return raw.toLowerCase();
	return createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 16);
}

export function formatTraceparent(traceId: string, spanId: string, sampled = true): string {
	const t = normalizeW3cTraceId(traceId) ?? "0".repeat(32);
	const s = normalizeW3cSpanId(spanId) ?? "0".repeat(16);
	return `00-${t}-${s}-${sampled ? "01" : "00"}`;
}

export function parseTraceparent(
	header: string,
): { version: string; traceId: string; spanId: string; sampled: boolean } | null {
	const m = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i.exec(header.trim());
	if (!m) return null;
	return {
		version: m[1]!.toLowerCase(),
		traceId: m[2]!.toLowerCase(),
		spanId: m[3]!.toLowerCase(),
		sampled: (Number.parseInt(m[4]!, 16) & 1) === 1,
	};
}

function toAnyValue(val: unknown): OtlpAnyValue {
	if (typeof val === "boolean") return { boolValue: val };
	if (typeof val === "number") {
		return Number.isInteger(val) ? { intValue: String(val) } : { doubleValue: val };
	}
	if (typeof val === "string") return { stringValue: val };
	return { stringValue: JSON.stringify(val) };
}

function fromAnyValue(val: OtlpAnyValue | undefined): unknown {
	if (!val) return undefined;
	if (val.boolValue !== undefined) return val.boolValue;
	if (val.doubleValue !== undefined) return val.doubleValue;
	if (val.intValue !== undefined) return Number(val.intValue);
	return val.stringValue;
}

function isoToUnixNano(iso: string): string {
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return "0";
	return (BigInt(ms) * 1_000_000n).toString();
}

function unixNanoToIso(ns: string): string {
	try {
		const ms = Number(BigInt(ns) / 1_000_000n);
		return new Date(ms).toISOString();
	} catch {
		return new Date(0).toISOString();
	}
}

function severityForEnvelope(env: Envelope): { severityNumber: number; severityText: string } {
	const payload = (env.payload ?? {}) as Record<string, unknown>;
	const rawSev = typeof payload.severity === "string" ? payload.severity.toUpperCase() : null;
	if (rawSev === "ERROR" || env.kind.endsWith(".failed") || env.kind.endsWith(".rejected")) {
		return { severityNumber: 17, severityText: "ERROR" };
	}
	if (rawSev === "WARN" || env.kind.includes("warn") || env.kind.includes("canary")) {
		return { severityNumber: 13, severityText: "WARN" };
	}
	if (rawSev === "DEBUG") {
		return { severityNumber: 5, severityText: "DEBUG" };
	}
	return { severityNumber: 9, severityText: "INFO" };
}

/**
 * Losslessly maps a canonical Pulse envelope to an OTLP ResourceLogs record
 * (and optional derived OTLP Span when `duration_us` / `duration_ms` is present).
 * Redacts secrets and canary tokens by default (`redact: true`).
 */
export function pulseEnvelopeToOtlp(
	env: Envelope,
	opts?: OtlpRedactOptions & { stats?: { redactedCount: number } },
): OtlpExportLine {
	const shouldRedact = opts?.redact ?? true;
	const safePayload = shouldRedact
		? (redactOtlpValue(env.payload ?? {}, {
				extraCanaryPatterns: opts?.extraCanaryPatterns,
				stats: opts?.stats,
			}) as Record<string, unknown>)
		: ((env.payload ?? {}) as Record<string, unknown>);

	const resourceAttrs: OtlpKeyValue[] = [
		{ key: "service.name", value: { stringValue: env.source } },
		{ key: "vascular.schema_url", value: { stringValue: VASCULAR_OTEL_SCHEMA_URL } },
	];
	if (env.project) resourceAttrs.push({ key: "vascular.project", value: { stringValue: env.project } });
	if (env.vascular_commit) resourceAttrs.push({ key: "vascular.commit", value: { stringValue: env.vascular_commit } });
	if (env.manifest_hash) resourceAttrs.push({ key: "vascular.manifest_hash", value: { stringValue: env.manifest_hash } });

	const logAttrs: OtlpKeyValue[] = [];
	if (env.id) logAttrs.push({ key: "vascular.event_id", value: { stringValue: env.id } });
	if (env.run_id) logAttrs.push({ key: "vascular.run_id", value: { stringValue: env.run_id } });
	if (env.parent_span_id) logAttrs.push({ key: "vascular.parent_span_id", value: { stringValue: env.parent_span_id } });
	if (typeof env.duration_ms === "number") {
		logAttrs.push({ key: "vascular.duration_ms", value: toAnyValue(env.duration_ms) });
	}
	logAttrs.push({ key: "vascular.payload_json", value: { stringValue: JSON.stringify(safePayload) } });
	for (const [k, v] of Object.entries(safePayload)) {
		if (v !== undefined && v !== null) {
			logAttrs.push({ key: `payload.${k}`, value: toAnyValue(v) });
		}
	}

	const traceId = normalizeW3cTraceId(env.trace_id ?? env.run_id);
	const spanId = normalizeW3cSpanId(env.span_id);
	const parentSpanId = normalizeW3cSpanId(env.parent_span_id);
	const timeUnixNano = isoToUnixNano(env.ts);
	const sev = severityForEnvelope(env);

	const logRecord: OtlpLogRecord = {
		timeUnixNano,
		severityNumber: sev.severityNumber,
		severityText: sev.severityText,
		eventName: env.kind,
		body: { stringValue: env.kind },
		...(traceId ? { traceId } : {}),
		...(spanId ? { spanId } : {}),
		attributes: logAttrs,
	};

	const line: OtlpExportLine = {
		resourceLogs: [
			{
				resource: { attributes: resourceAttrs },
				scopeLogs: [
					{
						scope: { name: "vascular.pulse", version: "1.0.0" },
						logRecords: [logRecord],
					},
				],
				schemaUrl: VASCULAR_OTEL_SCHEMA_URL,
			},
		],
	};

	const durationUs =
		typeof safePayload.duration_us === "number"
			? safePayload.duration_us
			: typeof env.duration_ms === "number"
				? Math.round(env.duration_ms * 1000)
				: null;

	if (durationUs !== null && traceId && spanId) {
		const endNs = BigInt(timeUnixNano);
		const durNs = BigInt(Math.max(1, Math.round(durationUs))) * 1_000n;
		const startNs = endNs > durNs ? endNs - durNs : 0n;
		line.resourceSpans = [
			{
				resource: { attributes: resourceAttrs },
				scopeSpans: [
					{
						scope: { name: "vascular.pulse", version: "1.0.0" },
						spans: [
							{
								traceId,
								spanId,
								...(parentSpanId ? { parentSpanId } : {}),
								name: env.kind,
								kind: 1,
								startTimeUnixNano: startNs.toString(),
								endTimeUnixNano: endNs.toString(),
								attributes: logAttrs,
								status: { code: sev.severityNumber >= 17 ? 2 : 1 },
							},
						],
					},
				],
				schemaUrl: VASCULAR_OTEL_SCHEMA_URL,
			},
		];
	}

	return line;
}

/**
 * Inverse mapper: converts an OTLP ResourceLogs entry back into canonical Pulse envelopes
 * (used for golden round-trip conformance tests and ingesting vendor CLI OTel output).
 */
export function otlpToPulseEnvelopes(line: OtlpExportLine): Envelope[] {
	const out: Envelope[] = [];
	for (const rl of line.resourceLogs ?? []) {
		const rMap = new Map<string, unknown>();
		for (const kv of rl.resource.attributes ?? []) {
			rMap.set(kv.key, fromAnyValue(kv.value));
		}
		const source = String(rMap.get("service.name") ?? "otel");
		const project = typeof rMap.get("vascular.project") === "string" ? String(rMap.get("vascular.project")) : undefined;
		const vascularCommit =
			typeof rMap.get("vascular.commit") === "string" ? String(rMap.get("vascular.commit")) : undefined;
		const manifestHash =
			typeof rMap.get("vascular.manifest_hash") === "string" ? String(rMap.get("vascular.manifest_hash")) : undefined;

		for (const sl of rl.scopeLogs ?? []) {
			for (const lr of sl.logRecords ?? []) {
				const aMap = new Map<string, unknown>();
				for (const kv of lr.attributes ?? []) {
					aMap.set(kv.key, fromAnyValue(kv.value));
				}

				let payload: Record<string, unknown> = {};
				const rawPayloadJson = aMap.get("vascular.payload_json");
				if (typeof rawPayloadJson === "string") {
					try {
						payload = JSON.parse(rawPayloadJson) as Record<string, unknown>;
					} catch {
						payload = {};
					}
				} else {
					for (const [k, v] of aMap.entries()) {
						if (k.startsWith("payload.")) {
							payload[k.slice("payload.".length)] = v;
						} else if (!k.startsWith("vascular.")) {
							payload[k] = v;
						}
					}
				}

				const env: Envelope = {
					ts: unixNanoToIso(lr.timeUnixNano),
					source,
					kind: lr.eventName || String(fromAnyValue(lr.body) ?? "otel.log"),
					...(typeof aMap.get("vascular.event_id") === "string"
						? { id: String(aMap.get("vascular.event_id")) }
						: {}),
					...(project ? { project } : {}),
					...(typeof aMap.get("vascular.run_id") === "string"
						? { run_id: String(aMap.get("vascular.run_id")) }
						: {}),
					...(lr.traceId ? { trace_id: lr.traceId } : {}),
					...(lr.spanId ? { span_id: lr.spanId } : {}),
					...(typeof aMap.get("vascular.parent_span_id") === "string"
						? { parent_span_id: String(aMap.get("vascular.parent_span_id")) }
						: {}),
					...(typeof aMap.get("vascular.duration_ms") === "number"
						? { duration_ms: Number(aMap.get("vascular.duration_ms")) }
						: {}),
					...(manifestHash ? { manifest_hash: manifestHash } : {}),
					...(vascularCommit ? { vascular_commit: vascularCommit } : {}),
					payload,
				};
				out.push(env);
			}
		}
	}
	return out;
}

/**
 * Exports canonical Pulse envelopes to OTLP JSONL (`otlpjsonfile` compatible) with
 * mandatory secret + canary redaction enabled by default.
 */
export function exportPulseEventsToOtlpJsonl(
	events: Envelope[],
	outPath: string,
	opts?: OtlpRedactOptions,
): { exportedCount: number; spanCount: number; redactedCount: number } {
	const stats = { redactedCount: 0 };
	const lines: string[] = [];
	let spanCount = 0;
	for (const ev of events) {
		const mapped = pulseEnvelopeToOtlp(ev, { ...opts, stats });
		if (mapped.resourceSpans) spanCount += mapped.resourceSpans.length;
		lines.push(JSON.stringify(mapped));
	}
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, lines.length > 0 ? `${lines.join("\n")}\n` : "", "utf8");
	return { exportedCount: events.length, spanCount, redactedCount: stats.redactedCount };
}
