import { createHash } from "node:crypto";
import type pg from "pg";
import { assertSchemaName, type PulseClient } from "./pulse.ts";

export interface ArteriesSourceInput {
	sourceId: string;
	kind: "repo_docs" | "obsidian" | "pulse_episodes" | "research" | "pdf" | "other";
	uri: string;
	trustTier?: number;
	projects?: string[];
}

export interface ArteriesChunkInput {
	rawText: string;
	distilledText?: string | null;
	symbol?: string | null;
	embedding?: number[] | null;
}

export interface ArteriesIngestResult {
	status: "unchanged" | "inserted" | "versioned";
	insertedChunks: number;
	supersededChunks: number;
}

export interface ArteriesSearchOptions {
	projectId?: string;
	crossProject?: boolean;
	query: string;
	queryEmbedding?: number[];
	embedModel?: string;
	asOfTs?: string;
	maxTrustTier?: number;
	limit?: number;
	perSourceCap?: number;
	includeNeighbors?: boolean;
	rrfK?: number;
}

export interface ArteriesSearchHit {
	chunkId: string;
	sourceId: string;
	docKey: string;
	chunkIdx: number;
	path: string;
	symbol: string | null;
	rawText: string;
	distilledText: string | null;
	trustTier: number;
	validFrom: string;
	validTo: string | null;
	rrfScore: number;
	lexicalRank: number | null;
	vectorRank: number | null;
	neighbors?: { chunkIdx: number; rawText: string }[];
}

export interface EpisodeCard {
	runId: string;
	project: string;
	role: string | null;
	status: string;
	summaryText: string;
	rawText: string;
	finishedAt: string;
}

function sha256Hex(input: string): string {
	return createHash("sha256").update(input, "utf8").digest("hex");
}

function cosineSimilarity(a: number[], b: number[]): number {
	const len = Math.min(a.length, b.length);
	if (len === 0) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < len; i++) {
		const av = a[i]!;
		const bv = b[i]!;
		dot += av * bv;
		normA += av * av;
		normB += bv * bv;
	}
	if (normA === 0 || normB === 0) return 0;
	return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function vectorLiteral(vec: number[]): string {
	return `[${vec.map((n) => (Number.isFinite(n) ? n : 0)).join(",")}]`;
}

export function arteriesSchemaDdl(
	schema: string,
	opts?: { usePgVector?: boolean; embeddingDim?: number },
): string {
	const s = assertSchemaName(schema);
	const usePgVector = opts?.usePgVector ?? false;
	const dim = opts?.embeddingDim ?? 384;
	const embeddingCol = usePgVector ? `vector(${dim})` : `DOUBLE PRECISION[]`;
	const vectorIndex = usePgVector
		? `CREATE INDEX IF NOT EXISTS chunks_embedding_hnsw_idx ON "${s}".chunks USING hnsw (embedding vector_cosine_ops);`
		: "";

	return `
CREATE SCHEMA IF NOT EXISTS "${s}";

CREATE TABLE IF NOT EXISTS "${s}".sources (
	source_id TEXT PRIMARY KEY,
	kind TEXT NOT NULL,
	uri TEXT NOT NULL,
	trust_tier INTEGER NOT NULL DEFAULT 1,
	refresh_cursor TEXT,
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS "${s}".project_sources (
	project_id TEXT NOT NULL,
	source_id TEXT NOT NULL REFERENCES "${s}".sources(source_id) ON DELETE CASCADE,
	PRIMARY KEY (project_id, source_id)
);
CREATE INDEX IF NOT EXISTS project_sources_source_idx ON "${s}".project_sources (source_id);

CREATE TABLE IF NOT EXISTS "${s}".chunks (
	chunk_id TEXT PRIMARY KEY,
	source_id TEXT NOT NULL REFERENCES "${s}".sources(source_id) ON DELETE CASCADE,
	doc_key TEXT NOT NULL,
	chunk_idx INTEGER NOT NULL,
	path TEXT NOT NULL,
	symbol TEXT,
	content_hash TEXT NOT NULL,
	raw_text TEXT NOT NULL,
	distilled_text TEXT,
	tsv TSVECTOR GENERATED ALWAYS AS (
		to_tsvector(
			'english',
			coalesce(path, '') || ' ' || coalesce(symbol, '') || ' ' || coalesce(distilled_text, '') || ' ' || raw_text
		)
	) STORED,
	embedding ${embeddingCol},
	embed_model TEXT NOT NULL DEFAULT 'none',
	trust_tier INTEGER NOT NULL DEFAULT 1,
	valid_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	valid_to TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS chunks_tsv_idx ON "${s}".chunks USING GIN (tsv);
CREATE INDEX IF NOT EXISTS chunks_source_doc_active_idx ON "${s}".chunks (source_id, doc_key, valid_to);
CREATE INDEX IF NOT EXISTS chunks_temporal_idx ON "${s}".chunks (source_id, trust_tier, valid_from, valid_to);
${vectorIndex}
`;
}

