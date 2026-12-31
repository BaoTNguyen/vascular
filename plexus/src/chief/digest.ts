import type pg from "pg";
import type { CardService, PreferencesService } from "../cards.ts";
import type { ControlPlane } from "../control-plane.ts";
import { assertSchemaName } from "../pulse.ts";
import { canSeeSql, type ProjectView } from "../project-view.ts";
import { sha256Hex } from "./session.ts";

export const SEAT_DIGEST_TURNS = 6;
export const SEAT_DIGEST_KEPT = 12;
export const SEAT_DIGEST_EXCERPT_CHARS = 280;
export const SEAT_DIGEST_TOOLS = 8;

export interface SeatDigestRow {
	id: number;
	thread_id: string;
	seat_identity: string;
	trigger: "user" | "operation";
	asked: string | null;
	tools_json: string[];
	said: string | null;
	failed: boolean;
	interrupted: boolean;
	created_at: string;
}

export interface ContextWatermark {
	directionsSha: string | null;
	knownRunStates: Record<string, string>;
	knownGoalStates: Record<string, string>;
	knownOpenCardIds: string[];
	lastDigestIdSeen: number;
}

export interface ContextPacket {
	mode: "full" | "delta";
	text: string;
	nextWatermark: ContextWatermark;
}

export function emptyWatermark(): ContextWatermark {
	return {
		directionsSha: null,
		knownRunStates: {},
		knownGoalStates: {},
		knownOpenCardIds: [],
		lastDigestIdSeen: 0,
	};
}

export function capExcerpt(text: string | undefined, max = SEAT_DIGEST_EXCERPT_CHARS): string | null {
	const cleaned = (text ?? "").replace(/\s+/g, " ").trim();
	if (!cleaned) return null;
	if (cleaned.length <= max) return cleaned;
	const half = Math.floor((max - 5) / 2);
	return `${cleaned.slice(0, half)} ... ${cleaned.slice(-half)}`;
}

export async function recordSeatDigest(
	pool: pg.Pool,
	schema: string,
	input: {
		threadId: string;
		project: string;
		seatIdentity: string;
		trigger: "user" | "operation";
		asked?: string;
		tools: string[];
		said?: string;
		failed?: boolean;
		interrupted?: boolean;
	},
): Promise<number> {
	const s = assertSchemaName(schema);
	const uniqueTools: string[] = [];
	for (const t of input.tools) {
		if (!uniqueTools.includes(t)) uniqueTools.push(t);
		if (uniqueTools.length >= SEAT_DIGEST_TOOLS) break;
	}
	const res = await pool.query<{ id: number }>(
		`INSERT INTO "${s}".chief_seat_digest
		 (thread_id, seat_identity, trigger, asked, tools_json, said, failed, interrupted, project)
		 VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
		 RETURNING id::int`,
		[
			input.threadId,
			input.seatIdentity,
			input.trigger,
			capExcerpt(input.asked),
			JSON.stringify(uniqueTools),
			capExcerpt(input.said),
			Boolean(input.failed),
			Boolean(input.interrupted),
			input.project,
		],
	);
	// Prune old entries beyond SEAT_DIGEST_KEPT per thread.
	await pool.query(
		`DELETE FROM "${s}".chief_seat_digest
		 WHERE thread_id = $1
		   AND id NOT IN (
		     SELECT id FROM "${s}".chief_seat_digest
		     WHERE thread_id = $1
		     ORDER BY id DESC
		     LIMIT $2
		   )`,
		[input.threadId, SEAT_DIGEST_KEPT],
	);
	return res.rows[0]!.id;
}

export async function listUnseenDigest(
	pool: pg.Pool,
	schema: string,
	threadId: string,
	currentSeatIdentity: string,
	lastDigestIdSeen: number,
	view: ProjectView,
): Promise<SeatDigestRow[]> {
	const s = assertSchemaName(schema);
	const values: unknown[] = [threadId, lastDigestIdSeen, currentSeatIdentity, SEAT_DIGEST_TURNS];
	// Rows from before the project was recorded could be about anything, so a private project rules them out.
	const known = view.privateProjects.length > 0 ? "project IS NOT NULL AND " : "";
	const res = await pool.query<SeatDigestRow>(
		`SELECT id::int, thread_id, seat_identity, trigger, asked, tools_json, said, failed, interrupted, created_at::text
		 FROM "${s}".chief_seat_digest
		 WHERE thread_id = $1 AND id > $2 AND seat_identity <> $3 AND ${known}${canSeeSql(view, values)}
		 ORDER BY id DESC
		 LIMIT $4`,
		values,
	);
	return res.rows.reverse();
}

