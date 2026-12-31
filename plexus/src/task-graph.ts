import { randomUUID } from "node:crypto";
import pg from "pg";
import { assertSchemaName } from "./pulse.ts";

export type TaskStatus = "open" | "running" | "approved" | "done" | "failed" | "dropped";
export type TaskStartPolicy = "when_ready" | "on_request" | "captain_held";
export type TaskLinkType = "blocks" | "replaced_by" | "discovered_from" | "related";
export type TaskNeedsMoment = "approved" | "done";

export interface TaskRow {
	task_id: string;
	goal_id: string | null;
	parent_id: string | null;
	project: string;
	title: string;
	spec: string;
	kind: string;
	tier: string;
	priority: number;
	status: TaskStatus;
	start_policy: TaskStartPolicy;
	built_on_task_id: string | null;
	branch: string | null;
	candidate_commit: string | null;
	active_run_id: string | null;
	override_seat: string | null;
	room_wait_json: Record<string, unknown> | null;
	waits_for_json: Record<string, unknown> | null;
	created_at: string;
	updated_at: string;
	closed_at: string | null;
}

export interface ReadyTaskRow extends TaskRow {
	builtOnTaskId: string | null;
}

export interface TaskLinkRow {
	from_task_id: string;
	to_task_id: string;
	link_type: TaskLinkType;
	needs_moment: TaskNeedsMoment;
	why: string | null;
	created_at: string;
}

export type PlanPartWhen =
	| ((answers: Record<string, unknown>) => boolean)
	| string
	| {
			key: string;
			equals?: unknown;
			notEquals?: unknown;
			in?: unknown[];
			truthy?: boolean;
	  }
	| Record<string, unknown>;

export type PlanPartDependency =
	| string
	| {
			id: string;
			needsMoment?: TaskNeedsMoment;
			why?: string;
	  };

export interface PlanPartInput {
	id?: string;
	taskId?: string;
	parentId?: string | null;
	title: string;
	spec: string;
	kind?: string;
	tier?: string;
	priority?: number;
	startPolicy?: TaskStartPolicy;
	overrideSeat?: string | null;
	waitsFor?: Record<string, unknown> | null;
	dependsOn?: PlanPartDependency[];
	after?: PlanPartDependency[];
	needsMoment?: TaskNeedsMoment;
	when?: PlanPartWhen;
}

export interface CreateTaskInput {
	taskId?: string;
	goalId?: string | null;
	parentId?: string | null;
	project: string;
	title: string;
	spec: string;
	kind?: string;
	tier?: string;
	priority?: number;
	status?: TaskStatus;
	startPolicy?: TaskStartPolicy;
	builtOnTaskId?: string | null;
	branch?: string | null;
	candidateCommit?: string | null;
	activeRunId?: string | null;
	overrideSeat?: string | null;
	roomWait?: Record<string, unknown> | null;
	waitsFor?: Record<string, unknown> | null;
}

export interface AddLinkInput {
	fromTaskId: string;
	toTaskId: string;
	linkType: TaskLinkType;
	needsMoment?: TaskNeedsMoment;
	why?: string | null;
}

export interface TaskStatusExtra {
	branch?: string | null;
	candidateCommit?: string | null;
	roomWait?: Record<string, unknown> | null;
	builtOnTaskId?: string | null;
	activeRunId?: string | null;
}

export interface ReplaceTaskResult {
	oldTask: TaskRow | null;
	newTask: TaskRow | null;
	migratedIncoming: number;
	migratedOutgoing: number;
}

export interface TaskGraphSnapshot {
	tasks: TaskRow[];
	links: TaskLinkRow[];
	readyIds: string[];
	blockedByMap: Record<string, string[]>;
}

export class TaskGraphCycleError extends Error {
	readonly cycle: string[];

	constructor(cycle: string[], message?: string) {
		const loop = cycle.join(" -> ");
		super(message ?? `Task graph cycle detected: ${loop}`);
		this.name = "TaskGraphCycleError";
		this.cycle = cycle;
	}
}

export const GRAPH_CHANGED_CHANNEL = "vascular_graph_changed";