/**
 * Distills a completed Pulse run + its events into a compact episode card
 * suitable for embedding in Arteries (Cerebras Knowledge pattern).
 */
export function distillRunToEpisodeCard(opts: {
	runId: string;
	project: string;
	role: string | null;
	status: string;
	finishedAt: string;
	tokensIn?: number;
	tokensOut?: number;
	costUsd?: number;
	events: { kind: string; payload?: Record<string, unknown> }[];
}): EpisodeCard {
	const kinds = new Set<string>();
	const notes: string[] = [];
	for (const ev of opts.events) {
		kinds.add(ev.kind);
		const p = ev.payload ?? {};
		if (typeof p.error === "string" && p.error.length > 0) notes.push(`error: ${p.error}`);
		if (typeof p.summary === "string" && p.summary.length > 0) notes.push(`summary: ${p.summary}`);
		if (typeof p.resolution === "string" && p.resolution.length > 0) notes.push(`resolution: ${p.resolution}`);
	}
	const summaryText = [
		`Run ${opts.runId} (${opts.project}, role=${opts.role ?? "unknown"}, status=${opts.status})`,
		`Events: ${[...kinds].slice(0, 12).join(", ")}`,
		notes.length > 0 ? `Notes: ${notes.slice(0, 8).join(" | ")}` : "",
		`Usage: in=${opts.tokensIn ?? 0} out=${opts.tokensOut ?? 0} cost=$${(opts.costUsd ?? 0).toFixed(4)}`,
	]
		.filter(Boolean)
		.join("\n");

	const rawText = JSON.stringify({
		run_id: opts.runId,
		project: opts.project,
		role: opts.role,
		status: opts.status,
		finished_at: opts.finishedAt,
		event_count: opts.events.length,
		event_kinds: [...kinds],
		notes: notes.slice(0, 16),
	});

	return {
		runId: opts.runId,
		project: opts.project,
		role: opts.role,
		status: opts.status,
		summaryText,
		rawText,
		finishedAt: opts.finishedAt,
	};
}

export class ArteriesClient {
	readonly #pool: pg.Pool;
	readonly #schema: string;
	readonly #embeddingDim: number;
	#usePgVector = false;
	#pgVectorVersion: string | null = null;

	constructor(opts: { pool: pg.Pool; schema?: string; embeddingDim?: number }) {
		this.#pool = opts.pool;
		this.#schema = assertSchemaName(opts.schema ?? "arteries");
		this.#embeddingDim = opts.embeddingDim ?? 384;
	}

	get schema(): string {
		return this.#schema;
	}

	get usesPgVector(): boolean {
		return this.#usePgVector;
	}

