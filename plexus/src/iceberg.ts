import { execFileSync } from "node:child_process";
import { createHash, randomUUID, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Envelope } from "@vascular/contracts";
import { assertSchemaName, type ProjectChainHead, type PulseClient } from "./pulse.ts";
import { writeSignedCheckpoint } from "./pulse-worm.ts";

export interface ColdPulseEventRow {
	id: number;
	event_key: string;
	ts: string;
	ingested_at: string;
	source: string;
	kind: string;
	project: string | null;
	run_id: string | null;
	trace_id: string | null;
	span_id: string | null;
	parent_span_id: string | null;
	duration_us: number | null;
	manifest_hash: string | null;
	vascular_commit: string | null;
	prev_hash: string;
	event_hash: string;
	seat_id: string | null;
	model: string | null;
	tokens_in: number | null;
	tokens_out: number | null;
	cost_usd: number | null;
	envelope: Envelope;
}

export interface IcebergManifestEntry {
	data_file_path: string;
	file_format: "PARQUET" | "NDJSON";
	partition: { day: string; project: string };
	record_count: number;
	min_id: number;
	max_id: number;
	min_ts: string;
	max_ts: string;
	sha256: string;
}

export interface IcebergSnapshot {
	"snapshot-id": string;
	"sequence-number": number;
	"timestamp-ms": number;
	"manifest-list": string;
	summary: Record<string, string>;
}

export interface IcebergTableMetadata {
	"format-version": 2;
	"table-uuid": string;
	location: string;
	"last-sequence-number": number;
	"last-updated-ms": number;
	"current-snapshot-id": string | null;
	"partition-specs": { "spec-id": number; fields: { name: string; transform: string; "source-id": number }[] }[];
	snapshots: IcebergSnapshot[];
}

function sha256File(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

function atomicWrite(filePath: string, content: string): void {
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, filePath);
}

function tryConvertToParquetWithDuckDb(ndjsonPath: string, parquetPath: string): boolean {
	try {
		execFileSync(
			"duckdb",
			[
				"-c",
				`COPY (SELECT * FROM read_json_auto('${ndjsonPath.replace(/'/g, "''")}')) TO '${parquetPath.replace(/'/g, "''")}' (FORMAT PARQUET, COMPRESSION ZSTD);`,
			],
			{ stdio: "ignore", timeout: 15_000 },
		);
		return existsSync(parquetPath);
	} catch {
		return false;
	}
}

/**
 * Local Iceberg v2 table store (zero AWS dependency; compatible with local disk or S3/MinIO sync).
 * Automatically writes ZSTD Parquet via out-of-process DuckDB CLI when installed,
 * and falls back cleanly to canonical NDJSON data files when DuckDB is absent.
 */
export class LocalIcebergWarehouse {
	readonly #tableDir: string;
	readonly #metadataDir: string;
	readonly #dataDir: string;

	constructor(opts: { warehouseRoot: string; namespace?: string; table?: string }) {
		const ns = assertSchemaName(opts.namespace ?? "pulse");
		const tbl = assertSchemaName(opts.table ?? "events");
		this.#tableDir = join(opts.warehouseRoot, ns, tbl);
		this.#metadataDir = join(this.#tableDir, "metadata");
		this.#dataDir = join(this.#tableDir, "data");
	}

	get tableLocation(): string {
		return this.#tableDir;
	}

	#versionHintPath(): string {
		return join(this.#metadataDir, "version-hint.text");
	}