function normalizeTaskRow(row: Record<string, unknown>): TaskRow {
	return {
		task_id: String(row.task_id),
		goal_id: row.goal_id != null ? String(row.goal_id) : null,
		parent_id: row.parent_id != null ? String(row.parent_id) : null,
		project: String(row.project),
		title: String(row.title),
		spec: String(row.spec),
		kind: String(row.kind),
		tier: String(row.tier),
		priority: Number(row.priority),
		status: String(row.status) as TaskStatus,
		start_policy: String(row.start_policy) as TaskStartPolicy,
		built_on_task_id: row.built_on_task_id != null ? String(row.built_on_task_id) : null,
		branch: row.branch != null ? String(row.branch) : null,
		candidate_commit: row.candidate_commit != null ? String(row.candidate_commit) : null,
		active_run_id: row.active_run_id != null ? String(row.active_run_id) : null,
		override_seat: row.override_seat != null ? String(row.override_seat) : null,
		room_wait_json: (row.room_wait_json as Record<string, unknown> | null) ?? null,
		waits_for_json: (row.waits_for_json as Record<string, unknown> | null) ?? null,
		created_at:
			row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
		updated_at:
			row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
		closed_at:
			row.closed_at == null
				? null
				: row.closed_at instanceof Date
					? row.closed_at.toISOString()
					: String(row.closed_at),
	};
}

function normalizeLinkRow(row: Record<string, unknown>): TaskLinkRow {
	return {
		from_task_id: String(row.from_task_id),
		to_task_id: String(row.to_task_id),
		link_type: String(row.link_type) as TaskLinkType,
		needs_moment: String(row.needs_moment) as TaskNeedsMoment,
		why: row.why != null ? String(row.why) : null,
		created_at:
			row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
	};
}

function evaluateWhenPredicate(
	when: PlanPartWhen | undefined,
	answers: Record<string, unknown>,
): boolean {
	if (when === undefined || when === null) return true;
	if (typeof when === "function") return Boolean(when(answers));
	if (typeof when === "string") {
		const trimmed = when.trim();
		if (trimmed.startsWith("!")) {
			return !Boolean(answers[trimmed.slice(1).trim()]);
		}
		const eqIdx = trimmed.indexOf("=");
		if (eqIdx > 0) {
			const key = trimmed.slice(0, eqIdx).trim();
			const expected = trimmed.slice(eqIdx + 1).trim();
			return String(answers[key]) === expected;
		}
		return Boolean(answers[trimmed]);
	}
	if (typeof when === "object") {
		const obj = when as Record<string, unknown>;
		if (
			typeof obj.key === "string" &&
			("equals" in obj || "notEquals" in obj || "in" in obj || "truthy" in obj)
		) {
			const val = answers[obj.key];
			if ("equals" in obj && val !== obj.equals) return false;
			if ("notEquals" in obj && val === obj.notEquals) return false;
			if ("in" in obj && Array.isArray(obj.in) && !obj.in.includes(val)) return false;
			if ("truthy" in obj && Boolean(val) !== Boolean(obj.truthy)) return false;
			return true;
		}
		for (const [k, expected] of Object.entries(obj)) {
			const val = answers[k];
			if (Array.isArray(expected)) {
				if (!expected.includes(val)) return false;
			} else if (val !== expected) {
				return false;
			}
		}
		return true;
	}
	return true;
}