	async ensureSchema(): Promise<{ usePgVector: boolean; pgVectorVersion: string | null }> {
		const ext = await this.#pool.query<{ extversion: string }>(
			`SELECT extversion FROM pg_extension WHERE extname = 'vector'`,
		);
		this.#usePgVector = ext.rows.length > 0;
		this.#pgVectorVersion = ext.rows[0]?.extversion ?? null;
		await this.#pool.query(
			arteriesSchemaDdl(this.#schema, {
				usePgVector: this.#usePgVector,
				embeddingDim: this.#embeddingDim,
			}),
		);
		return { usePgVector: this.#usePgVector, pgVectorVersion: this.#pgVectorVersion };
	}

	async registerSource(input: ArteriesSourceInput): Promise<void> {
		const s = this.#schema;
		await this.#pool.query(
			`INSERT INTO "${s}".sources (source_id, kind, uri, trust_tier, updated_at)
			 VALUES ($1, $2, $3, $4, NOW())
			 ON CONFLICT (source_id) DO UPDATE SET
				kind = EXCLUDED.kind,
				uri = EXCLUDED.uri,
				trust_tier = EXCLUDED.trust_tier,
				updated_at = NOW()`,
			[input.sourceId, input.kind, input.uri, input.trustTier ?? 1],
		);
		for (const projectId of input.projects ?? []) {
			await this.linkProjectSource(projectId, input.sourceId);
		}
	}

	async linkProjectSource(projectId: string, sourceId: string): Promise<void> {
		await this.#pool.query(
			`INSERT INTO "${this.#schema}".project_sources (project_id, source_id)
			 VALUES ($1, $2)
			 ON CONFLICT DO NOTHING`,
			[projectId, sourceId],
		);
	}

	/**
	 * Bi-temporal, content-hash idempotent ingestion:
	 * - If the active chunks for `(sourceId, docKey)` already match the exact `(chunk_idx, content_hash, embed_model)` set,
	 *   this is a zero-write no-op.
	 * - Otherwise, previous active chunks are soft-expired (`valid_to = validFrom`) and new chunks are inserted with
	 *   `valid_from = validFrom`, preserving leak-free historical `as-of` replay.
	 */
	async ingestDocument(opts: {
		sourceId: string;
		docKey: string;
		path: string;
		chunks: ArteriesChunkInput[];
		embedModel?: string;
		trustTier?: number;
		validFrom?: string;
	}): Promise<ArteriesIngestResult> {
		const s = this.#schema;
		const embedModel = opts.embedModel ?? "none";
		const validFrom = opts.validFrom ?? new Date().toISOString();
		const trustTier = opts.trustTier ?? 1;

		const prepared = opts.chunks.map((c, idx) => {
			const contentHash = sha256Hex(
				`${opts.path}|${c.symbol ?? ""}|${c.distilledText ?? ""}|${c.rawText}|${embedModel}`,
			);
			return { idx, ...c, contentHash };
		});

		const client = await this.#pool.connect();
		try {
			await client.query("BEGIN");
			const existing = await client.query<{
				chunk_idx: number;
				content_hash: string;
				embed_model: string;
			}>(
				`SELECT chunk_idx, content_hash, embed_model
				 FROM "${s}".chunks
				 WHERE source_id = $1 AND doc_key = $2 AND valid_to IS NULL
				 ORDER BY chunk_idx ASC`,
				[opts.sourceId, opts.docKey],
			);

			const isUnchanged =
				existing.rows.length === prepared.length &&
				existing.rows.every(
					(r, i) =>
						r.chunk_idx === prepared[i]!.idx &&
						r.content_hash === prepared[i]!.contentHash &&
						r.embed_model === embedModel,
				);

			if (isUnchanged) {
				await client.query("COMMIT");
				return { status: "unchanged", insertedChunks: 0, supersededChunks: 0 };
			}

			let supersededChunks = 0;
			if (existing.rows.length > 0) {
				const sup = await client.query(
					`UPDATE "${s}".chunks
					 SET valid_to = $3::timestamptz
					 WHERE source_id = $1 AND doc_key = $2 AND valid_to IS NULL`,
					[opts.sourceId, opts.docKey, validFrom],
				);
				supersededChunks = sup.rowCount ?? 0;
			}

			for (const c of prepared) {
				const chunkId = sha256Hex(`${opts.sourceId}|${opts.docKey}|${c.idx}|${c.contentHash}|${validFrom}`).slice(0, 32);
				const embVal =
					c.embedding && c.embedding.length > 0
						? this.#usePgVector
							? vectorLiteral(c.embedding)
							: c.embedding
						: null;
				const embCast = this.#usePgVector ? "$9::vector" : "$9::double precision[]";
				await client.query(
					`INSERT INTO "${s}".chunks (
						chunk_id, source_id, doc_key, chunk_idx, path, symbol,
						content_hash, raw_text, distilled_text, embedding, embed_model,
						trust_tier, valid_from, valid_to
					) VALUES (
						$1, $2, $3, $4, $5, $6,
						$7, $8, $10, ${embCast}, $11,
						$12, $13::timestamptz, NULL
					)`,
					[
						chunkId,
						opts.sourceId,
						opts.docKey,
						c.idx,
						opts.path,
						c.symbol ?? null,
						c.contentHash,
						c.rawText,
						embVal,
						c.distilledText ?? null,
						embedModel,
						trustTier,
						validFrom,
					],
				);
			}

			await client.query("COMMIT");
			return {
				status: supersededChunks > 0 ? "versioned" : "inserted",
				insertedChunks: prepared.length,
				supersededChunks,
			};
		} catch (err) {
			await client.query("ROLLBACK").catch(() => {});
			throw err;
		} finally {
			client.release();
		}
	}

	/**
	 * Soft-deletes a document at `deletedAt` so historical `as-of` queries before `deletedAt`
	 * remain leak-free and reproducible.
	 */
	async softDeleteDocument(opts: {
		sourceId: string;
		docKey: string;
		deletedAt?: string;
	}): Promise<number> {
		const deletedAt = opts.deletedAt ?? new Date().toISOString();
		const res = await this.#pool.query(
			`UPDATE "${this.#schema}".chunks
			 SET valid_to = $3::timestamptz
			 WHERE source_id = $1 AND doc_key = $2 AND valid_to IS NULL`,
			[opts.sourceId, opts.docKey, deletedAt],
		);
		return res.rowCount ?? 0;
	}

	/**
	 * Hybrid retrieval: Exact/Lexical (Postgres FTS + exact identifier boost) fused with
	 * Vector similarity (pgvector HNSW or fallback cosine) via Reciprocal Rank Fusion (RRF),
	 * pre-filtered by project scope, trust tier, and bi-temporal `as_of_ts`.
	 */
	async search(opts: ArteriesSearchOptions): Promise<ArteriesSearchHit[]> {
		const s = this.#schema;
		const limit = opts.limit ?? 10;
		const perSourceCap = opts.perSourceCap ?? 4;
		const rrfK = opts.rrfK ?? 60;
		const maxTrust = opts.maxTrustTier ?? 1;
		const asOfTs = opts.asOfTs ?? new Date().toISOString();
		const candidateLimit = Math.max(limit * 4, 40);

		if (!opts.crossProject && !opts.projectId) {
			throw new Error("arteries.search requires projectId unless crossProject=true");
		}

		const scopeJoin = opts.crossProject
			? ""
			: `JOIN "${s}".project_sources ps ON ps.source_id = c.source_id AND ps.project_id = $1`;
		const baseParams: unknown[] = opts.crossProject ? [asOfTs, maxTrust] : [opts.projectId, asOfTs, maxTrust];
		const asOfIdx = opts.crossProject ? 1 : 2;
		const trustIdx = opts.crossProject ? 2 : 3;
		const temporalWhere = `c.valid_from <= $${asOfIdx}::timestamptz
			AND (c.valid_to IS NULL OR c.valid_to > $${asOfIdx}::timestamptz)
			AND c.trust_tier <= $${trustIdx}`;

		type CandidateRow = {
			chunk_id: string;
			source_id: string;
			doc_key: string;
			chunk_idx: number;
			path: string;
			symbol: string | null;
			raw_text: string;
			distilled_text: string | null;
			trust_tier: number;
			valid_from: string;
			valid_to: string | null;
			lex_score: number;
			embedding: number[] | string | null;
		};

		// 1. Exact + Lexical retrieval
		const qIdx = baseParams.length + 1;
		const limIdx = baseParams.length + 2;
		const lexRes = await this.#pool.query<CandidateRow>(
			`SELECT c.chunk_id, c.source_id, c.doc_key, c.chunk_idx, c.path, c.symbol,
			        c.raw_text, c.distilled_text, c.trust_tier,
			        c.valid_from::text, c.valid_to::text,
			        (
			          ts_rank_cd(c.tsv, plainto_tsquery('english', $${qIdx}))
			          + CASE WHEN c.raw_text ILIKE '%' || $${qIdx} || '%' THEN 0.5 ELSE 0 END
			          + CASE WHEN coalesce(c.symbol, '') ILIKE '%' || $${qIdx} || '%' THEN 0.75 ELSE 0 END
			          + CASE WHEN c.path ILIKE '%' || $${qIdx} || '%' THEN 0.35 ELSE 0 END
			        )::double precision AS lex_score,
			        NULL AS embedding
			 FROM "${s}".chunks c
			 ${scopeJoin}
			 WHERE ${temporalWhere}
			   AND (
			     c.tsv @@ plainto_tsquery('english', $${qIdx})
			     OR c.raw_text ILIKE '%' || $${qIdx} || '%'
			     OR coalesce(c.symbol, '') ILIKE '%' || $${qIdx} || '%'
			     OR c.path ILIKE '%' || $${qIdx} || '%'
			   )
			 ORDER BY lex_score DESC, c.valid_from DESC
			 LIMIT $${limIdx}`,
			[...baseParams, opts.query, candidateLimit],
		);

		const lexicalRanks = new Map<string, number>();
		const byId = new Map<string, CandidateRow>();
		lexRes.rows.forEach((row, i) => {
			lexicalRanks.set(row.chunk_id, i + 1);
			byId.set(row.chunk_id, row);
		});

		// 2. Vector retrieval (if queryEmbedding provided)
		const vectorRanks = new Map<string, number>();
		if (opts.queryEmbedding && opts.queryEmbedding.length > 0) {
			const embedFilter = opts.embedModel ? `AND c.embed_model = $${baseParams.length + 1}` : "";
			const vecParams = opts.embedModel ? [...baseParams, opts.embedModel] : [...baseParams];

			if (this.#usePgVector) {
				const qvIdx = vecParams.length + 1;
				const vLimIdx = vecParams.length + 2;
				const client = await this.#pool.connect();
				try {
					await client.query("BEGIN");
					// Enable iterative scan on pgvector 0.8+ to avoid filtered HNSW recall collapse
					if (this.#pgVectorVersion && Number.parseFloat(this.#pgVectorVersion) >= 0.8) {
						await client.query(`SET LOCAL hnsw.iterative_scan = 'relaxed_order'`);
					}
					const vecRes = await client.query<CandidateRow>(
						`SELECT c.chunk_id, c.source_id, c.doc_key, c.chunk_idx, c.path, c.symbol,
						        c.raw_text, c.distilled_text, c.trust_tier,
						        c.valid_from::text, c.valid_to::text,
						        0::double precision AS lex_score,
						        NULL AS embedding
						 FROM "${s}".chunks c
						 ${scopeJoin}
						 WHERE ${temporalWhere}
						   AND c.embedding IS NOT NULL
						   ${embedFilter}
						 ORDER BY c.embedding <=> $${qvIdx}::vector ASC
						 LIMIT $${vLimIdx}`,
						[...vecParams, vectorLiteral(opts.queryEmbedding), candidateLimit],
					);
					await client.query("COMMIT");
					vecRes.rows.forEach((row, i) => {
						vectorRanks.set(row.chunk_id, i + 1);
						if (!byId.has(row.chunk_id)) byId.set(row.chunk_id, row);
					});
				} finally {
					client.release();
				}
			} else {
				const vecRes = await this.#pool.query<CandidateRow>(
					`SELECT c.chunk_id, c.source_id, c.doc_key, c.chunk_idx, c.path, c.symbol,
					        c.raw_text, c.distilled_text, c.trust_tier,
					        c.valid_from::text, c.valid_to::text,
					        0::double precision AS lex_score,
					        c.embedding
					 FROM "${s}".chunks c
					 ${scopeJoin}
					 WHERE ${temporalWhere}
					   AND c.embedding IS NOT NULL
					   ${embedFilter}`,
					vecParams,
				);
				const scored = vecRes.rows
					.map((row) => ({
						row,
						sim: Array.isArray(row.embedding) ? cosineSimilarity(opts.queryEmbedding!, row.embedding) : 0,
					}))
					.filter((x) => x.sim > 0)
					.sort((a, b) => b.sim - a.sim)
					.slice(0, candidateLimit);
				scored.forEach((x, i) => {
					vectorRanks.set(x.row.chunk_id, i + 1);
					if (!byId.has(x.row.chunk_id)) byId.set(x.row.chunk_id, x.row);
				});
			}
		}

		// 3. Reciprocal Rank Fusion + per-source cap
		const fused: ArteriesSearchHit[] = [];
		for (const [chunkId, row] of byId.entries()) {
			const lRank = lexicalRanks.get(chunkId) ?? null;
			const vRank = vectorRanks.get(chunkId) ?? null;
			const rrfScore =
				(lRank !== null ? 1 / (rrfK + lRank) : 0) + (vRank !== null ? 1 / (rrfK + vRank) : 0);
			fused.push({
				chunkId,
				sourceId: row.source_id,
				docKey: row.doc_key,
				chunkIdx: row.chunk_idx,
				path: row.path,
				symbol: row.symbol,
				rawText: row.raw_text,
				distilledText: row.distilled_text,
				trustTier: row.trust_tier,
				validFrom: row.valid_from,
				validTo: row.valid_to,
				rrfScore,
				lexicalRank: lRank,
				vectorRank: vRank,
			});
		}

		fused.sort((a, b) => b.rrfScore - a.rrfScore);

		const sourceCounts = new Map<string, number>();
		const capped: ArteriesSearchHit[] = [];
		for (const hit of fused) {
			const count = sourceCounts.get(hit.sourceId) ?? 0;
			if (count >= perSourceCap) continue;
			sourceCounts.set(hit.sourceId, count + 1);
			capped.push(hit);
			if (capped.length >= limit) break;
		}

		// 4. Optional neighbor chunk expansion (chunk_idx ± 1 at same asOfTs)
		if (opts.includeNeighbors && capped.length > 0) {
			for (const hit of capped) {
				const nRes = await this.#pool.query<{ chunk_idx: number; raw_text: string }>(
					`SELECT chunk_idx, raw_text
					 FROM "${s}".chunks
					 WHERE source_id = $1 AND doc_key = $2
					   AND chunk_idx IN ($3, $4)
					   AND valid_from <= $5::timestamptz
					   AND (valid_to IS NULL OR valid_to > $5::timestamptz)
					 ORDER BY chunk_idx ASC`,
					[hit.sourceId, hit.docKey, hit.chunkIdx - 1, hit.chunkIdx + 1, asOfTs],
				);
				hit.neighbors = nRes.rows.map((r) => ({ chunkIdx: r.chunk_idx, rawText: r.raw_text }));
			}
		}

		return capped;
	}

	/**
	 * Distills a completed Pulse run into an episode card and ingests it into Arteries
	 * with `validFrom = finishedAt` so `arteries_as_of_ts` evals stay leak-free.
	 */
	async ingestPulseRun(opts: {
		pulse: PulseClient;
		runId: string;
		sourceId?: string;
		embedder?: (text: string) => Promise<number[]> | number[];
		embedModel?: string;
	}): Promise<{ card: EpisodeCard; ingest: ArteriesIngestResult }> {
		const run = await opts.pulse.getRun(opts.runId);
		if (!run) throw new Error(`run ${opts.runId} not found in pulse`);
		const events = await opts.pulse.queryEventsByRun(opts.runId);
		const finishedAt = events.at(-1)?.ts ?? new Date().toISOString();

		const card = distillRunToEpisodeCard({
			runId: run.run_id,
			project: run.project,
			role: run.role,
			status: run.status,
			finishedAt,
			tokensIn: run.tokens_in,
			tokensOut: run.tokens_out,
			costUsd: run.cost_usd,
			events: events.map((e) => ({
				kind: e.kind,
				payload: (e.payload ?? {}) as Record<string, unknown>,
			})),
		});

		const sourceId = opts.sourceId ?? `pulse:${run.project}`;
		await this.registerSource({
			sourceId,
			kind: "pulse_episodes",
			uri: `pulse://${opts.pulse.schema}/runs/${run.project}`,
			trustTier: 1,
			projects: [run.project],
		});

		const embedding = opts.embedder ? await opts.embedder(card.summaryText) : null;
		const ingest = await this.ingestDocument({
			sourceId,
			docKey: `run:${run.run_id}`,
			path: `pulse/runs/${run.run_id}`,
			chunks: [
				{
					rawText: card.rawText,
					distilledText: card.summaryText,
					symbol: run.role,
					embedding,
				},
			],
			embedModel: opts.embedModel ?? (embedding ? "custom" : "none"),
			trustTier: 1,
			validFrom: card.finishedAt,
		});
		return { card, ingest };
	}
}