export async function buildContextPacket(opts: {
	pool: pg.Pool;
	schema: string;
	controlPlane: ControlPlane;
	cards: CardService;
	preferences: PreferencesService;
	threadId: string;
	project: string;
	privateProjects: string[];
	seatIdentity: string;
	previousWatermark: ContextWatermark | null;
}): Promise<ContextPacket> {
	const isFull = !opts.previousWatermark || !opts.previousWatermark.directionsSha;
	const prev = opts.previousWatermark ?? emptyWatermark();
	const view: ProjectView = { project: opts.project, privateProjects: opts.privateProjects };
	const only = opts.project === "all" ? undefined : opts.project;

	const [briefing, activeDirections, openCards, goals, unseenDigest] = await Promise.all([
		opts.controlPlane.buildMorningBriefing(opts.project, view),
		opts.preferences.listActiveDirections(only, view),
		opts.cards.listOpenCards(only, view),
		opts.controlPlane.listGoals(25, view),
		listUnseenDigest(opts.pool, opts.schema, opts.threadId, opts.seatIdentity, prev.lastDigestIdSeen, view),
	]);

	// Always inject active `everywhere` + `chief` + project directions WHOLE on full send or any change.
	const directionsText = activeDirections
		.map((d) => `- [${d.scope}${d.project ? `:${d.project}` : ""}] ${d.title}: ${d.body}`)
		.join("\n");
	const directionsSha = sha256Hex(directionsText).slice(0, 16);

	const runValues: unknown[] = [];
	const runRes = await opts.pool.query<{ run_id: string; status: string }>(
		`SELECT run_id, status FROM "${assertSchemaName(opts.schema)}".runs WHERE ${canSeeSql(view, runValues)} ORDER BY updated_at DESC LIMIT 40`,
		runValues,
	);
	const nextRunStates: Record<string, string> = {};
	for (const r of runRes.rows) nextRunStates[r.run_id] = r.status;

	const nextGoalStates: Record<string, string> = {};
	for (const g of goals) nextGoalStates[g.goal_id] = g.status;

	const nextOpenCardIds = openCards.map((c) => c.card_id).sort();
	const maxDigestId = unseenDigest.reduce((acc, d) => Math.max(acc, d.id), prev.lastDigestIdSeen);

	const sections: string[] = [];

	// 1. Standing directions (whole on first turn or whenever changed; never truncated).
	if (isFull || directionsSha !== prev.directionsSha) {
		sections.push(
			activeDirections.length > 0
				? `## Standing Directions (active, authoritative)\n${directionsText}`
				: "## Standing Directions\n(none active)",
		);
	}

	// 2. Seat-moved digest (turns served by another backend/session that this session hasn't seen).
	if (unseenDigest.length > 0) {
		const lines = unseenDigest.map((d) => {
			const tools = Array.isArray(d.tools_json) && d.tools_json.length > 0 ? ` tools=[${d.tools_json.join(",")}]` : "";
			const status = d.failed ? " [FAILED]" : d.interrupted ? " [INTERRUPTED]" : "";
			return `- (${d.trigger}${status}${tools}) asked=${JSON.stringify(d.asked ?? "")} -> said=${JSON.stringify(d.said ?? "")}`;
		});
		sections.push(
			`## Seat-Moved Digest (recent turns handled by a previous seat; check live state with tools if unsure)\n${lines.join("\n")}`,
		);
	}

	// 3. Factory state (full snapshot on first turn, only deltas on subsequent turns).
	if (isFull) {
		sections.push(
			`## Factory Snapshot (project=${opts.project})\nCounts: ${JSON.stringify(briefing.counts)}\nNeeds attention (${briefing.needsAttention.length}): ${JSON.stringify(briefing.needsAttention.slice(0, 10))}\nOpen cards (${openCards.length}): ${JSON.stringify(
				openCards.slice(0, 10).map((c) => ({ card_id: c.card_id, title: c.title, awaiting: c.awaiting })),
			)}`,
		);
	} else {
		const changedRuns = Object.entries(nextRunStates)
			.filter(([id, st]) => prev.knownRunStates[id] !== st)
			.map(([id, st]) => `${id}: ${prev.knownRunStates[id] ?? "new"} -> ${st}`);
		const changedGoals = Object.entries(nextGoalStates)
			.filter(([id, st]) => prev.knownGoalStates[id] !== st)
			.map(([id, st]) => `${id}: ${prev.knownGoalStates[id] ?? "new"} -> ${st}`);
		const prevCards = new Set(prev.knownOpenCardIds);
		const openedCards = openCards.filter((c) => !prevCards.has(c.card_id)).map((c) => `${c.card_id} (${c.title})`);
		const closedCards = prev.knownOpenCardIds.filter((id) => !nextOpenCardIds.includes(id));

		const deltas: string[] = [];
		if (changedRuns.length > 0) deltas.push(`Runs changed: ${changedRuns.join("; ")}`);
		if (changedGoals.length > 0) deltas.push(`Goals changed: ${changedGoals.join("; ")}`);
		if (openedCards.length > 0) deltas.push(`Cards opened: ${openedCards.join("; ")}`);
		if (closedCards.length > 0) deltas.push(`Cards closed: ${closedCards.join("; ")}`);

		if (deltas.length > 0) {
			sections.push(`## Factory Delta (since last turn)\n${deltas.join("\n")}`);
		}
	}

	return {
		mode: isFull ? "full" : "delta",
		text: sections.join("\n\n"),
		nextWatermark: {
			directionsSha,
			knownRunStates: nextRunStates,
			knownGoalStates: nextGoalStates,
			knownOpenCardIds: nextOpenCardIds,
			lastDigestIdSeen: maxDigestId,
		},
	};
}