	readCurrentMetadata(): IcebergTableMetadata | null {
		const hintPath = this.#versionHintPath();
		if (!existsSync(hintPath)) return null;
		const version = Number(readFileSync(hintPath, "utf8").trim());
		if (!Number.isFinite(version) || version < 1) return null;
		const metaPath = join(this.#metadataDir, `v${version}.metadata.json`);
		if (!existsSync(metaPath)) return null;
		return JSON.parse(readFileSync(metaPath, "utf8")) as IcebergTableMetadata;
	}

	commitPartitionRows(opts: {
		partitionName: string;
		rows: ColdPulseEventRow[];
		extraSummary?: Record<string, string>;
	}): { snapshot: IcebergSnapshot; entries: IcebergManifestEntry[]; metadataPath: string } {
		mkdirSync(this.#metadataDir, { recursive: true });
		mkdirSync(this.#dataDir, { recursive: true });

		const prev = this.readCurrentMetadata();
		const nextSeq = (prev?.["last-sequence-number"] ?? 0) + 1;
		const snapshotId = `${Date.now()}${String(nextSeq).padStart(4, "0")}`;

		// Group rows by Iceberg partition spec: (day(ts), project)
		const buckets = new Map<string, ColdPulseEventRow[]>();
		for (const row of opts.rows) {
			const day = row.ts.slice(0, 10);
			const proj = row.project ?? "__global__";
			const key = `${day}|${proj}`;
			const list = buckets.get(key);
			if (list) list.push(row);
			else buckets.set(key, [row]);
		}

		const entries: IcebergManifestEntry[] = [];
		for (const [bucketKey, bucketRows] of buckets.entries()) {
			const [day, proj] = bucketKey.split("|") as [string, string];
			const safeProj = proj.replace(/[^a-zA-Z0-9_-]/g, "_");
			const partDir = join(this.#dataDir, `day=${day}`, `project=${safeProj}`);
			mkdirSync(partDir, { recursive: true });

			const baseFile = `${opts.partitionName}-${snapshotId}`;
			const ndjsonPath = join(partDir, `${baseFile}.ndjson`);
			const content = `${bucketRows.map((r) => JSON.stringify(r)).join("\n")}\n`;
			atomicWrite(ndjsonPath, content);

			const parquetPath = join(partDir, `${baseFile}.parquet`);
			const hasParquet = tryConvertToParquetWithDuckDb(ndjsonPath, parquetPath);

			let minId = Number.POSITIVE_INFINITY;
			let maxId = 0;
			let minTs = bucketRows[0]!.ts;
			let maxTs = bucketRows[0]!.ts;
			for (const r of bucketRows) {
				if (r.id < minId) minId = r.id;
				if (r.id > maxId) maxId = r.id;
				if (r.ts < minTs) minTs = r.ts;
				if (r.ts > maxTs) maxTs = r.ts;
			}

			entries.push({
				data_file_path: hasParquet ? parquetPath : ndjsonPath,
				file_format: hasParquet ? "PARQUET" : "NDJSON",
				partition: { day, project: proj },
				record_count: bucketRows.length,
				min_id: minId,
				max_id: maxId,
				min_ts: minTs,
				max_ts: maxTs,
				sha256: sha256File(content),
			});
		}

		const manifestListPath = join(this.#metadataDir, `snap-${snapshotId}-manifest-list.json`);
		atomicWrite(manifestListPath, JSON.stringify({ snapshot_id: snapshotId, entries }, null, 2));

		const snapshot: IcebergSnapshot = {
			"snapshot-id": snapshotId,
			"sequence-number": nextSeq,
			"timestamp-ms": Date.now(),
			"manifest-list": manifestListPath,
			summary: {
				operation: "append",
				"added-data-files": String(entries.length),
				"added-records": String(opts.rows.length),
				"vascular.partition": opts.partitionName,
				...(opts.extraSummary ?? {}),
			},
		};

		const nextMeta: IcebergTableMetadata = {
			"format-version": 2,
			"table-uuid": prev?.["table-uuid"] ?? randomUUID(),
			location: this.#tableDir,
			"last-sequence-number": nextSeq,
			"last-updated-ms": Date.now(),
			"current-snapshot-id": snapshotId,
			"partition-specs": [
				{
					"spec-id": 0,
					fields: [
						{ name: "ts_day", transform: "day", "source-id": 3 },
						{ name: "project", transform: "identity", "source-id": 7 },
					],
				},
			],
			snapshots: [...(prev?.snapshots ?? []), snapshot],
		};

		const metadataPath = join(this.#metadataDir, `v${nextSeq}.metadata.json`);
		atomicWrite(metadataPath, JSON.stringify(nextMeta, null, 2));
		atomicWrite(this.#versionHintPath(), `${nextSeq}\n`);

		return { snapshot, entries, metadataPath };
	}

	/**
	 * Reads cold rows across all committed Iceberg snapshots with partition pruning on
	 * `project`, `fromTs`, and `asOfTs` (leak-free historical eval support).
	 */
	queryColdRows(opts?: {
		project?: string;
		fromTs?: string;
		asOfTs?: string;
		kind?: string;
	}): { rows: ColdPulseEventRow[]; snapshotsScanned: number; filesScanned: number } {
		const meta = this.readCurrentMetadata();
		if (!meta) return { rows: [], snapshotsScanned: 0, filesScanned: 0 };

		const rows: ColdPulseEventRow[] = [];
		let filesScanned = 0;
		const fromMs = opts?.fromTs ? Date.parse(opts.fromTs) : null;
		const asOfMs = opts?.asOfTs ? Date.parse(opts.asOfTs) : null;

		for (const snap of meta.snapshots) {
			if (!existsSync(snap["manifest-list"])) continue;
			const manifest = JSON.parse(readFileSync(snap["manifest-list"], "utf8")) as {
				entries: IcebergManifestEntry[];
			};
			for (const entry of manifest.entries) {
				if (opts?.project && entry.partition.project !== opts.project) continue;
				if (fromMs !== null && Date.parse(entry.max_ts) < fromMs) continue;
				if (asOfMs !== null && Date.parse(entry.min_ts) > asOfMs) continue;

				// Prefer NDJSON sibling if present for pure-Node zero-dep reads; otherwise use DuckDB CLI
				const ndjsonPath = entry.data_file_path.replace(/\.parquet$/, ".ndjson");
				let parsedRows: ColdPulseEventRow[] = [];
				if (existsSync(ndjsonPath)) {
					filesScanned++;
					const raw = readFileSync(ndjsonPath, "utf8").trim();
					if (raw.length > 0) {
						parsedRows = raw.split("\n").map((l) => JSON.parse(l) as ColdPulseEventRow);
					}
				} else if (existsSync(entry.data_file_path) && entry.file_format === "PARQUET") {
					filesScanned++;
					const jsonOut = execFileSync(
						"duckdb",
						[
							"-json",
							"-c",
							`SELECT * FROM read_parquet('${entry.data_file_path.replace(/'/g, "''")}')`,
						],
						{ encoding: "utf8", timeout: 15_000 },
					);
					parsedRows = JSON.parse(jsonOut) as ColdPulseEventRow[];
				}

				for (const r of parsedRows) {
					const rMs = Date.parse(r.ts);
					if (fromMs !== null && rMs < fromMs) continue;
					if (asOfMs !== null && rMs > asOfMs) continue;
					if (opts?.kind && r.kind !== opts.kind) continue;
					rows.push(r);
				}
			}
		}

		rows.sort((a, b) => a.id - b.id);
		return { rows, snapshotsScanned: meta.snapshots.length, filesScanned };
	}
}

function promoteEventRow(r: {
	id: string;
	event_key: string;
	ts: string;
	ingested_at: string;
	source: string;
	kind: string;
	project: string | null;
	run_id: string | null;
	trace_id: string | null;
	span_id: string | null;
	parent_span_id: string | null;
	duration_us: string | null;
	manifest_hash: string | null;
	vascular_commit: string | null;
	prev_hash: string;
	event_hash: string;
	envelope: Envelope;
}): ColdPulseEventRow {
	const p = (r.envelope.payload ?? {}) as Record<string, unknown>;
	return {
		id: Number(r.id),
		event_key: r.event_key,
		ts: r.ts,
		ingested_at: r.ingested_at,
		source: r.source,
		kind: r.kind,
		project: r.project,
		run_id: r.run_id,
		trace_id: r.trace_id,
		span_id: r.span_id,
		parent_span_id: r.parent_span_id,
		duration_us: r.duration_us !== null ? Number(r.duration_us) : null,
		manifest_hash: r.manifest_hash,
		vascular_commit: r.vascular_commit,
		prev_hash: r.prev_hash,
		event_hash: r.event_hash,
		seat_id: typeof p.seat_id === "string" ? p.seat_id : null,
		model: typeof p.model === "string" ? p.model : null,
		tokens_in: typeof p.tokens_in === "number" ? p.tokens_in : null,
		tokens_out: typeof p.tokens_out === "number" ? p.tokens_out : null,
		cost_usd: typeof p.cost_usd === "number" ? p.cost_usd : null,
		envelope: r.envelope,
	};
}

/**
 * End-to-end idempotent cold partition archiver:
 * 1. Verifies the live hash chain (and optionally seals an Ed25519 WORM checkpoint)
 * 2. Exports promoted-column rows from `partitionName` into the local Iceberg v2 warehouse
 * 3. Records the archive in `pulse.archived_partitions` (enabling crash-safe hot/cold dedup)
 * 4. Optionally detaches & drops the partition from Postgres
 */
export async function archiveColdPartition(opts: {
	pulse: PulseClient;
	warehouse: LocalIcebergWarehouse;
	partitionName: string;
	wormPrivateKey?: KeyObject;
	wormArchivePath?: string;
	detach?: boolean;
	forceDetach?: boolean;
	dropAfterDetach?: boolean;
	graceWindowHours?: number;
}): Promise<{
	status: "archived" | "already_archived" | "empty";
	rowCount: number;
	snapshotId: string | null;
	detached: boolean;
}> {
	const pool = opts.pulse.pool;
	if (!pool) throw new Error("postgres unavailable");
	const s = opts.pulse.schema;
	const part = assertSchemaName(opts.partitionName);

	// Idempotency check
	const existing = await pool.query<{ iceberg_snapshot_id: string | null; row_count: string; detached_at: string | null }>(
		`SELECT iceberg_snapshot_id, row_count::text, detached_at::text
		 FROM "${s}".archived_partitions WHERE partition_name = $1`,
		[part],
	);
	if (existing.rows.length > 0) {
		let detached = existing.rows[0]!.detached_at !== null;
		if (opts.detach && !detached) {
			const d = await opts.pulse.detachEventsPartition(part, {
				force: opts.forceDetach,
				dropAfterDetach: opts.dropAfterDetach,
				graceWindowHours: opts.graceWindowHours,
			});
			detached = d.detached;
		}
		return {
			status: "already_archived",
			rowCount: Number(existing.rows[0]!.row_count),
			snapshotId: existing.rows[0]!.iceberg_snapshot_id,
			detached,
		};
	}

	// Verify hash chain before exporting
	const verify = await opts.pulse.verifyHashChain();
	if (!verify.ok) {
		throw new Error(`refusing to archive tampered partition ${part}: ${verify.reason}`);
	}

	let wormSig: string | undefined;
	if (opts.wormPrivateKey && opts.wormArchivePath) {
		const cp = await writeSignedCheckpoint({
			pulse: opts.pulse,
			privateKey: opts.wormPrivateKey,
			archivePath: opts.wormArchivePath,
			sealReadOnly: true,
		});
		wormSig = cp.signature;
	}

	const res = await pool.query<{
		id: string;
		event_key: string;
		ts: string;
		ingested_at: string;
		source: string;
		kind: string;
		project: string | null;
		run_id: string | null;
		trace_id: string | null;
		span_id: string | null;
		parent_span_id: string | null;
		duration_us: string | null;
		manifest_hash: string | null;
		vascular_commit: string | null;
		prev_hash: string;
		event_hash: string;
		envelope: Envelope;
	}>(
		`SELECT id::text, event_key, ts::text, ingested_at::text, source, kind, project, run_id,
		        trace_id, span_id, parent_span_id, duration_us::text, manifest_hash, vascular_commit,
		        prev_hash, event_hash, envelope
		 FROM "${s}"."${part}"
		 ORDER BY id ASC`,
	);

	if (res.rows.length === 0) {
		return { status: "empty", rowCount: 0, snapshotId: null, detached: false };
	}

	const rows = res.rows.map(promoteEventRow);
	const minId = rows[0]!.id;
	const maxId = rows.at(-1)!.id;
	const startTs = rows[0]!.ts;
	const endTs = rows.at(-1)!.ts;

	const projectHeads: Record<string, ProjectChainHead> = {};
	for (const r of rows) {
		const key = r.project ?? "__global__";
		projectHeads[key] = { max_id: r.id, event_hash: r.event_hash };
	}

	const committed = opts.warehouse.commitPartitionRows({
		partitionName: part,
		rows,
		extraSummary: {
			"vascular.min_id": String(minId),
			"vascular.max_id": String(maxId),
			...(wormSig ? { "vascular.worm_signature": wormSig } : {}),
		},
	});

	await pool.query(
		`INSERT INTO "${s}".archived_partitions
		 (partition_name, min_id, max_id, start_ts, end_ts, row_count, project_heads, iceberg_snapshot_id, archive_uri)
		 VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, $6, $7::jsonb, $8, $9)
		 ON CONFLICT (partition_name) DO NOTHING`,
		[
			part,
			minId,
			maxId,
			startTs,
			endTs,
			rows.length,
			JSON.stringify(projectHeads),
			committed.snapshot["snapshot-id"],
			opts.warehouse.tableLocation,
		],
	);

	let detached = false;
	if (opts.detach) {
		const d = await opts.pulse.detachEventsPartition(part, {
			force: opts.forceDetach,
			dropAfterDetach: opts.dropAfterDetach,
			graceWindowHours: opts.graceWindowHours,
		});
		detached = d.detached;
	}

	return {
		status: "archived",
		rowCount: rows.length,
		snapshotId: committed.snapshot["snapshot-id"],
		detached,
	};
}

/**
 * Crash-safe unified Hot (Postgres) + Cold (Iceberg) query:
 * Deduplicates by `id` across `archived_partitions` so even if a crash occurred between
 * Iceberg commit and Postgres `DETACH PARTITION`, zero rows are ever double-counted.
 */
export async function queryUnifiedPulseEvents(opts: {
	pulse: PulseClient;
	warehouse: LocalIcebergWarehouse;
	project?: string;
	fromTs?: string;
	asOfTs?: string;
	kind?: string;
}): Promise<{
	rows: ColdPulseEventRow[];
	stats: { hotRows: number; coldRows: number; dedupedHotRows: number; snapshotsScanned: number };
}> {
	const pool = opts.pulse.pool;
	if (!pool) throw new Error("postgres unavailable");
	const s = opts.pulse.schema;

	const cold = opts.warehouse.queryColdRows({
		project: opts.project,
		fromTs: opts.fromTs,
		asOfTs: opts.asOfTs,
		kind: opts.kind,
	});
	const coldIds = new Set(cold.rows.map((r) => r.id));

	const where: string[] = [];
	const params: unknown[] = [];
	if (opts.project) {
		params.push(opts.project);
		where.push(`project = $${params.length}`);
	}
	if (opts.fromTs) {
		params.push(opts.fromTs);
		where.push(`ts >= $${params.length}::timestamptz`);
	}
	if (opts.asOfTs) {
		params.push(opts.asOfTs);
		where.push(`ts <= $${params.length}::timestamptz`);
	}
	if (opts.kind) {
		params.push(opts.kind);
		where.push(`kind = $${params.length}`);
	}
	const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

	const hotRes = await pool.query<{
		id: string;
		event_key: string;
		ts: string;
		ingested_at: string;
		source: string;
		kind: string;
		project: string | null;
		run_id: string | null;
		trace_id: string | null;
		span_id: string | null;
		parent_span_id: string | null;
		duration_us: string | null;
		manifest_hash: string | null;
		vascular_commit: string | null;
		prev_hash: string;
		event_hash: string;
		envelope: Envelope;
	}>(
		`SELECT id::text, event_key, ts::text, ingested_at::text, source, kind, project, run_id,
		        trace_id, span_id, parent_span_id, duration_us::text, manifest_hash, vascular_commit,
		        prev_hash, event_hash, envelope
		 FROM "${s}".events
		 ${whereSql}
		 ORDER BY id ASC`,
		params,
	);

	let dedupedHotRows = 0;
	const hotOnly: ColdPulseEventRow[] = [];
	for (const r of hotRes.rows) {
		const promoted = promoteEventRow(r);
		if (coldIds.has(promoted.id)) {
			dedupedHotRows++;
			continue;
		}
		hotOnly.push(promoted);
	}

	const combined = [...cold.rows, ...hotOnly].sort((a, b) => a.id - b.id);
	return {
		rows: combined,
		stats: {
			hotRows: hotOnly.length,
			coldRows: cold.rows.length,
			dedupedHotRows,
			snapshotsScanned: cold.snapshotsScanned,
		},
	};
}
