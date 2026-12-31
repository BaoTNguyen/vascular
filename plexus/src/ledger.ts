import type pg from "pg";
import { assertSchemaName } from "./pulse.ts";

export interface LedgerEntryRow {
	id: number;
	project: string;
	scope: string;
	title: string;
	rationale: string;
	status: "proposed" | "accepted" | "superseded";
	author_run_id: string | null;
	supersedes_id: number | null;
	created_at: string;
	decided_at: string | null;
}

export class LedgerClient {
	readonly #pool: pg.Pool;
	readonly #schema: string;

	constructor(pool: pg.Pool, schema = "ledger") {
		this.#pool = pool;
		this.#schema = assertSchemaName(schema);
	}

	async ensureSchema(): Promise<void> {
		const s = this.#schema;
		await this.#pool.query(`
			CREATE SCHEMA IF NOT EXISTS "${s}";
			CREATE TABLE IF NOT EXISTS "${s}".entries (
				id BIGSERIAL PRIMARY KEY,
				project TEXT NOT NULL,
				scope TEXT NOT NULL,
				title TEXT NOT NULL,
				rationale TEXT NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('proposed', 'accepted', 'superseded')),
				author_run_id TEXT,
				supersedes_id BIGINT,
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
				decided_at TIMESTAMPTZ
			);
			CREATE INDEX IF NOT EXISTS entries_project_status_idx ON "${s}".entries (project, status, id);
		`);
	}

	async propose(input: {
		project: string;
		scope: string;
		title: string;
		rationale: string;
		authorRunId?: string;
	}): Promise<number> {
		const res = await this.#pool.query<{ id: string }>(
			`INSERT INTO "${this.#schema}".entries (project, scope, title, rationale, status, author_run_id)
			 VALUES ($1, $2, $3, $4, 'proposed', $5) RETURNING id::text`,
			[input.project, input.scope, input.title, input.rationale, input.authorRunId ?? null],
		);
		return Number(res.rows[0]!.id);
	}

	async accept(id: number): Promise<void> {
		await this.#pool.query(
			`UPDATE "${this.#schema}".entries
			 SET status = 'accepted', decided_at = NOW()
			 WHERE id = $1 AND status = 'proposed'`,
			[id],
		);
	}

	async reject(id: number): Promise<void> {
		await this.#pool.query(
			`UPDATE "${this.#schema}".entries
			 SET status = 'superseded', decided_at = NOW()
			 WHERE id = $1 AND status = 'proposed'`,
			[id],
		);
	}

	async listProposed(project: string): Promise<LedgerEntryRow[]> {
		const isAll = !project || project === "all";
		const res = await this.#pool.query<{
			id: string;
			project: string;
			scope: string;
			title: string;
			rationale: string;
			status: "proposed";
			author_run_id: string | null;
			supersedes_id: string | null;
			created_at: string;
			decided_at: string | null;
		}>(
			isAll
				? `SELECT id::text, project, scope, title, rationale, status, author_run_id,
			        supersedes_id::text, created_at::text, decided_at::text
			 FROM "${this.#schema}".entries
			 WHERE status = 'proposed'
			 ORDER BY id ASC`
				: `SELECT id::text, project, scope, title, rationale, status, author_run_id,
			        supersedes_id::text, created_at::text, decided_at::text
			 FROM "${this.#schema}".entries
			 WHERE project = $1 AND status = 'proposed'
			 ORDER BY id ASC`,
			isAll ? [] : [project],
		);
		return res.rows.map((r) => ({
			...r,
			id: Number(r.id),
			supersedes_id: r.supersedes_id ? Number(r.supersedes_id) : null,
		}));
	}

	async listAccepted(project: string): Promise<LedgerEntryRow[]> {
		const isAll = !project || project === "all";
		const res = await this.#pool.query<{
			id: string;
			project: string;
			scope: string;
			title: string;
			rationale: string;
			status: "accepted";
			author_run_id: string | null;
			supersedes_id: string | null;
			created_at: string;
			decided_at: string | null;
		}>(
			isAll
				? `SELECT id::text, project, scope, title, rationale, status, author_run_id,
			        supersedes_id::text, created_at::text, decided_at::text
			 FROM "${this.#schema}".entries
			 WHERE status = 'accepted'
			 ORDER BY id ASC`
				: `SELECT id::text, project, scope, title, rationale, status, author_run_id,
			        supersedes_id::text, created_at::text, decided_at::text
			 FROM "${this.#schema}".entries
			 WHERE project = $1 AND status = 'accepted'
			 ORDER BY id ASC`,
			isAll ? [] : [project],
		);
		return res.rows.map((r) => ({
			...r,
			id: Number(r.id),
			supersedes_id: r.supersedes_id ? Number(r.supersedes_id) : null,
		}));
	}

	async renderDecisionsMd(project: string): Promise<string> {
		const entries = await this.listAccepted(project);
		if (entries.length === 0) return `# Decisions (${project})\n\n_No accepted decisions yet._\n`;
		const body = entries
			.map((e) => `## L${e.id}: ${e.title} [${e.scope}]\n\n${e.rationale}\n`)
			.join("\n");
		return `# Decisions (${project})\n\n${body}`;
	}
}