export function taskGraphSchemaDdl(schema: string): string {
	const s = assertSchemaName(schema);
	return `
CREATE SCHEMA IF NOT EXISTS "${s}";
CREATE TABLE IF NOT EXISTS "${s}".tasks (
	task_id TEXT PRIMARY KEY,
	goal_id TEXT,
	parent_id TEXT REFERENCES "${s}".tasks(task_id),
	project TEXT NOT NULL,
	title TEXT NOT NULL,
	spec TEXT NOT NULL,
	kind TEXT NOT NULL DEFAULT 'implement',
	tier TEXT NOT NULL DEFAULT 'mid',
	priority SMALLINT NOT NULL DEFAULT 2,
	status TEXT NOT NULL DEFAULT 'open',
	start_policy TEXT NOT NULL DEFAULT 'when_ready',
	built_on_task_id TEXT,
	branch TEXT,
	candidate_commit TEXT,
	active_run_id TEXT,
	override_seat TEXT,
	room_wait_json JSONB,
	waits_for_json JSONB,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	closed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tasks_ready_idx
	ON "${s}".tasks (project, status, start_policy, priority, created_at);
CREATE INDEX IF NOT EXISTS tasks_goal_idx ON "${s}".tasks (goal_id);
CREATE INDEX IF NOT EXISTS tasks_parent_idx ON "${s}".tasks (parent_id);

CREATE TABLE IF NOT EXISTS "${s}".task_links (
	from_task_id TEXT NOT NULL REFERENCES "${s}".tasks(task_id) ON DELETE CASCADE,
	to_task_id TEXT NOT NULL REFERENCES "${s}".tasks(task_id) ON DELETE CASCADE,
	link_type TEXT NOT NULL,
	needs_moment TEXT NOT NULL DEFAULT 'done',
	why TEXT,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	PRIMARY KEY (from_task_id, to_task_id, link_type)
);
CREATE INDEX IF NOT EXISTS task_links_to_idx ON "${s}".task_links (to_task_id, link_type);
CREATE INDEX IF NOT EXISTS task_links_from_idx ON "${s}".task_links (from_task_id, link_type);
`;
}

export class TaskGraphStore {
	readonly #pool: pg.Pool;
	readonly #schema: string;

	constructor(opts: { pool: pg.Pool; schema?: string }) {
		this.#pool = opts.pool;
		this.#schema = assertSchemaName(opts.schema ?? "pulse");
	}

	get pool(): pg.Pool {
		return this.#pool;
	}

	get schema(): string {
		return this.#schema;
	}

	async ensureSchema(): Promise<void> {
		await this.#pool.query(taskGraphSchemaDdl(this.#schema));
	}

	async #notifyGraphChanged(
		queryable: pg.Pool | pg.PoolClient,
		payload: Record<string, unknown>,
	): Promise<void> {
		await queryable.query("SELECT pg_notify($1, $2)", [
			GRAPH_CHANGED_CHANNEL,
			JSON.stringify(payload),
		]);
	}

	/**
	 * Checks whether adding a directed edge `src -> dst` (either a `blocks` link or
	 * `parent_id` containment `parent -> child`) would introduce a cycle.
	 * Returns the cycle path `[src, dst, ..., src]` if a cycle would be formed, or null.
	 */
	async #findCyclePath(
		queryable: pg.Pool | pg.PoolClient,
		src: string,
		dst: string,
	): Promise<string[] | null> {
		if (src === dst) {
			return [src, dst];
		}
		const s = this.#schema;
		const res = await queryable.query<{ path: string[] }>(
			`WITH RECURSIVE reach(node, path) AS (
				SELECT $1::text AS node, ARRAY[$1::text] AS path
				UNION ALL
				SELECT e.nxt, r.path || e.nxt
				FROM reach r
				JOIN (
					SELECT from_task_id AS src, to_task_id AS nxt
					FROM "${s}".task_links
					WHERE link_type = 'blocks'
					UNION ALL
					SELECT parent_id AS src, task_id AS nxt
					FROM "${s}".tasks
					WHERE parent_id IS NOT NULL
				) e ON e.src = r.node
				WHERE NOT (e.nxt = ANY(r.path))
			)
			SELECT path FROM reach WHERE node = $2 LIMIT 1`,
			[dst, src],
		);
		const path = res.rows[0]?.path;
		if (!path || path.length === 0) return null;
		return [src, ...path];
	}

	async createTask(input: CreateTaskInput): Promise<TaskRow> {
		const s = this.#schema;
		const taskId = input.taskId ?? `task_${randomUUID().slice(0, 12)}`;
		const client = await this.#pool.connect();
		try {
			await client.query("BEGIN");
			if (input.parentId) {
				const cycle = await this.#findCyclePath(client, input.parentId, taskId);
				if (cycle) {
					throw new TaskGraphCycleError(cycle);
				}
			}
			const status = input.status ?? "open";
			const closedAt = status === "done" || status === "dropped" ? new Date().toISOString() : null;
			const res = await client.query(
				`INSERT INTO "${s}".tasks (
					task_id, goal_id, parent_id, project, title, spec, kind, tier, priority,
					status, start_policy, built_on_task_id, branch, candidate_commit,
					active_run_id, override_seat, room_wait_json, waits_for_json, closed_at
				) VALUES (
					$1, $2, $3, $4, $5, $6, $7, $8, $9,
					$10, $11, $12, $13, $14,
					$15, $16, $17::jsonb, $18::jsonb, $19
				)
				RETURNING *`,
				[
					taskId,
					input.goalId ?? null,
					input.parentId ?? null,
					input.project,
					input.title,
					input.spec,
					input.kind ?? "implement",
					input.tier ?? "mid",
					input.priority ?? 2,
					status,
					input.startPolicy ?? "when_ready",
					input.builtOnTaskId ?? null,
					input.branch ?? null,
					input.candidateCommit ?? null,
					input.activeRunId ?? null,
					input.overrideSeat ?? null,
					input.roomWait ? JSON.stringify(input.roomWait) : null,
					input.waitsFor ? JSON.stringify(input.waitsFor) : null,
					closedAt,
				],
			);
			const task = normalizeTaskRow(res.rows[0]!);
			await this.#notifyGraphChanged(client, {
				op: "create_task",
				task_id: task.task_id,
				project: task.project,
			});
			await client.query("COMMIT");
			return task;
		} catch (err) {
			await client.query("ROLLBACK").catch(() => {});
			throw err;
		} finally {
			client.release();
		}
	}

	async getTask(taskId: string): Promise<TaskRow | null> {
		const s = this.#schema;
		const res = await this.#pool.query(`SELECT * FROM "${s}".tasks WHERE task_id = $1`, [taskId]);
		return res.rows[0] ? normalizeTaskRow(res.rows[0]) : null;
	}

	async addLink(input: AddLinkInput): Promise<TaskLinkRow> {
		const s = this.#schema;
		const needsMoment: TaskNeedsMoment = input.needsMoment ?? "done";
		const client = await this.#pool.connect();
		try {
			await client.query("BEGIN");
			if (input.linkType === "blocks") {
				const cycle = await this.#findCyclePath(client, input.fromTaskId, input.toTaskId);
				if (cycle) {
					throw new TaskGraphCycleError(cycle);
				}
			}
			const res = await client.query(
				`INSERT INTO "${s}".task_links (from_task_id, to_task_id, link_type, needs_moment, why)
				 VALUES ($1, $2, $3, $4, $5)
				 ON CONFLICT (from_task_id, to_task_id, link_type)
				 DO UPDATE SET needs_moment = EXCLUDED.needs_moment, why = EXCLUDED.why
				 RETURNING *`,
				[input.fromTaskId, input.toTaskId, input.linkType, needsMoment, input.why ?? null],
			);
			const link = normalizeLinkRow(res.rows[0]!);
			await this.#notifyGraphChanged(client, {
				op: "add_link",
				from_task_id: link.from_task_id,
				to_task_id: link.to_task_id,
				link_type: link.link_type,
			});
			await client.query("COMMIT");
			return link;
		} catch (err) {
			await client.query("ROLLBACK").catch(() => {});
			throw err;
		} finally {
			client.release();
		}
	}

	async replaceTask(oldTaskId: string, newTaskId: string): Promise<ReplaceTaskResult> {
		if (oldTaskId === newTaskId) {
			throw new Error(`cannot replace task ${oldTaskId} with itself`);
		}
		const s = this.#schema;
		const client = await this.#pool.connect();
		try {
			await client.query("BEGIN");

			// 1. Mark oldTaskId as dropped if still open or failed.
			await client.query(
				`UPDATE "${s}".tasks
				 SET status = 'dropped',
				     closed_at = COALESCE(closed_at, now()),
				     updated_at = now()
				 WHERE task_id = $1 AND status IN ('open', 'failed')`,
				[oldTaskId],
			);

			// 2. Record replaced_by link.
			await client.query(
				`INSERT INTO "${s}".task_links (from_task_id, to_task_id, link_type, needs_moment, why)
				 VALUES ($1, $2, 'replaced_by', 'done', 'replaced')
				 ON CONFLICT (from_task_id, to_task_id, link_type) DO NOTHING`,
				[oldTaskId, newTaskId],
			);

			// 3. Collect all incoming and outgoing blocks links for oldTaskId.
			const incomingRes = await client.query(
				`SELECT from_task_id, to_task_id, link_type, needs_moment, why, created_at
				 FROM "${s}".task_links
				 WHERE to_task_id = $1 AND link_type = 'blocks'`,
				[oldTaskId],
			);
			const outgoingRes = await client.query(
				`SELECT from_task_id, to_task_id, link_type, needs_moment, why, created_at
				 FROM "${s}".task_links
				 WHERE from_task_id = $1 AND link_type = 'blocks'`,
				[oldTaskId],
			);

			// Remove old blocks edges before re-wiring so cycle checks reflect the live post-replacement graph.
			await client.query(
				`DELETE FROM "${s}".task_links
				 WHERE link_type = 'blocks' AND (from_task_id = $1 OR to_task_id = $1)`,
				[oldTaskId],
			);

			let migratedIncoming = 0;
			for (const raw of incomingRes.rows) {
				const link = normalizeLinkRow(raw);
				if (link.from_task_id === newTaskId) continue;
				const cycle = await this.#findCyclePath(client, link.from_task_id, newTaskId);
				if (cycle) continue;
				const ins = await client.query(
					`INSERT INTO "${s}".task_links (from_task_id, to_task_id, link_type, needs_moment, why)
					 VALUES ($1, $2, 'blocks', $3, $4)
					 ON CONFLICT (from_task_id, to_task_id, link_type) DO NOTHING`,
					[link.from_task_id, newTaskId, link.needs_moment, link.why],
				);
				if ((ins.rowCount ?? 0) > 0) migratedIncoming++;
			}

			let migratedOutgoing = 0;
			for (const raw of outgoingRes.rows) {
				const link = normalizeLinkRow(raw);
				if (link.to_task_id === newTaskId) continue;
				const cycle = await this.#findCyclePath(client, newTaskId, link.to_task_id);
				if (cycle) continue;
				const ins = await client.query(
					`INSERT INTO "${s}".task_links (from_task_id, to_task_id, link_type, needs_moment, why)
					 VALUES ($1, $2, 'blocks', $3, $4)
					 ON CONFLICT (from_task_id, to_task_id, link_type) DO NOTHING`,
					[newTaskId, link.to_task_id, link.needs_moment, link.why],
				);
				if ((ins.rowCount ?? 0) > 0) migratedOutgoing++;
			}

			const oldRes = await client.query(`SELECT * FROM "${s}".tasks WHERE task_id = $1`, [
				oldTaskId,
			]);
			const newRes = await client.query(`SELECT * FROM "${s}".tasks WHERE task_id = $1`, [
				newTaskId,
			]);

			await this.#notifyGraphChanged(client, {
				op: "replace_task",
				old_task_id: oldTaskId,
				new_task_id: newTaskId,
			});
			await client.query("COMMIT");

			return {
				oldTask: oldRes.rows[0] ? normalizeTaskRow(oldRes.rows[0]) : null,
				newTask: newRes.rows[0] ? normalizeTaskRow(newRes.rows[0]) : null,
				migratedIncoming,
				migratedOutgoing,
			};
		} catch (err) {
			await client.query("ROLLBACK").catch(() => {});
			throw err;
		} finally {
			client.release();
		}
	}

	async listReady(opts?: { project?: string; limit?: number }): Promise<ReadyTaskRow[]> {
		const s = this.#schema;
		const params: unknown[] = [];
		const conditions = [`t.status = 'open'`, `t.start_policy = 'when_ready'`];
		if (opts?.project) {
			params.push(opts.project);
			conditions.push(`t.project = $${params.length}`);
		}
		conditions.push(`NOT EXISTS (
			SELECT 1
			FROM "${s}".task_links l
			JOIN "${s}".tasks dep ON dep.task_id = l.from_task_id
			WHERE l.to_task_id = t.task_id
			  AND l.link_type = 'blocks'
			  AND NOT (
				(l.needs_moment = 'done' AND dep.status = 'done')
				OR (l.needs_moment = 'approved' AND dep.status IN ('approved', 'done'))
			  )
		)`);
		let limitSql = "";
		if (typeof opts?.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0) {
			params.push(Math.floor(opts.limit));
			limitSql = `LIMIT $${params.length}`;
		}
		const res = await this.#pool.query(
			`SELECT t.*,
				(
					SELECT l.from_task_id
					FROM "${s}".task_links l
					JOIN "${s}".tasks dep ON dep.task_id = l.from_task_id
					WHERE l.to_task_id = t.task_id
					  AND l.link_type = 'blocks'
					  AND l.needs_moment = 'approved'
					  AND dep.status = 'approved'
					ORDER BY dep.updated_at DESC, l.from_task_id ASC
					LIMIT 1
				) AS computed_built_on_task_id
			 FROM "${s}".tasks t
			 WHERE ${conditions.join(" AND ")}
			 ORDER BY t.priority ASC, t.created_at ASC
			 ${limitSql}`,
			params,
		);
		return res.rows.map((row) => {
			const base = normalizeTaskRow(row);
			const computed =
				row.computed_built_on_task_id != null ? String(row.computed_built_on_task_id) : null;
			return {
				...base,
				builtOnTaskId: computed ?? base.built_on_task_id ?? null,
			};
		});
	}

	async materializeGoalPlan(input: {
		goalId: string;
		project: string;
		parts: PlanPartInput[];
		answers?: Record<string, unknown>;
	}): Promise<{ tasks: TaskRow[]; links: TaskLinkRow[] }> {
		const s = this.#schema;
		const answers = input.answers ?? {};
		const keptParts = input.parts.filter((part) => evaluateWhenPredicate(part.when, answers));

		const idMap = new Map<string, string>();
		const resolvedParts = keptParts.map((part) => {
			const resolvedId = part.taskId ?? part.id ?? `task_${randomUUID().slice(0, 12)}`;
			if (part.id) idMap.set(part.id, resolvedId);
			if (part.taskId) idMap.set(part.taskId, resolvedId);
			return { part, resolvedId };
		});

		const filteredOutIds = new Set<string>();
		for (const part of input.parts) {
			const rawId = part.taskId ?? part.id;
			if (rawId && !idMap.has(rawId)) {
				filteredOutIds.add(rawId);
			}
		}

		const client = await this.#pool.connect();
		try {
			await client.query("BEGIN");

			const createdTasks: TaskRow[] = [];
			// First pass: insert all tasks without parent_id so ordering within `parts` never violates FK.
			for (const { part, resolvedId } of resolvedParts) {
				const res = await client.query(
					`INSERT INTO "${s}".tasks (
						task_id, goal_id, parent_id, project, title, spec, kind, tier, priority,
						status, start_policy, override_seat, waits_for_json
					) VALUES (
						$1, $2, NULL, $3, $4, $5, $6, $7, $8,
						'open', $9, $10, $11::jsonb
					)
					RETURNING *`,
					[
						resolvedId,
						input.goalId,
						input.project,
						part.title,
						part.spec,
						part.kind ?? "implement",
						part.tier ?? "mid",
						part.priority ?? 2,
						part.startPolicy ?? "when_ready",
						part.overrideSeat ?? null,
						part.waitsFor ? JSON.stringify(part.waitsFor) : null,
					],
				);
				createdTasks.push(normalizeTaskRow(res.rows[0]!));
			}

			// Second pass: wire parent_id relationships with cycle validation.
			for (let i = 0; i < resolvedParts.length; i++) {
				const { part, resolvedId } = resolvedParts[i]!;
				if (!part.parentId) continue;
				if (filteredOutIds.has(part.parentId)) continue;
				const resolvedParent = idMap.get(part.parentId) ?? part.parentId;
				const cycle = await this.#findCyclePath(client, resolvedParent, resolvedId);
				if (cycle) {
					throw new TaskGraphCycleError(cycle);
				}
				const upd = await client.query(
					`UPDATE "${s}".tasks SET parent_id = $1, updated_at = now() WHERE task_id = $2 RETURNING *`,
					[resolvedParent, resolvedId],
				);
				if (upd.rows[0]) {
					createdTasks[i] = normalizeTaskRow(upd.rows[0]);
				}
			}

			// Third pass: insert all `blocks` links with cycle validation.
			const createdLinks: TaskLinkRow[] = [];
			for (const { part, resolvedId } of resolvedParts) {
				const deps = [...(part.dependsOn ?? []), ...(part.after ?? [])];
				for (const dep of deps) {
					const depRawId = typeof dep === "string" ? dep : dep.id;
					if (filteredOutIds.has(depRawId)) continue;
					const fromTaskId = idMap.get(depRawId) ?? depRawId;
					const needsMoment: TaskNeedsMoment =
						typeof dep === "string"
							? (part.needsMoment ?? "done")
							: (dep.needsMoment ?? part.needsMoment ?? "done");
					const why = typeof dep === "string" ? null : (dep.why ?? null);
					const cycle = await this.#findCyclePath(client, fromTaskId, resolvedId);
					if (cycle) {
						throw new TaskGraphCycleError(cycle);
					}
					const linkRes = await client.query(
						`INSERT INTO "${s}".task_links (from_task_id, to_task_id, link_type, needs_moment, why)
						 VALUES ($1, $2, 'blocks', $3, $4)
						 ON CONFLICT (from_task_id, to_task_id, link_type)
						 DO UPDATE SET needs_moment = EXCLUDED.needs_moment, why = EXCLUDED.why
						 RETURNING *`,
						[fromTaskId, resolvedId, needsMoment, why],
					);
					createdLinks.push(normalizeLinkRow(linkRes.rows[0]!));
				}
			}

			await this.#notifyGraphChanged(client, {
				op: "materialize_goal_plan",
				goal_id: input.goalId,
				project: input.project,
				task_count: createdTasks.length,
			});
			await client.query("COMMIT");
			return { tasks: createdTasks, links: createdLinks };
		} catch (err) {
			await client.query("ROLLBACK").catch(() => {});
			throw err;
		} finally {
			client.release();
		}
	}

	async claimTask(taskId: string, runId?: string | null): Promise<TaskRow | null> {
		const s = this.#schema;
		const res = await this.#pool.query(
			`UPDATE "${s}".tasks
			 SET status = 'running',
			     active_run_id = $2,
			     room_wait_json = NULL,
			     updated_at = now()
			 WHERE task_id = $1 AND status = 'open'
			 RETURNING *`,
			[taskId, runId ?? null],
		);
		if (!res.rows[0]) return null;
		const task = normalizeTaskRow(res.rows[0]);
		await this.#notifyGraphChanged(this.#pool, {
			op: "claim_task",
			task_id: task.task_id,
			project: task.project,
			run_id: task.active_run_id,
		});
		return task;
	}

	async setTaskStatus(
		taskId: string,
		status: TaskStatus,
		extra?: TaskStatusExtra,
	): Promise<TaskRow | null> {
		const s = this.#schema;
		const sets: string[] = [`status = $2`, `updated_at = now()`];
		const params: unknown[] = [taskId, status];

		if (status === "done" || status === "dropped") {
			sets.push(`closed_at = COALESCE(closed_at, now())`);
		} else {
			sets.push(`closed_at = NULL`);
		}

		if (extra && "branch" in extra) {
			params.push(extra.branch ?? null);
			sets.push(`branch = $${params.length}`);
		}
		if (extra && "candidateCommit" in extra) {
			params.push(extra.candidateCommit ?? null);
			sets.push(`candidate_commit = $${params.length}`);
		}
		if (extra && "roomWait" in extra) {
			params.push(extra.roomWait ? JSON.stringify(extra.roomWait) : null);
			sets.push(`room_wait_json = $${params.length}::jsonb`);
		}
		if (extra && "builtOnTaskId" in extra) {
			params.push(extra.builtOnTaskId ?? null);
			sets.push(`built_on_task_id = $${params.length}`);
		}
		if (extra && "activeRunId" in extra) {
			params.push(extra.activeRunId ?? null);
			sets.push(`active_run_id = $${params.length}`);
		}

		const res = await this.#pool.query(
			`UPDATE "${s}".tasks
			 SET ${sets.join(", ")}
			 WHERE task_id = $1
			 RETURNING *`,
			params,
		);
		if (!res.rows[0]) return null;
		const task = normalizeTaskRow(res.rows[0]);
		await this.#notifyGraphChanged(this.#pool, {
			op: "set_task_status",
			task_id: task.task_id,
			project: task.project,
			status: task.status,
		});
		return task;
	}

	async clearRoomWaits(provider?: string, project?: string): Promise<string[]> {
		const s = this.#schema;
		const conditions = [`status = 'open'`, `room_wait_json IS NOT NULL`];
		const params: unknown[] = [];
		if (provider) {
			params.push(provider);
			conditions.push(`room_wait_json->>'provider' = $${params.length}`);
		}
		if (project) {
			params.push(project);
			conditions.push(`project = $${params.length}`);
		}
		const res = await this.#pool.query<{ task_id: string }>(
			`UPDATE "${s}".tasks
			 SET room_wait_json = NULL,
			     updated_at = now()
			 WHERE ${conditions.join(" AND ")}
			 RETURNING task_id`,
			params,
		);
		const ids = res.rows.map((r) => r.task_id);
		if (ids.length > 0) {
			await this.#notifyGraphChanged(this.#pool, {
				op: "clear_room_waits",
				provider: provider ?? null,
				task_ids: ids,
			});
		}
		return ids;
	}

	async getGraph(project?: string): Promise<TaskGraphSnapshot> {
		const s = this.#schema;
		const taskRes = project
			? await this.#pool.query(
					`SELECT * FROM "${s}".tasks WHERE project = $1 ORDER BY priority ASC, created_at ASC`,
					[project],
				)
			: await this.#pool.query(
					`SELECT * FROM "${s}".tasks ORDER BY priority ASC, created_at ASC`,
				);
		const tasks = taskRes.rows.map(normalizeTaskRow);
		const taskMap = new Map<string, TaskRow>();
		for (const t of tasks) {
			taskMap.set(t.task_id, t);
		}

		let links: TaskLinkRow[];
		if (project) {
			const ids = tasks.map((t) => t.task_id);
			if (ids.length === 0) {
				links = [];
			} else {
				const linkRes = await this.#pool.query(
					`SELECT * FROM "${s}".task_links
					 WHERE from_task_id = ANY($1::text[]) OR to_task_id = ANY($1::text[])
					 ORDER BY created_at ASC`,
					[ids],
				);
				links = linkRes.rows.map(normalizeLinkRow);
			}
		} else {
			const linkRes = await this.#pool.query(
				`SELECT * FROM "${s}".task_links ORDER BY created_at ASC`,
			);
			links = linkRes.rows.map(normalizeLinkRow);
		}

		const ready = await this.listReady(project ? { project } : undefined);
		const readyIds = ready.map((r) => r.task_id);

		// Also fetch any cross-project prerequisite statuses if needed for blockedByMap.
		const missingDepIds = new Set<string>();
		for (const l of links) {
			if (l.link_type === "blocks" && !taskMap.has(l.from_task_id)) {
				missingDepIds.add(l.from_task_id);
			}
		}
		const depStatusMap = new Map<string, TaskStatus>();
		for (const t of tasks) {
			depStatusMap.set(t.task_id, t.status);
		}
		if (missingDepIds.size > 0) {
			const depRes = await this.#pool.query<{ task_id: string; status: TaskStatus }>(
				`SELECT task_id, status FROM "${s}".tasks WHERE task_id = ANY($1::text[])`,
				[[...missingDepIds]],
			);
			for (const r of depRes.rows) {
				depStatusMap.set(r.task_id, r.status);
			}
		}

		const blockedByMap: Record<string, string[]> = {};
		for (const l of links) {
			if (l.link_type !== "blocks") continue;
			if (!taskMap.has(l.to_task_id)) continue;
			const depStatus = depStatusMap.get(l.from_task_id);
			if (!depStatus) continue;
			const satisfied =
				(l.needs_moment === "done" && depStatus === "done") ||
				(l.needs_moment === "approved" && (depStatus === "approved" || depStatus === "done"));
			if (!satisfied) {
				const list = blockedByMap[l.to_task_id] ?? [];
				list.push(l.from_task_id);
				blockedByMap[l.to_task_id] = list;
			}
		}

		return { tasks, links, readyIds, blockedByMap };
	}
}
