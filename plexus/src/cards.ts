import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { assertSchemaName } from "./pulse.ts";
import { canSeeSql, type ProjectView } from "./project-view.ts";

// ============================================================================
// Part A Types — Interactive Decision Cards, Threads, ADR History & Frame
// ============================================================================

export type CardAuthor = "chief" | "worker" | "host";
export type CardMessageAuthor = "manager" | "chief" | "worker" | "host";
export type CardAwaiting = "answer" | "close-out" | null;
export type CardStatus = "open" | "resolved" | "put_off" | "withdrawn";
export type CardObservationKind = "offer" | "action" | "revision" | "put_off" | "seen";
export type CardPresentation = "decision" | "note" | "attention";

export interface CardAction {
	id: string;
	label: string;
	default?: boolean;
	declines?: boolean;
	description?: string;
	promoteAdr?: boolean;
	adrScope?: StandingDirectionScope;
	adrTitle?: string;
	/** What Plexus itself does on this choice. Only host cards may carry one. */
	effect?: { kind: "retry_chief"; threadId: string };
}

export interface CardEvidence {
	label: string;
	kind?: string;
	href?: string;
	path?: string;
	sha?: string;
	snippet?: string;
	meta?: Record<string, unknown>;
}

export interface PutOffUntil {
	kind: "date" | "close" | "word";
	value?: string;
}

export interface CardResolution {
	actionId?: string;
	actionLabel?: string;
	declined?: boolean;
	settled?: boolean;
	actor: string;
	replyText?: string;
	formAnswers?: Record<string, unknown>;
	offerId: string;
	resolvedAt: string;
}

export interface CardRow {
	card_id: string;
	task_id: string | null;
	goal_id: string | null;
	project: string;
	author: CardAuthor;
	title: string;
	body_html: string;
	actions_json: CardAction[];
	evidence_json: CardEvidence[];
	data_files_json: Record<string, unknown>;
	offer_id: string;
	offer_sha: string;
	awaiting: CardAwaiting;
	status: CardStatus;
	put_off_json: PutOffUntil | null;
	resolution_json: CardResolution | null;
	/** The author's one line on the latest revision. */
	what_changed: string | null;
	created_at: string;
	updated_at: string;
	resolved_at: string | null;
}

export interface DecoratedCard extends CardRow {
	presentation: CardPresentation;
	displayActions: CardAction[];
}

export interface CardObservationRow {
	seq: number;
	card_id: string;
	offer_id: string;
	kind: CardObservationKind;
	actor: string;
	payload_json: Record<string, unknown>;
	recorded_at: string;
}

export interface CardMessageRow {
	id: number;
	card_id: string;
	author: CardMessageAuthor;
	body: string;
	answers_message_id: number | null;
	interim: boolean;
	created_at: string;
}

export interface CardWithThread {
	card: DecoratedCard;
	messages: CardMessageRow[];
	observations: CardObservationRow[];
}

export interface AsksAgainBypass {
	cardId: string;
	why: string;
}

export interface EmitCardInput {
	cardId?: string;
	taskId?: string | null;
	goalId?: string | null;
	project: string;
	author: CardAuthor;
	title: string;
	bodyHtml: string;
	actions?: CardAction[];
	evidence?: CardEvidence[];
	dataFiles?: Record<string, unknown>;
	awaiting?: CardAwaiting;
	asksAgain?: AsksAgainBypass;
	/** One line for the user when `cardId` is already on screen and this replaces its content. */
	whatChanged?: string;
}

export interface ActOnCardInput {
	cardId: string;
	actionId?: string;
	offerId?: string;
	replyText?: string;
	formAnswers?: Record<string, unknown>;
	putOffUntil?: PutOffUntil;
	actor?: CardMessageAuthor;
}

export interface RevisedCardInput {
	title?: string;
	bodyHtml?: string;
	actions?: CardAction[];
	evidence?: CardEvidence[];
	dataFiles?: Record<string, unknown>;
}

export interface ReplyToCardInput {
	cardId: string;
	author: CardMessageAuthor;
	body: string;
	answersMessageId?: number;
	interim?: boolean;
	revisedCard?: RevisedCardInput;
	settles?: boolean;
}

export interface PromotedAdr {
	direction?: StandingDirectionRow;
	title: string;
	body: string;
	scope: StandingDirectionScope;
	project: string | null;
	sourceCardId: string;
}

export interface AdrHistoryEntry {
	kind: "card_decision" | "standing_direction";
	id: string;
	project: string | null;
	title: string;
	summary: string;
	scope?: StandingDirectionScope;
	sourceCardId?: string | null;
	active?: boolean;
	decidedAt: string;
	card?: CardRow;
	direction?: StandingDirectionRow;
}

export interface HtmlQuestionSignature {
	name: string;
	options: string[];
}

export class AnsweredQuestionRefusalError extends Error {
	readonly code = "answeredQuestionRefusal";
	readonly questionName: string;
	readonly priorCardId: string;

	constructor(questionName: string, priorCardId: string) {
		super(
			`answeredQuestionRefusal: question "${questionName}" was already answered or declined on card ${priorCardId}. Supply asksAgain: { cardId, why } to ask again.`,
		);
		this.name = "AnsweredQuestionRefusalError";
		this.questionName = questionName;
		this.priorCardId = priorCardId;
	}
}

// ============================================================================
// Part B Types — Scoped Model Preferences & Standing Directions
// ============================================================================

export type RoutingOverrideScope = "task" | "until_reset" | "until_task" | "permanent";
export type RoutingRoleOrTier = "all" | "low" | "mid" | "high" | "builder" | "reviewer" | "chief";
export type StandingDirectionScope = "everywhere" | "chief" | "project";

export interface RoutingOverrideRow {
	id: number;
	scope: RoutingOverrideScope;
	project: string | null;
	task_id: string | null;
	role_or_tier: RoutingRoleOrTier;
	seat_id: string;
	reason: string | null;
	expires_at: string | null;
	until_task_id: string | null;
	active: boolean;
	created_at: string;
}

export interface SetRoutingOverrideInput {
	scope: RoutingOverrideScope;
	project?: string | null;
	taskId?: string | null;
	roleOrTier: RoutingRoleOrTier;
	seatId: string;
	reason?: string | null;
	expiresAt?: string | Date | null;
	untilTaskId?: string | null;
}

export interface ResolveEffectiveSeatInput {
	taskId?: string | null;
	project?: string | null;
	roleOrTier: RoutingRoleOrTier;
	defaultSeat: string;
	overrides: readonly RoutingOverrideRow[];
	now?: Date | number;
}

export interface EffectiveSeatResolution {
	seatId: string;
	source: RoutingOverrideScope | "default";
	override?: RoutingOverrideRow;
}

export interface StandingDirectionRow {
	id: number;
	scope: StandingDirectionScope;
	project: string | null;
	title: string;
	body: string;
	until_task_id: string | null;
	supersedes_id: number | null;
	source_card_id: string | null;
	/** `user`: the user said or confirmed it. `chief`: the Chief wrote it down on its own. */
	origin: "user" | "chief";
	active: boolean;
	created_at: string;
}

export interface SetStandingDirectionInput {
	scope: StandingDirectionScope;
	project?: string | null;
	title: string;
	body: string;
	untilTaskId?: string | null;
	supersedesId?: number | null;
	sourceCardId?: string | null;
	origin?: "user" | "chief";
}

export function validatePutOff(until: PutOffUntil): PutOffUntil {
	if (until?.kind === "word") return { kind: "word" };
	if (until?.kind === "close" && until.value) return { kind: "close", value: String(until.value) };
	const at = until?.kind === "date" ? Date.parse(String(until.value)) : Number.NaN;
	if (Number.isNaN(at)) throw new Error("A card can be put off until a date, a goal closing, or your word");
	if (at <= Date.now()) throw new Error("That time has already passed");
	return { kind: "date", value: String(until.value) };
}

// ============================================================================
// Pure Helpers — Validation, Question Extraction, Decoration, Transforms, CSP
// ============================================================================

export const SYNTHETIC_DECLINE_ACTION: Readonly<CardAction> = Object.freeze({
	id: "app-decline",
	label: "Decline",
	declines: true,
});

export function validateCardActions(actions: readonly CardAction[]): void {
	if (actions.length === 0) {
		return; // Note card
	}
	if (actions.length < 2 || actions.length > 3) {
		throw new Error(
			`Decision cards must declare 2-3 actions (notes declare 0); received ${actions.length}`,
		);
	}
	const seenIds = new Set<string>();
	let defaultCount = 0;
	for (const action of actions) {
		if (!action.id || !action.label) {
			throw new Error("Every card action must have a non-empty id and label");
		}
		if (seenIds.has(action.id)) {
			throw new Error(`Duplicate card action id: ${action.id}`);
		}
		seenIds.add(action.id);
		if (action.default === true) {
			defaultCount += 1;
		}
	}
	if (defaultCount !== 1) {
		throw new Error(
			`Decision cards must declare exactly 1 default action; received ${defaultCount}`,
		);
	}
}

export function computeOfferSha(payload: {
	title: string;
	bodyHtml: string;
	actions: readonly CardAction[];
	evidence: readonly CardEvidence[];
	dataFiles: Record<string, unknown>;
}): string {
	const canonical = JSON.stringify({
		title: payload.title,
		body_html: payload.bodyHtml,
		actions_json: payload.actions,
		evidence_json: payload.evidence,
		data_files_json: payload.dataFiles,
	});
	return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function getHtmlAttr(tag: string, attrName: string): string | null {
	const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
	const m = tag.match(re);
	if (!m) return null;
	return (m[1] ?? m[2] ?? m[3] ?? "").trim();
}

function stripTags(html: string): string {
	return html.replace(/<[^>]+>/g, "").trim();
}

/**
 * Extracts named radio, checkbox, and select questions from card HTML.
 * Each question is canonicalized as `{ name, options }` with sorted unique option values.
 */
export function extractHtmlQuestions(bodyHtml: string): HtmlQuestionSignature[] {
	const byName = new Map<string, Set<string>>();
	const addOption = (name: string, value: string): void => {
		if (!name) return;
		let set = byName.get(name);
		if (!set) {
			set = new Set<string>();
			byName.set(name, set);
		}
		set.add(value);
	};

	// Scan <input type="radio|checkbox" ...>
	const inputRe = /<input\b[^>]*>/gi;
	for (const match of bodyHtml.matchAll(inputRe)) {
		const tag = match[0];
		const type = (getHtmlAttr(tag, "type") ?? "").toLowerCase();
		if (type !== "radio" && type !== "checkbox") continue;
		const name = getHtmlAttr(tag, "name");
		if (!name) continue;
		const value = getHtmlAttr(tag, "value") ?? "on";
		addOption(name, value);
	}

	// Scan <select name="...">...<option>...</option>...</select>
	const selectRe = /<select\b([^>]*)>([\s\S]*?)<\/select>/gi;
	for (const match of bodyHtml.matchAll(selectRe)) {
		const openTag = `<select ${match[1] ?? ""}>`;
		const inner = match[2] ?? "";
		const name = getHtmlAttr(openTag, "name");
		if (!name) continue;
		const optionRe = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
		for (const optMatch of inner.matchAll(optionRe)) {
			const optTag = `<option ${optMatch[1] ?? ""}>`;
			const valAttr = getHtmlAttr(optTag, "value");
			const value = valAttr !== null ? valAttr : stripTags(optMatch[2] ?? "");
			addOption(name, value);
		}
	}

	const result: HtmlQuestionSignature[] = [];
	for (const [name, opts] of byName.entries()) {
		result.push({ name, options: [...opts].sort() });
	}
	return result.sort((a, b) => a.name.localeCompare(b.name));
}

function sameQuestionSignature(a: HtmlQuestionSignature, b: HtmlQuestionSignature): boolean {
	if (a.name !== b.name || a.options.length !== b.options.length) return false;
	for (let i = 0; i < a.options.length; i += 1) {
		if (a.options[i] !== b.options[i]) return false;
	}
	return true;
}

/**
 * Pure display decorator: derives `presentation` and auto-injects synthetic
 * `{ id: 'app-decline', label: 'Decline', declines: true }` on decision cards
 * whose author declared no `declines: true` action, without mutating the stored card.
 */
export function decorateCardForDisplay(card: CardRow): DecoratedCard {
	const actionsCopy = card.actions_json.map((a) => ({ ...a }));
	const isDecision = actionsCopy.length > 0;

	let presentation: CardPresentation;
	if (card.awaiting === "close-out") {
		presentation = "attention";
	} else if (isDecision) {
		presentation = "decision";
	} else if (card.awaiting === "answer" || card.status === "put_off") {
		presentation = "attention";
	} else {
		presentation = "note";
	}

	const displayActions: CardAction[] = actionsCopy.map((a) => ({ ...a }));
	if (isDecision && !displayActions.some((a) => a.declines === true)) {
		displayActions.push({ ...SYNTHETIC_DECLINE_ACTION });
	}

	return {
		...card,
		actions_json: actionsCopy,
		presentation,
		displayActions,
	};
}

// ============================================================================
// HTML Transforms — Tradeoff Charts & Sandboxed Frame Renderer
// ============================================================================

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function levelToScore(level: string | null): number {
	switch ((level ?? "").toLowerCase()) {
		case "high":
			return 3;
		case "medium":
		case "med":
			return 2;
		case "low":
			return 1;
		default:
			return 2;
	}
}

interface ParsedTradeoffOption {
	option: string;
	label: string;
	levels: number[];
}

function build2dTradeoffSvg(axes: string[], options: ParsedTradeoffOption[]): string {
	const w = 340;
	const h = 240;
	const padL = 56;
	const padR = 24;
	const padT = 24;
	const padB = 44;
	const plotW = w - padL - padR;
	const plotH = h - padT - padB;

	const xPos = (score: number): number => padL + ((score - 1) / 2) * plotW;
	const yPos = (score: number): number => padT + plotH - ((score - 1) / 2) * plotH;

	const colors = ["#38bdf8", "#a78bfa", "#34d399", "#fbbf24", "#f87171"];
	const gridLines = [1, 2, 3]
		.map((s) => {
			const x = xPos(s).toFixed(1);
			const y = yPos(s).toFixed(1);
			return `<line x1="${x}" y1="${padT}" x2="${x}" y2="${padT + plotH}" class="inf-grid" />` +
				`<line x1="${padL}" y1="${y}" x2="${padL + plotW}" y2="${y}" class="inf-grid" />`;
		})
		.join("");

	const points = options
		.map((opt, idx) => {
			const cx = xPos(opt.levels[0] ?? 2);
			const cy = yPos(opt.levels[1] ?? 2);
			// Small deterministic jitter if multiple options land on identical coordinates
			const jitterX = ((idx % 3) - 1) * 4;
			const jitterY = (Math.floor(idx / 3) - 0.5) * 4;
			const px = (cx + jitterX).toFixed(1);
			const py = (cy + jitterY).toFixed(1);
			const color = colors[idx % colors.length]!;
			const safeOpt = escapeHtml(opt.option);
			const safeLabel = escapeHtml(opt.label);
			return `<g class="inf-tradeoff-point" data-inf-option="${safeOpt}" tabindex="0" role="button" aria-label="${safeLabel}">` +
				`<circle cx="${px}" cy="${py}" r="7" fill="${color}" stroke="var(--bg)" stroke-width="2" />` +
				`<text x="${px}" y="${(Number(py) - 11).toFixed(1)}" text-anchor="middle" class="inf-point-label">${safeLabel}</text>` +
				`</g>`;
		})
		.join("");

	return `<div class="inf-tradeoff-2d" data-inf-chart="tradeoff-2d">` +
		`<svg viewBox="0 0 ${w} ${h}" class="inf-tradeoff-svg" role="img" aria-label="Tradeoff plane: ${escapeHtml(axes[0] ?? "")} vs ${escapeHtml(axes[1] ?? "")}">` +
		gridLines +
		`<text x="${(padL + plotW / 2).toFixed(1)}" y="${h - 10}" text-anchor="middle" class="inf-axis-label">${escapeHtml(axes[0] ?? "Axis 1")}</text>` +
		`<text x="16" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" transform="rotate(-90 16 ${(padT + plotH / 2).toFixed(1)})" class="inf-axis-label">${escapeHtml(axes[1] ?? "Axis 2")}</text>` +
		points +
		`</svg></div>`;
}

function buildRadarTradeoffGrid(axes: string[], options: ParsedTradeoffOption[]): string {
	const size = 180;
	const cx = size / 2;
	const cy = size / 2;
	const maxR = 56;
	const n = axes.length;
	const colors = ["#38bdf8", "#a78bfa", "#34d399", "#fbbf24", "#f87171"];

	const angleFor = (i: number): number => -Math.PI / 2 + (i * 2 * Math.PI) / n;

	const rings = [1, 2, 3]
		.map((lvl) => {
			const r = (lvl / 3) * maxR;
			const pts = axes
				.map((_, i) => {
					const a = angleFor(i);
					return `${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`;
				})
				.join(" ");
			return `<polygon points="${pts}" class="inf-radar-ring" />`;
		})
		.join("");

	const spokes = axes
		.map((axis, i) => {
			const a = angleFor(i);
			const x2 = (cx + maxR * Math.cos(a)).toFixed(1);
			const y2 = (cy + maxR * Math.sin(a)).toFixed(1);
			const lx = (cx + (maxR + 18) * Math.cos(a)).toFixed(1);
			const ly = (cy + (maxR + 14) * Math.sin(a)).toFixed(1);
			return `<line x1="${cx}" y1="${cy}" x2="${x2}" y2="${y2}" class="inf-grid" />` +
				`<text x="${lx}" y="${ly}" text-anchor="middle" dominant-baseline="middle" class="inf-radar-axis">${escapeHtml(axis)}</text>`;
		})
		.join("");

	const cards = options
		.map((opt, idx) => {
			const color = colors[idx % colors.length]!;
			const polyPts = axes
				.map((_, i) => {
					const score = opt.levels[i] ?? 2;
					const r = (score / 3) * maxR;
					const a = angleFor(i);
					return `${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`;
				})
				.join(" ");
			const safeOpt = escapeHtml(opt.option);
			const safeLabel = escapeHtml(opt.label);
			return `<div class="inf-radar-card" data-inf-option="${safeOpt}" tabindex="0" role="button" aria-label="${safeLabel}">` +
				`<div class="inf-radar-title">${safeLabel}</div>` +
				`<svg viewBox="0 0 ${size} ${size}" class="inf-radar-svg">` +
				rings +
				spokes +
				`<polygon points="${polyPts}" fill="${color}" fill-opacity="0.28" stroke="${color}" stroke-width="2" />` +
				`</svg></div>`;
		})
		.join("");

	return `<div class="inf-tradeoff-radar" data-inf-chart="tradeoff-radar">${cards}</div>`;
}

/**
 * Transforms `<table data-inf-tradeoff>` (with `<tr data-inf-option="...">` and
 * `<td data-inf-level="high|medium|low">`) into an interactive 2D plane (2 axes)
 * or mini-radar grid (3+ axes), keeping the original table folded in `<details>`.
 */
export function withTradeoffCharts(html: string): string {
	const tableRe = /<table\b[^>]*\bdata-inf-tradeoff\b[^>]*>[\s\S]*?<\/table>/gi;
	return html.replace(tableRe, (tableHtml) => {
		// Parse axis headers from <thead> (skipping first header cell for option name)
		const theadMatch = tableHtml.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i);
		const headerSource = theadMatch ? theadMatch[1]! : tableHtml;
		const thMatches = [...headerSource.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) =>
			stripTags(m[1] ?? ""),
		);
		const axes = thMatches.length > 1 ? thMatches.slice(1) : [];

		// Parse option rows
		const options: ParsedTradeoffOption[] = [];
		const rowRe = /<tr\b([^>]*\bdata-inf-option\b[^>]*)>([\s\S]*?)<\/tr>/gi;
		for (const rowMatch of tableHtml.matchAll(rowRe)) {
			const rowTag = `<tr ${rowMatch[1] ?? ""}>`;
			const rowInner = rowMatch[2] ?? "";
			const optName = getHtmlAttr(rowTag, "data-inf-option") ?? "";
			if (!optName) continue;

			const levelMatches = [...rowInner.matchAll(/<td\b([^>]*\bdata-inf-level\b[^>]*)>[\s\S]*?<\/td>/gi)];
			const levels = levelMatches.map((m) => levelToScore(getHtmlAttr(`<td ${m[1] ?? ""}>`, "data-inf-level")));
			if (levels.length === 0) continue;

			// Try to read display label from first cell without data-inf-level
			const firstCellMatch = rowInner.match(/<t[dh]\b(?![^>]*\bdata-inf-level\b)[^>]*>([\s\S]*?)<\/t[dh]>/i);
			const label = firstCellMatch ? stripTags(firstCellMatch[1] ?? "") || optName : optName;
			options.push({ option: optName, label, levels });
		}

		const axisCount = axes.length > 0 ? axes.length : (options[0]?.levels.length ?? 0);
		if (axisCount < 2 || options.length === 0) {
			return tableHtml;
		}
		const resolvedAxes =
			axes.length >= axisCount
				? axes.slice(0, axisCount)
				: Array.from({ length: axisCount }, (_, i) => axes[i] ?? `Axis ${i + 1}`);

		const chartHtml =
			resolvedAxes.length === 2
				? build2dTradeoffSvg(resolvedAxes, options)
				: buildRadarTradeoffGrid(resolvedAxes, options);

		return `<div class="inf-tradeoff-wrap" data-inf-tradeoff-axes="${resolvedAxes.length}">` +
			chartHtml +
			`<details class="inf-tradeoff-raw"><summary>View comparison table</summary>${tableHtml}</details>` +
			`</div>`;
	});
}

export const FRAME_BRIDGE_SCRIPT = `(function(){
"use strict";
var root = document.documentElement;
var cardId = root.getAttribute("data-card-id") || "";
var offerId = root.getAttribute("data-offer-id") || "";
var pendingData = Object.create(null);
var reqSeq = 0;

function post(msg) {
	if (window.parent && window.parent !== window) {
		window.parent.postMessage(msg, "*");
	}
}

function postHeight() {
	var h = Math.max(document.body ? document.body.scrollHeight : 0, root.scrollHeight);
	post({ type: "inf:resize", cardId: cardId, offerId: offerId, height: h });
}
if (typeof ResizeObserver === "function") {
	var ro = new ResizeObserver(postHeight);
	ro.observe(document.body || root);
}
window.addEventListener("load", postHeight);

function collectFormAnswers() {
	var answers = Object.create(null);
	var checkboxes = Object.create(null);
	var els = document.querySelectorAll("input[name], select[name], textarea[name]");
	for (var i = 0; i < els.length; i++) {
		var el = els[i];
		var name = el.getAttribute("name");
		if (!name) continue;
		var tag = el.tagName.toLowerCase();
		var type = (el.getAttribute("type") || "").toLowerCase();
		if (tag === "input" && type === "radio") {
			if (el.checked) answers[name] = el.value;
		} else if (tag === "input" && type === "checkbox") {
			if (!checkboxes[name]) checkboxes[name] = [];
			if (el.checked) checkboxes[name].push(el.value);
		} else if (tag === "select" && el.multiple) {
			var vals = [];
			for (var j = 0; j < el.options.length; j++) {
				if (el.options[j].selected) vals.push(el.options[j].value);
			}
			answers[name] = vals;
		} else {
			answers[name] = el.value;
		}
	}
	var cbKeys = Object.keys(checkboxes);
	for (var k = 0; k < cbKeys.length; k++) {
		answers[cbKeys[k]] = checkboxes[cbKeys[k]];
	}
	return answers;
}

document.addEventListener("change", function() {
	post({ type: "inf:form-change", cardId: cardId, offerId: offerId, answers: collectFormAnswers() });
});
document.addEventListener("input", function(ev) {
	var t = ev.target;
	if (t && t.hasAttribute && t.hasAttribute("data-inf-write-in-input")) {
		post({ type: "inf:form-change", cardId: cardId, offerId: offerId, answers: collectFormAnswers() });
	}
});

// Wire data-inf-write-in ("Something else" inline input)
var writeIns = document.querySelectorAll("[data-inf-write-in]");
for (var w = 0; w < writeIns.length; w++) {
	(function(el) {
		var targetName = el.getAttribute("data-inf-write-in") || el.getAttribute("name") || "write_in";
		var inp = document.createElement("input");
		inp.type = "text";
		inp.className = "inf-write-in-input";
		inp.setAttribute("data-inf-write-in-input", targetName);
		inp.setAttribute("name", targetName + "__write_in");
		inp.placeholder = "Something else...";
		el.insertAdjacentElement("afterend", inp);
		el.addEventListener("change", function() {
			if (el.checked) inp.focus();
		});
		inp.addEventListener("focus", function() {
			if (el.type === "radio" || el.type === "checkbox") el.checked = true;
		});
	})(writeIns[w]);
}

// Wire data-inf-copy buttons
var copyBtns = document.querySelectorAll("[data-inf-copy]");
for (var c = 0; c < copyBtns.length; c++) {
	(function(btn) {
		btn.addEventListener("click", function() {
			var txt = btn.getAttribute("data-inf-copy");
			if (!txt) {
				var pre = btn.closest("pre") || btn.previousElementSibling;
				txt = pre ? pre.textContent || "" : "";
			}
			if (navigator.clipboard && navigator.clipboard.writeText) {
				navigator.clipboard.writeText(txt).catch(function(){});
			}
			var prev = btn.textContent;
			btn.textContent = "Copied";
			setTimeout(function() { btn.textContent = prev; }, 1200);
		});
	})(copyBtns[c]);
}

// Wire data-inf-compare before/after slider
var compares = document.querySelectorAll("[data-inf-compare]");
for (var m = 0; m < compares.length; m++) {
	(function(box) {
		var children = box.children;
		if (children.length < 2) return;
		var slider = document.createElement("input");
		slider.type = "range";
		slider.min = "0";
		slider.max = "100";
		slider.value = "50";
		slider.className = "inf-compare-slider";
		slider.addEventListener("input", function() {
			box.style.setProperty("--inf-compare-split", slider.value + "%");
		});
		box.appendChild(slider);
	})(compares[m]);
}

// Wire data-inf-draft prefill buttons
var drafts = document.querySelectorAll("[data-inf-draft]");
for (var d = 0; d < drafts.length; d++) {
	(function(btn) {
		btn.addEventListener("click", function() {
			var text = btn.getAttribute("data-inf-draft") || "";
			var targetSel = btn.getAttribute("data-inf-draft-target");
			if (targetSel) {
				var target = document.querySelector(targetSel);
				if (target && "value" in target) {
					target.value = text;
					target.dispatchEvent(new Event("input", { bubbles: true }));
				}
			}
			post({ type: "inf:draft", cardId: cardId, offerId: offerId, text: text });
		});
	})(drafts[d]);
}

// Wire tradeoff option selection
var tradeOpts = document.querySelectorAll(".inf-tradeoff-point[data-inf-option], .inf-radar-card[data-inf-option]");
for (var o = 0; o < tradeOpts.length; o++) {
	(function(node) {
		node.addEventListener("click", function() {
			var opt = node.getAttribute("data-inf-option");
			if (!opt) return;
			var radio = document.querySelector('input[type="radio"][value="' + opt.replace(/"/g, '\\"') + '"]');
			if (radio) {
				radio.checked = true;
				radio.dispatchEvent(new Event("change", { bubbles: true }));
			}
			post({ type: "inf:tradeoff-select", cardId: cardId, offerId: offerId, option: opt });
		});
	})(tradeOpts[o]);
}

window.addEventListener("message", function(ev) {
	var msg = ev.data;
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "inf:collect") {
		post({
			type: "inf:collected",
			requestId: msg.requestId,
			cardId: cardId,
			offerId: offerId,
			answers: collectFormAnswers()
		});
	} else if (msg.type === "inf:data-response" && msg.requestId && pendingData[msg.requestId]) {
		var cb = pendingData[msg.requestId];
		delete pendingData[msg.requestId];
		if (msg.error) cb.reject(new Error(String(msg.error)));
		else cb.resolve(msg.data);
	}
});

window.inf = {
	data: function(src) {
		return new Promise(function(resolve, reject) {
			var id = "req_" + (++reqSeq);
			pendingData[id] = { resolve: resolve, reject: reject };
			post({ type: "inf:data-request", requestId: id, cardId: cardId, offerId: offerId, src: src });
		});
	},
	collect: collectFormAnswers
};
})();`;

const FRAME_STYLES = `
:root, :root[data-theme="night"] {
	--bg: #0f172a;
	--surface: #1e293b;
	--text: #e2e8f0;
	--muted: #94a3b8;
	--border: #334155;
	--accent: #38bdf8;
	--good: #34d399;
	--warn: #fbbf24;
	--bad: #f87171;
}
:root[data-theme="day"] {
	--bg: #ffffff;
	--surface: #f8fafc;
	--text: #0f172a;
	--muted: #475569;
	--border: #cbd5e1;
	--accent: #0284c7;
	--good: #059669;
	--warn: #d97706;
	--bad: #dc2626;
}
* { box-sizing: border-box; }
body {
	margin: 0;
	padding: 16px;
	background: var(--bg);
	color: var(--text);
	font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
.inf-tradeoff-wrap { margin: 12px 0; }
.inf-tradeoff-svg { width: 100%; max-width: 360px; height: auto; display: block; }
.inf-grid { stroke: var(--border); stroke-width: 1; stroke-dasharray: 2 2; }
.inf-axis-label, .inf-radar-axis { fill: var(--muted); font-size: 11px; }
.inf-point-label { fill: var(--text); font-size: 11px; font-weight: 600; }
.inf-tradeoff-radar { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
.inf-radar-card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 8px; cursor: pointer; }
.inf-radar-title { font-weight: 600; font-size: 12px; margin-bottom: 4px; text-align: center; }
.inf-radar-ring { fill: none; stroke: var(--border); stroke-width: 1; }
.inf-tradeoff-raw { margin-top: 8px; font-size: 12px; color: var(--muted); }
.inf-write-in-input { margin-left: 8px; padding: 4px 8px; border: 1px solid var(--border); border-radius: 4px; background: var(--surface); color: var(--text); }
.inf-compare-slider { width: 100%; margin-top: 8px; }
`;

/**
 * Computes SHA-256 hashes of every inline `<script>` block in `html` and builds
 * a strict sandboxed CSP header value.
 */
export function computeInlineScriptCsp(html: string): string {
	const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
	const hashes: string[] = [];
	for (const match of html.matchAll(scriptRe)) {
		const attrs = match[1] ?? "";
		if (/\bsrc\s*=/i.test(attrs)) continue;
		const content = match[2] ?? "";
		const digest = createHash("sha256").update(content, "utf8").digest("base64");
		hashes.push(`'sha256-${digest}'`);
	}
	const scriptSrc = hashes.length > 0 ? hashes.join(" ") : "'none'";
	return `default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src ${scriptSrc}`;
}

export function renderCardFrameHtml(
	card: Pick<CardRow, "card_id" | "title" | "body_html" | "offer_id">,
	opts?: { theme?: "day" | "night" },
): { html: string; csp: string } {
	const theme = opts?.theme ?? "night";
	const transformedBody = withTradeoffCharts(card.body_html);
	const html = `<!doctype html>
<html lang="en" data-theme="${theme}" data-card-id="${escapeHtml(card.card_id)}" data-offer-id="${escapeHtml(card.offer_id)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(card.title)}</title>
<style>${FRAME_STYLES}</style>
</head>
<body>
<main class="inf-card-body">${transformedBody}</main>
<script>${FRAME_BRIDGE_SCRIPT}</script>
</body>
</html>`;
	const csp = computeInlineScriptCsp(html);
	return { html, csp };
}

// ============================================================================
// Pure Precedence Resolver — Scoped Model Preferences
// ============================================================================

function matchesRoleOrTier(overrideRole: RoutingRoleOrTier, target: RoutingRoleOrTier): boolean {
	return overrideRole === target || overrideRole === "all";
}

function pickBestOverride(
	candidates: readonly RoutingOverrideRow[],
	targetRole: RoutingRoleOrTier,
): RoutingOverrideRow | undefined {
	if (candidates.length === 0) return undefined;
	const sorted = [...candidates].sort((a, b) => {
		const aExact = a.role_or_tier === targetRole ? 1 : 0;
		const bExact = b.role_or_tier === targetRole ? 1 : 0;
		if (aExact !== bExact) return bExact - aExact;
		return b.id - a.id;
	});
	return sorted[0];
}

/**
 * Pure precedence resolver for routing overrides:
 * 1. `task` (strict R0)
 * 2. `until_reset` (unexpired)
 * 3. `until_task`
 * 4. `permanent` (project-specific before global)
 * 5. `defaultSeat`
 */
export function resolveEffectiveSeat(input: ResolveEffectiveSeatInput): EffectiveSeatResolution {
	const nowMs =
		typeof input.now === "number"
			? input.now
			: input.now instanceof Date
				? input.now.getTime()
				: Date.now();
	const project = input.project ?? null;
	const taskId = input.taskId ?? null;

	const eligible = input.overrides.filter((o) => {
		if (!o.active) return false;
		if (!matchesRoleOrTier(o.role_or_tier, input.roleOrTier)) return false;
		if (o.expires_at !== null) {
			const exp = Date.parse(o.expires_at);
			if (!Number.isFinite(exp) || exp <= nowMs) return false;
		}
		if (o.project !== null && o.project !== project) return false;
		return true;
	});

	// 1. task (strict R0)
	if (taskId !== null) {
		const taskMatches = eligible.filter((o) => o.scope === "task" && o.task_id === taskId);
		const bestTask = pickBestOverride(taskMatches, input.roleOrTier);
		if (bestTask) {
			return { seatId: bestTask.seat_id, source: "task", override: bestTask };
		}
	}

	// 2. until_reset (unexpired, project-specific before global)
	const untilResetMatches = eligible.filter((o) => o.scope === "until_reset");
	const bestUntilReset =
		pickBestOverride(
			untilResetMatches.filter((o) => project !== null && o.project === project),
			input.roleOrTier,
		) ??
		pickBestOverride(
			untilResetMatches.filter((o) => o.project === null),
			input.roleOrTier,
		);
	if (bestUntilReset) {
		return { seatId: bestUntilReset.seat_id, source: "until_reset", override: bestUntilReset };
	}

	// 3. until_task (project-specific before global)
	const untilTaskMatches = eligible.filter((o) => o.scope === "until_task");
	const bestUntilTask =
		pickBestOverride(
			untilTaskMatches.filter((o) => project !== null && o.project === project),
			input.roleOrTier,
		) ??
		pickBestOverride(
			untilTaskMatches.filter((o) => o.project === null),
			input.roleOrTier,
		);
	if (bestUntilTask) {
		return { seatId: bestUntilTask.seat_id, source: "until_task", override: bestUntilTask };
	}

	// 4. permanent (project-specific before global)
	const permanentMatches = eligible.filter((o) => o.scope === "permanent");
	const bestPermanent =
		pickBestOverride(
			permanentMatches.filter((o) => project !== null && o.project === project),
			input.roleOrTier,
		) ??
		pickBestOverride(
			permanentMatches.filter((o) => o.project === null),
			input.roleOrTier,
		);
	if (bestPermanent) {
		return { seatId: bestPermanent.seat_id, source: "permanent", override: bestPermanent };
	}

	// 5. defaultSeat
	return { seatId: input.defaultSeat, source: "default" };
}

// ============================================================================
// Part B Service — PreferencesService (Postgres-backed)
// ============================================================================

interface RawRoutingOverrideRow {
	id: string;
	scope: RoutingOverrideScope;
	project: string | null;
	task_id: string | null;
	role_or_tier: RoutingRoleOrTier;
	seat_id: string;
	reason: string | null;
	expires_at: string | null;
	until_task_id: string | null;
	active: boolean;
	created_at: string;
}

interface RawStandingDirectionRow {
	id: string;
	scope: StandingDirectionScope;
	project: string | null;
	title: string;
	body: string;
	until_task_id: string | null;
	supersedes_id: string | null;
	source_card_id: string | null;
	origin: "user" | "chief";
	active: boolean;
	created_at: string;
}

function mapRoutingOverrideRow(r: RawRoutingOverrideRow): RoutingOverrideRow {
	return {
		...r,
		id: Number(r.id),
	};
}

function mapStandingDirectionRow(r: RawStandingDirectionRow): StandingDirectionRow {
	return {
		...r,
		id: Number(r.id),
		supersedes_id: r.supersedes_id !== null ? Number(r.supersedes_id) : null,
	};
}

export class PreferencesService {
	readonly #pool: pg.Pool;
	readonly #schema: string;

	constructor(pool: pg.Pool, schema = "pulse") {
		this.#pool = pool;
		this.#schema = assertSchemaName(schema);
	}

	get schema(): string {
		return this.#schema;
	}

	async ensureSchema(): Promise<void> {
		const s = this.#schema;
		await this.#pool.query(`
			CREATE SCHEMA IF NOT EXISTS "${s}";
			CREATE TABLE IF NOT EXISTS "${s}".routing_overrides (
				id BIGSERIAL PRIMARY KEY,
				scope TEXT NOT NULL CHECK (scope IN ('task', 'until_reset', 'until_task', 'permanent')),
				project TEXT,
				task_id TEXT,
				role_or_tier TEXT NOT NULL CHECK (role_or_tier IN ('all', 'low', 'mid', 'high', 'builder', 'reviewer', 'chief')),
				seat_id TEXT NOT NULL,
				reason TEXT,
				expires_at TIMESTAMPTZ,
				until_task_id TEXT,
				active BOOLEAN NOT NULL DEFAULT true,
				created_at TIMESTAMPTZ NOT NULL DEFAULT now()
			);
			CREATE INDEX IF NOT EXISTS routing_overrides_active_idx
				ON "${s}".routing_overrides (active, scope, project, task_id);
			CREATE INDEX IF NOT EXISTS routing_overrides_until_task_idx
				ON "${s}".routing_overrides (until_task_id) WHERE active = true;

			CREATE TABLE IF NOT EXISTS "${s}".standing_directions (
				id BIGSERIAL PRIMARY KEY,
				scope TEXT NOT NULL CHECK (scope IN ('everywhere', 'chief', 'project')),
				project TEXT,
				title TEXT NOT NULL,
				body TEXT NOT NULL,
				until_task_id TEXT,
				supersedes_id BIGINT,
				source_card_id TEXT,
				active BOOLEAN NOT NULL DEFAULT true,
				created_at TIMESTAMPTZ NOT NULL DEFAULT now()
			);
			ALTER TABLE "${s}".standing_directions ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'chief';
			CREATE INDEX IF NOT EXISTS standing_directions_active_idx
				ON "${s}".standing_directions (active, scope, project);
			CREATE INDEX IF NOT EXISTS standing_directions_until_task_idx
				ON "${s}".standing_directions (until_task_id) WHERE active = true;

			CREATE TABLE IF NOT EXISTS "${s}".provider_secret_refs (
				provider TEXT PRIMARY KEY,
				secret_ref TEXT NOT NULL,
				updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
			);
		`);
	}

	/**
	 * Validates a `secret_ref` URI (`keyring://<ns>/<name>` or `vault://<mount>/<path>#<key>`).
	 * Explicitly rejects raw API keys so secrets are never stored in Postgres.
	 */
	static validateSecretRef(raw: string): { ok: true; normalized: string } | { ok: false; error: string } {
		const trimmed = raw.trim();
		if (!trimmed) return { ok: true, normalized: "" };
		if (/^(sk-|AIza|ghp_|github_pat_|AKIA|Bearer\s)/i.test(trimmed)) {
			return {
				ok: false,
				error:
					"Raw API keys cannot be stored in Vascular's database. Save the key to your OS keyring or OpenBao/Vault and enter its keyring:// or vault:// reference instead.",
			};
		}
		const safeSeg = (s: string) =>
			s.length > 0 &&
			s !== "." &&
			s !== ".." &&
			!s.includes("..") &&
			/^[A-Za-z0-9._/-]+$/.test(s);

		if (trimmed.startsWith("keyring://")) {
			const rest = trimmed.slice("keyring://".length);
			const slash = rest.indexOf("/");
			const ns = slash > 0 ? rest.slice(0, slash) : "";
			const name = slash > 0 ? rest.slice(slash + 1) : "";
			if (!safeSeg(ns) || !safeSeg(name) || ns.includes("/") || name.includes("/")) {
				return { ok: false, error: "keyring:// reference must be keyring://<namespace>/<name>" };
			}
			return { ok: true, normalized: `keyring://${ns}/${name}` };
		}
		if (trimmed.startsWith("vault://")) {
			const rest = trimmed.slice("vault://".length);
			const hash = rest.indexOf("#");
			const mountPath = hash > 0 ? rest.slice(0, hash) : "";
			const key = hash > 0 ? rest.slice(hash + 1) : "";
			if (!safeSeg(mountPath) || !safeSeg(key) || key.includes("/") || !mountPath.includes("/")) {
				return { ok: false, error: "vault:// reference must be vault://<mount>/<path>#<key>" };
			}
			return { ok: true, normalized: `vault://${mountPath}#${key}` };
		}
		return {
			ok: false,
			error: 'Unsupported secret_ref scheme. Use "keyring://<namespace>/<name>", "vault://<mount>/<path>#<key>", or leave blank to use your subscription seat.',
		};
	}

	async listSecretRefs(): Promise<Array<{ provider: string; secret_ref: string; updated_at: string }>> {
		const res = await this.#pool.query<{ provider: string; secret_ref: string; updated_at: string }>(
			`SELECT provider, secret_ref, updated_at::text
			 FROM "${this.#schema}".provider_secret_refs
			 ORDER BY provider ASC`,
		);
		return res.rows;
	}

	async setSecretRef(provider: string, rawRef: string): Promise<{ provider: string; secret_ref: string | null }> {
		const prov = provider.trim().toLowerCase();
		if (!/^[a-z0-9_-]{2,32}$/.test(prov)) {
			throw new Error("Invalid provider name");
		}
		const check = PreferencesService.validateSecretRef(rawRef);
		if (!check.ok) {
			throw new Error(check.error);
		}
		if (!check.normalized) {
			await this.#pool.query(
				`DELETE FROM "${this.#schema}".provider_secret_refs WHERE provider = $1`,
				[prov],
			);
			return { provider: prov, secret_ref: null };
		}
		await this.#pool.query(
			`INSERT INTO "${this.#schema}".provider_secret_refs (provider, secret_ref, updated_at)
			 VALUES ($1, $2, now())
			 ON CONFLICT (provider)
			 DO UPDATE SET secret_ref = EXCLUDED.secret_ref, updated_at = now()`,
			[prov, check.normalized],
		);
		return { provider: prov, secret_ref: check.normalized };
	}

	async setRoutingOverride(input: SetRoutingOverrideInput): Promise<RoutingOverrideRow> {
		if (input.scope === "task" && !input.taskId) {
			throw new Error("Routing override with scope 'task' requires taskId");
		}
		if (input.scope === "until_task" && !input.untilTaskId) {
			throw new Error("Routing override with scope 'until_task' requires untilTaskId");
		}
		if (input.scope === "until_reset" && !input.expiresAt) {
			throw new Error("Routing override with scope 'until_reset' requires expiresAt");
		}
		const expiresIso =
			input.expiresAt instanceof Date
				? input.expiresAt.toISOString()
				: (input.expiresAt ?? null);

		const res = await this.#pool.query<RawRoutingOverrideRow>(
			`INSERT INTO "${this.#schema}".routing_overrides
				(scope, project, task_id, role_or_tier, seat_id, reason, expires_at, until_task_id)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
			 RETURNING id::text, scope, project, task_id, role_or_tier, seat_id, reason,
			           expires_at::text, until_task_id, active, created_at::text`,
			[
				input.scope,
				input.project ?? null,
				input.taskId ?? null,
				input.roleOrTier,
				input.seatId,
				input.reason ?? null,
				expiresIso,
				input.untilTaskId ?? null,
			],
		);
		return mapRoutingOverrideRow(res.rows[0]!);
	}

	async revokeRoutingOverride(id: number): Promise<boolean> {
		const res = await this.#pool.query(
			`UPDATE "${this.#schema}".routing_overrides
			 SET active = false
			 WHERE id = $1 AND active = true`,
			[id],
		);
		return (res.rowCount ?? 0) > 0;
	}

	async listActiveOverrides(opts?: {
		project?: string;
		taskId?: string;
		roleOrTier?: RoutingRoleOrTier;
	}): Promise<RoutingOverrideRow[]> {
		const clauses = ["active = true", "(expires_at IS NULL OR expires_at > now())"];
		const params: unknown[] = [];

		if (opts?.project !== undefined) {
			params.push(opts.project);
			clauses.push(`(project IS NULL OR project = $${params.length})`);
		}
		if (opts?.taskId !== undefined) {
			params.push(opts.taskId);
			clauses.push(`(task_id IS NULL OR task_id = $${params.length})`);
		}
		if (opts?.roleOrTier !== undefined) {
			params.push(opts.roleOrTier);
			clauses.push(`(role_or_tier = 'all' OR role_or_tier = $${params.length})`);
		}

		const res = await this.#pool.query<RawRoutingOverrideRow>(
			`SELECT id::text, scope, project, task_id, role_or_tier, seat_id, reason,
			        expires_at::text, until_task_id, active, created_at::text
			 FROM "${this.#schema}".routing_overrides
			 WHERE ${clauses.join(" AND ")}
			 ORDER BY id DESC`,
			params,
		);
		return res.rows.map(mapRoutingOverrideRow);
	}

	resolveEffectiveSeat(input: ResolveEffectiveSeatInput): EffectiveSeatResolution {
		return resolveEffectiveSeat(input);
	}

	async setStandingDirection(input: SetStandingDirectionInput): Promise<StandingDirectionRow> {
		if (input.scope === "project" && !input.project) {
			throw new Error("Standing direction with scope 'project' requires project");
		}
		const client = await this.#pool.connect();
		try {
			await client.query("BEGIN");
			if (input.supersedesId !== undefined && input.supersedesId !== null) {
				await client.query(
					`UPDATE "${this.#schema}".standing_directions
					 SET active = false
					 WHERE id = $1`,
					[input.supersedesId],
				);
			}
			const res = await client.query<RawStandingDirectionRow>(
				`INSERT INTO "${this.#schema}".standing_directions
					(scope, project, title, body, until_task_id, supersedes_id, source_card_id, origin)
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
				 RETURNING id::text, scope, project, title, body, until_task_id,
				           supersedes_id::text, source_card_id, origin, active, created_at::text`,
				[
					input.scope,
					input.project ?? null,
					input.title,
					input.body,
					input.untilTaskId ?? null,
					input.supersedesId ?? null,
					input.sourceCardId ?? null,
					input.origin ?? "chief",
				],
			);
			await client.query("COMMIT");
			return mapStandingDirectionRow(res.rows[0]!);
		} catch (err) {
			await client.query("ROLLBACK").catch(() => {});
			throw err;
		} finally {
			client.release();
		}
	}

	async listActiveDirections(project?: string, view?: ProjectView): Promise<StandingDirectionRow[]> {
		const params: unknown[] = [];
		let where = "active = true";
		if (project !== undefined) {
			params.push(project);
			where += ` AND (scope IN ('everywhere', 'chief') OR (scope = 'project' AND project = $1))`;
		}
		if (view) where += ` AND (scope <> 'project' OR ${canSeeSql(view, params)})`;
		const res = await this.#pool.query<RawStandingDirectionRow>(
			`SELECT id::text, scope, project, title, body, until_task_id,
			        supersedes_id::text, source_card_id, origin, active, created_at::text
			 FROM "${this.#schema}".standing_directions
			 WHERE ${where}
			 ORDER BY id ASC`,
			params,
		);
		return res.rows.map(mapStandingDirectionRow);
	}

	async retireForClosedTask(
		taskId: string,
	): Promise<{ retiredOverrides: number; retiredDirections: number }> {
		const client = await this.#pool.connect();
		try {
			await client.query("BEGIN");
			const ovRes = await client.query(
				`UPDATE "${this.#schema}".routing_overrides
				 SET active = false
				 WHERE active = true
				   AND ((scope = 'until_task' AND until_task_id = $1)
				     OR (scope = 'task' AND task_id = $1))`,
				[taskId],
			);
			const dirRes = await client.query(
				`UPDATE "${this.#schema}".standing_directions
				 SET active = false
				 WHERE active = true AND until_task_id = $1`,
				[taskId],
			);
			await client.query("COMMIT");
			return {
				retiredOverrides: ovRes.rowCount ?? 0,
				retiredDirections: dirRes.rowCount ?? 0,
			};
		} catch (err) {
			await client.query("ROLLBACK").catch(() => {});
			throw err;
		} finally {
			client.release();
		}
	}
}

// ============================================================================
// Part A Service — CardService (Postgres-backed)
// ============================================================================

interface RawCardRow {
	card_id: string;
	task_id: string | null;
	goal_id: string | null;
	project: string;
	author: CardAuthor;
	title: string;
	body_html: string;
	actions_json: CardAction[];
	evidence_json: CardEvidence[];
	data_files_json: Record<string, unknown>;
	offer_id: string;
	offer_sha: string;
	awaiting: CardAwaiting;
	status: CardStatus;
	put_off_json: PutOffUntil | null;
	resolution_json: CardResolution | null;
	/** The author's one line on the latest revision. */
	what_changed: string | null;
	created_at: string;
	updated_at: string;
	resolved_at: string | null;
}

interface RawObservationRow {
	seq: string;
	card_id: string;
	offer_id: string;
	kind: CardObservationKind;
	actor: string;
	payload_json: Record<string, unknown>;
	recorded_at: string;
}

interface RawMessageRow {
	id: string;
	card_id: string;
	author: CardMessageAuthor;
	body: string;
	answers_message_id: string | null;
	interim: boolean;
	created_at: string;
}

function mapCardRow(r: RawCardRow): CardRow {
	return {
		...r,
		actions_json: Array.isArray(r.actions_json) ? r.actions_json : [],
		evidence_json: Array.isArray(r.evidence_json) ? r.evidence_json : [],
		data_files_json: r.data_files_json ?? {},
	};
}

function mapObservationRow(r: RawObservationRow): CardObservationRow {
	return {
		...r,
		seq: Number(r.seq),
		payload_json: r.payload_json ?? {},
	};
}

function mapMessageRow(r: RawMessageRow): CardMessageRow {
	return {
		...r,
		id: Number(r.id),
		answers_message_id: r.answers_message_id !== null ? Number(r.answers_message_id) : null,
	};
}

const CARD_SELECT_COLS = `card_id, task_id, goal_id, project, author, title, body_html,
	actions_json, evidence_json, data_files_json, offer_id, offer_sha, awaiting, status,
	put_off_json, resolution_json, what_changed, created_at::text, updated_at::text, resolved_at::text`;

export class CardService {
	readonly #pool: pg.Pool;
	readonly #schema: string;
	readonly #preferences: PreferencesService | null;

	constructor(pool: pg.Pool, schema = "pulse", preferences?: PreferencesService) {
		this.#pool = pool;
		this.#schema = assertSchemaName(schema);
		this.#preferences = preferences ?? null;
	}

	get schema(): string {
		return this.#schema;
	}

	async ensureSchema(): Promise<void> {
		const s = this.#schema;
		await this.#pool.query(`
			CREATE SCHEMA IF NOT EXISTS "${s}";
			CREATE TABLE IF NOT EXISTS "${s}".cards (
				card_id TEXT PRIMARY KEY,
				task_id TEXT,
				goal_id TEXT,
				project TEXT NOT NULL,
				author TEXT NOT NULL CHECK (author IN ('chief', 'worker', 'host')),
				title TEXT NOT NULL,
				body_html TEXT NOT NULL,
				actions_json JSONB NOT NULL DEFAULT '[]',
				evidence_json JSONB NOT NULL DEFAULT '[]',
				data_files_json JSONB NOT NULL DEFAULT '{}',
				offer_id TEXT NOT NULL,
				offer_sha TEXT NOT NULL,
				awaiting TEXT CHECK (awaiting IS NULL OR awaiting IN ('answer', 'close-out')),
				status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'put_off', 'withdrawn')),
				put_off_json JSONB,
				resolution_json JSONB,
				created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
				updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
				resolved_at TIMESTAMPTZ
			);
			ALTER TABLE "${s}".cards ADD COLUMN IF NOT EXISTS what_changed TEXT;
			CREATE INDEX IF NOT EXISTS cards_project_status_idx
				ON "${s}".cards (project, status, created_at DESC);
			CREATE INDEX IF NOT EXISTS cards_task_goal_idx
				ON "${s}".cards (task_id, goal_id, status);

			CREATE TABLE IF NOT EXISTS "${s}".card_observations (
				seq BIGSERIAL PRIMARY KEY,
				card_id TEXT NOT NULL REFERENCES "${s}".cards(card_id) ON DELETE CASCADE,
				offer_id TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('offer', 'action', 'revision', 'put_off', 'seen')),
				actor TEXT NOT NULL,
				payload_json JSONB NOT NULL DEFAULT '{}',
				recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
			);
			CREATE INDEX IF NOT EXISTS card_observations_card_seq_idx
				ON "${s}".card_observations (card_id, seq ASC);

			CREATE TABLE IF NOT EXISTS "${s}".card_messages (
				id BIGSERIAL PRIMARY KEY,
				card_id TEXT NOT NULL REFERENCES "${s}".cards(card_id) ON DELETE CASCADE,
				author TEXT NOT NULL CHECK (author IN ('manager', 'chief', 'worker', 'host')),
				body TEXT NOT NULL,
				answers_message_id BIGINT,
				interim BOOLEAN NOT NULL DEFAULT false,
				created_at TIMESTAMPTZ NOT NULL DEFAULT now()
			);
			CREATE INDEX IF NOT EXISTS card_messages_card_id_idx
				ON "${s}".card_messages (card_id, id ASC);
		`);
	}

	decorateCardForDisplay(card: CardRow): DecoratedCard {
		return decorateCardForDisplay(card);
	}

	async emitCard(input: EmitCardInput): Promise<DecoratedCard> {
		const actions = input.actions ?? [];
		const evidence = input.evidence ?? [];
		const dataFiles = input.dataFiles ?? {};
		validateCardActions(actions);
		if (input.author !== "host" && actions.some((a) => a.effect)) {
			throw new Error("Only Plexus itself may put an effect on a card action");
		}
		if (input.cardId) {
			const revised = await this.#reviseExisting(input.cardId, input);
			if (revised) return revised;
		}

		const newQuestions = extractHtmlQuestions(input.bodyHtml);
		const hasValidBypass = Boolean(
			input.asksAgain &&
				input.asksAgain.cardId.trim().length > 0 &&
				input.asksAgain.why.trim().length > 0,
		);

		const cardId = input.cardId ?? `card_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
		const offerId = `offer_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const offerSha = computeOfferSha({
			title: input.title,
			bodyHtml: input.bodyHtml,
			actions,
			evidence,
			dataFiles,
		});

		const client = await this.#pool.connect();
		try {
			await client.query("BEGIN");

			// answeredQuestionRefusal check
			if (newQuestions.length > 0 && !hasValidBypass && (input.taskId || input.goalId)) {
				const scopeClauses: string[] = [];
				const scopeParams: unknown[] = [];
				if (input.taskId) {
					scopeParams.push(input.taskId);
					scopeClauses.push(`task_id = $${scopeParams.length}`);
				}
				if (input.goalId) {
					scopeParams.push(input.goalId);
					scopeClauses.push(`goal_id = $${scopeParams.length}`);
				}

				const priorRes = await client.query<{
					card_id: string;
					body_html: string;
					resolution_json: CardResolution | null;
				}>(
					`SELECT card_id, body_html, resolution_json
					 FROM "${this.#schema}".cards
					 WHERE status = 'resolved' AND (${scopeClauses.join(" OR ")})`,
					scopeParams,
				);

				for (const prior of priorRes.rows) {
					const priorQuestions = extractHtmlQuestions(prior.body_html);
					if (priorQuestions.length === 0) continue;
					const res = prior.resolution_json;
					for (const nq of newQuestions) {
						const matched = priorQuestions.some((pq) => sameQuestionSignature(nq, pq));
						if (!matched) continue;
						const wasDeclined = res?.declined === true;
						const priorAnswer = res?.formAnswers?.[nq.name];
						const wasAnswered =
							priorAnswer !== undefined &&
							priorAnswer !== null &&
							priorAnswer !== "" &&
							!(Array.isArray(priorAnswer) && priorAnswer.length === 0);
						if (wasDeclined || wasAnswered) {
							throw new AnsweredQuestionRefusalError(nq.name, prior.card_id);
						}
					}
				}
			}

			const insertRes = await client.query<RawCardRow>(
				`INSERT INTO "${this.#schema}".cards
					(card_id, task_id, goal_id, project, author, title, body_html,
					 actions_json, evidence_json, data_files_json, offer_id, offer_sha, awaiting, status)
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11, $12, $13, 'open')
				 RETURNING ${CARD_SELECT_COLS}`,
				[
					cardId,
					input.taskId ?? null,
					input.goalId ?? null,
					input.project,
					input.author,
					input.title,
					input.bodyHtml,
					JSON.stringify(actions),
					JSON.stringify(evidence),
					JSON.stringify(dataFiles),
					offerId,
					offerSha,
					input.awaiting ?? null,
				],
			);

			const obsPayload: Record<string, unknown> = {
				offerSha,
				actionCount: actions.length,
				questionNames: newQuestions.map((q) => q.name),
			};
			if (hasValidBypass && input.asksAgain) {
				obsPayload.asksAgain = input.asksAgain;
			}

			await client.query(
				`INSERT INTO "${this.#schema}".card_observations
					(card_id, offer_id, kind, actor, payload_json)
				 VALUES ($1, $2, 'offer', $3, $4::jsonb)`,
				[cardId, offerId, input.author, JSON.stringify(obsPayload)],
			);

			await client.query("COMMIT");
			return decorateCardForDisplay(mapCardRow(insertRes.rows[0]!));
		} catch (err) {
			await client.query("ROLLBACK").catch(() => {});
			throw err;
		} finally {
			client.release();
		}
	}

	/** Same card id: new content on the same card, with the old content kept in its history. Null when no such card exists. */
	async #reviseExisting(cardId: string, input: EmitCardInput): Promise<DecoratedCard | null> {
		const client = await this.#pool.connect();
		try {
			await client.query("BEGIN");
			const found = await client.query<RawCardRow>(
				`SELECT ${CARD_SELECT_COLS} FROM "${this.#schema}".cards WHERE card_id = $1 FOR UPDATE`,
				[cardId],
			);
			if (!found.rows[0]) {
				await client.query("ROLLBACK");
				return null;
			}
			const old = mapCardRow(found.rows[0]);
			if (old.status === "resolved" || old.status === "withdrawn") {
				throw new Error(`Card ${cardId} is already ${old.status}; raise a new card only if something new needs a decision`);
			}
			if (old.author !== input.author || old.project !== input.project) {
				throw new Error(`Card ${cardId} belongs to ${old.author} in ${old.project} and only its author can revise it`);
			}
			const next = {
				title: input.title,
				bodyHtml: input.bodyHtml,
				actions: input.actions ?? [],
				evidence: input.evidence ?? [],
				dataFiles: input.dataFiles ?? {},
			};
			const offerSha = computeOfferSha(next);
			if (offerSha === old.offer_sha) {
				await client.query("ROLLBACK");
				return decorateCardForDisplay(old);
			}
			const offerId = `offer_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
			const upd = await client.query<RawCardRow>(
				`UPDATE "${this.#schema}".cards
				 SET title = $2, body_html = $3, actions_json = $4::jsonb, evidence_json = $5::jsonb, data_files_json = $6::jsonb,
				     offer_id = $7, offer_sha = $8, awaiting = $9, what_changed = $10, updated_at = now()
				 WHERE card_id = $1
				 RETURNING ${CARD_SELECT_COLS}`,
				[
					cardId, next.title, next.bodyHtml, JSON.stringify(next.actions), JSON.stringify(next.evidence),
					JSON.stringify(next.dataFiles), offerId, offerSha, input.awaiting ?? null, input.whatChanged ?? null,
				],
			);
			await client.query(
				`INSERT INTO "${this.#schema}".card_observations (card_id, offer_id, kind, actor, payload_json)
				 VALUES ($1, $2, 'revision', $3, $4::jsonb)`,
				[
					cardId,
					offerId,
					input.author,
					JSON.stringify({
						previousOfferId: old.offer_id,
						newOfferId: offerId,
						offerSha,
						whatChanged: input.whatChanged ?? null,
						previous: { title: old.title, body_html: old.body_html, actions: old.actions_json },
					}),
				],
			);
			await client.query("COMMIT");
			return decorateCardForDisplay(mapCardRow(upd.rows[0]!));
		} catch (err) {
			await client.query("ROLLBACK").catch(() => {});
			throw err;
		} finally {
			client.release();
		}
	}

	/**
	 * Run on a timer. Brings back put-off cards whose moment has come, and retires open cards about a goal that has since
	 * completed. A failed goal keeps its cards, because they may be what gets it moving again.
	 */
	async tidy(): Promise<{ returned: number; retired: number }> {
		const s = this.#schema;
		const returned = await this.#pool.query(
			`UPDATE "${s}".cards c
			 SET status = 'open', put_off_json = null, updated_at = now()
			 WHERE status = 'put_off' AND CASE put_off_json->>'kind'
				WHEN 'date' THEN (put_off_json->>'value')::timestamptz <= now()
				WHEN 'close' THEN EXISTS (
					SELECT 1 FROM "${s}".goals g WHERE g.goal_id = c.put_off_json->>'value' AND g.status IN ('completed', 'failed'))
				ELSE false END`,
		);
		const retired = await this.#pool.query(
			`UPDATE "${s}".cards c
			 SET status = 'withdrawn', resolved_at = now(), updated_at = now()
			 FROM "${s}".goals g
			 WHERE c.goal_id = g.goal_id AND c.status IN ('open', 'put_off') AND g.status = 'completed' AND c.created_at < g.updated_at`,
		);
		return { returned: returned.rowCount ?? 0, retired: retired.rowCount ?? 0 };
	}

	async bringBack(cardId: string): Promise<DecoratedCard | null> {
		const res = await this.#pool.query<RawCardRow>(
			`UPDATE "${this.#schema}".cards SET status = 'open', put_off_json = null, updated_at = now()
			 WHERE card_id = $1 AND status = 'put_off' RETURNING ${CARD_SELECT_COLS}`,
			[cardId],
		);
		return res.rows[0] ? decorateCardForDisplay(mapCardRow(res.rows[0])) : null;
	}

	async actOnCard(input: ActOnCardInput): Promise<{ card: DecoratedCard; promotedAdr?: PromotedAdr }> {
		const actor: CardMessageAuthor = input.actor ?? "manager";
		const client = await this.#pool.connect();
		let promoteSpec: {
			scope: StandingDirectionScope;
			project: string | null;
			title: string;
			body: string;
			sourceCardId: string;
		} | null = null;

		try {
			await client.query("BEGIN");
			const existingRes = await client.query<RawCardRow>(
				`SELECT ${CARD_SELECT_COLS}
				 FROM "${this.#schema}".cards
				 WHERE card_id = $1
				 FOR UPDATE`,
				[input.cardId],
			);
			if (existingRes.rows.length === 0) {
				throw new Error(`Card not found: ${input.cardId}`);
			}
			const existing = mapCardRow(existingRes.rows[0]!);
			if (existing.status === "resolved" || existing.status === "withdrawn") {
				throw new Error(`Card ${input.cardId} is already ${existing.status}`);
			}
			if (input.offerId !== undefined && input.offerId !== existing.offer_id) {
				throw new Error(
					`Display fidelity mismatch for card ${input.cardId}: expected offer ${existing.offer_id}, got ${input.offerId}`,
				);
			}

			// Put-off flow
			if (input.putOffUntil) {
				const putOffUntil = validatePutOff(input.putOffUntil);
				const updRes = await client.query<RawCardRow>(
					`UPDATE "${this.#schema}".cards
					 SET status = 'put_off',
					     put_off_json = $2::jsonb,
					     updated_at = now()
					 WHERE card_id = $1
					 RETURNING ${CARD_SELECT_COLS}`,
					[input.cardId, JSON.stringify(putOffUntil)],
				);
				await client.query(
					`INSERT INTO "${this.#schema}".card_observations
						(card_id, offer_id, kind, actor, payload_json)
					 VALUES ($1, $2, 'put_off', $3, $4::jsonb)`,
					[
						input.cardId,
						existing.offer_id,
						actor,
						JSON.stringify({ putOffUntil, replyText: input.replyText ?? null }),
					],
				);
				if (input.replyText && input.replyText.trim().length > 0) {
					await client.query(
						`INSERT INTO "${this.#schema}".card_messages (card_id, author, body, interim)
						 VALUES ($1, $2, $3, false)`,
						[input.cardId, actor, input.replyText.trim()],
					);
				}
				await client.query("COMMIT");
				return { card: decorateCardForDisplay(mapCardRow(updRes.rows[0]!)) };
			}

			if (!input.actionId) {
				throw new Error("actOnCard requires either actionId or putOffUntil");
			}
			const decorated = decorateCardForDisplay(existing);
			const chosen = decorated.displayActions.find((a) => a.id === input.actionId);
			if (!chosen) {
				throw new Error(`Unknown action "${input.actionId}" for card ${input.cardId}`);
			}

			const declined = chosen.declines === true || chosen.id === SYNTHETIC_DECLINE_ACTION.id;
			const resolvedAt = new Date().toISOString();
			const resolution: CardResolution = {
				actionId: chosen.id,
				actionLabel: chosen.label,
				declined,
				actor,
				...(input.replyText ? { replyText: input.replyText } : {}),
				...(input.formAnswers && Object.keys(input.formAnswers).length > 0
					? { formAnswers: input.formAnswers }
					: {}),
				offerId: existing.offer_id,
				resolvedAt,
			};

			const updRes = await client.query<RawCardRow>(
				`UPDATE "${this.#schema}".cards
				 SET status = 'resolved',
				     awaiting = null,
				     put_off_json = null,
				     resolution_json = $2::jsonb,
				     resolved_at = now(),
				     updated_at = now()
				 WHERE card_id = $1
				 RETURNING ${CARD_SELECT_COLS}`,
				[input.cardId, JSON.stringify(resolution)],
			);

			await client.query(
				`INSERT INTO "${this.#schema}".card_observations
					(card_id, offer_id, kind, actor, payload_json)
				 VALUES ($1, $2, 'action', $3, $4::jsonb)`,
				[
					input.cardId,
					existing.offer_id,
					actor,
					JSON.stringify({
						actionId: chosen.id,
						actionLabel: chosen.label,
						declined,
						formAnswers: input.formAnswers ?? null,
						replyText: input.replyText ?? null,
					}),
				],
			);

			if (input.replyText && input.replyText.trim().length > 0) {
				await client.query(
					`INSERT INTO "${this.#schema}".card_messages (card_id, author, body, interim)
					 VALUES ($1, $2, $3, false)`,
					[input.cardId, actor, input.replyText.trim()],
				);
			}

			if (!declined && chosen.promoteAdr) {
				promoteSpec = {
					scope: chosen.adrScope ?? "project",
					project: (chosen.adrScope ?? "project") === "project" ? existing.project : null,
					title: chosen.adrTitle ?? `${existing.title}: ${chosen.label}`,
					body: input.replyText?.trim() || chosen.description || `Selected "${chosen.label}" on card ${existing.card_id}.`,
					sourceCardId: existing.card_id,
				};
			}

			await client.query("COMMIT");

			const finalCard = decorateCardForDisplay(mapCardRow(updRes.rows[0]!));
			if (promoteSpec) {
				let direction: StandingDirectionRow | undefined;
				if (this.#preferences) {
					direction = await this.#preferences.setStandingDirection({
						scope: promoteSpec.scope,
						project: promoteSpec.project,
						title: promoteSpec.title,
						body: promoteSpec.body,
						sourceCardId: promoteSpec.sourceCardId,
						origin: actor === "manager" ? "user" : "chief",
					});
				}
				return {
					card: finalCard,
					promotedAdr: {
						...promoteSpec,
						...(direction ? { direction } : {}),
					},
				};
			}
			return { card: finalCard };
		} catch (err) {
			await client.query("ROLLBACK").catch(() => {});
			throw err;
		} finally {
			client.release();
		}
	}

	async replyToCard(input: ReplyToCardInput): Promise<{ card: DecoratedCard; message: CardMessageRow }> {
		const client = await this.#pool.connect();
		try {
			await client.query("BEGIN");
			const existingRes = await client.query<RawCardRow>(
				`SELECT ${CARD_SELECT_COLS}
				 FROM "${this.#schema}".cards
				 WHERE card_id = $1
				 FOR UPDATE`,
				[input.cardId],
			);
			if (existingRes.rows.length === 0) {
				throw new Error(`Card not found: ${input.cardId}`);
			}
			const existing = mapCardRow(existingRes.rows[0]!);
			if ((input.settles || input.revisedCard) && (existing.status === "resolved" || existing.status === "withdrawn")) {
				throw new Error(`Card ${input.cardId} is already ${existing.status}`);
			}

			const msgRes = await client.query<RawMessageRow>(
				`INSERT INTO "${this.#schema}".card_messages
					(card_id, author, body, answers_message_id, interim)
				 VALUES ($1, $2, $3, $4, $5)
				 RETURNING id::text, card_id, author, body, answers_message_id::text, interim, created_at::text`,
				[
					input.cardId,
					input.author,
					input.body,
					input.answersMessageId ?? null,
					input.interim ?? false,
				],
			);
			const message = mapMessageRow(msgRes.rows[0]!);

			let updatedRow: RawCardRow;

			if (input.settles) {
				const resolution: CardResolution = {
					settled: true,
					declined: false,
					actor: input.author,
					replyText: input.body,
					offerId: existing.offer_id,
					resolvedAt: new Date().toISOString(),
				};
				const updRes = await client.query<RawCardRow>(
					`UPDATE "${this.#schema}".cards
					 SET status = 'resolved',
					     awaiting = null,
					     put_off_json = null,
					     resolution_json = $2::jsonb,
					     resolved_at = now(),
					     updated_at = now()
					 WHERE card_id = $1
					 RETURNING ${CARD_SELECT_COLS}`,
					[input.cardId, JSON.stringify(resolution)],
				);
				updatedRow = updRes.rows[0]!;
				await client.query(
					`INSERT INTO "${this.#schema}".card_observations
						(card_id, offer_id, kind, actor, payload_json)
					 VALUES ($1, $2, 'action', $3, $4::jsonb)`,
					[
						input.cardId,
						existing.offer_id,
						input.author,
						JSON.stringify({ settled: true, messageId: message.id, body: input.body }),
					],
				);
			} else if (input.revisedCard) {
				const nextTitle = input.revisedCard.title ?? existing.title;
				const nextBodyHtml = input.revisedCard.bodyHtml ?? existing.body_html;
				const nextActions = input.revisedCard.actions ?? existing.actions_json;
				const nextEvidence = input.revisedCard.evidence ?? existing.evidence_json;
				const nextDataFiles = input.revisedCard.dataFiles ?? existing.data_files_json;
				validateCardActions(nextActions);

				const nextOfferId = `offer_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
				const nextOfferSha = computeOfferSha({
					title: nextTitle,
					bodyHtml: nextBodyHtml,
					actions: nextActions,
					evidence: nextEvidence,
					dataFiles: nextDataFiles,
				});

				const updRes = await client.query<RawCardRow>(
					`UPDATE "${this.#schema}".cards
					 SET title = $2,
					     body_html = $3,
					     actions_json = $4::jsonb,
					     evidence_json = $5::jsonb,
					     data_files_json = $6::jsonb,
					     offer_id = $7,
					     offer_sha = $8,
					     awaiting = null,
					     status = 'open',
					     updated_at = now()
					 WHERE card_id = $1
					 RETURNING ${CARD_SELECT_COLS}`,
					[
						input.cardId,
						nextTitle,
						nextBodyHtml,
						JSON.stringify(nextActions),
						JSON.stringify(nextEvidence),
						JSON.stringify(nextDataFiles),
						nextOfferId,
						nextOfferSha,
					],
				);
				updatedRow = updRes.rows[0]!;
				await client.query(
					`INSERT INTO "${this.#schema}".card_observations
						(card_id, offer_id, kind, actor, payload_json)
					 VALUES ($1, $2, 'revision', $3, $4::jsonb)`,
					[
						input.cardId,
						nextOfferId,
						input.author,
						JSON.stringify({
							previousOfferId: existing.offer_id,
							newOfferId: nextOfferId,
							offerSha: nextOfferSha,
							messageId: message.id,
						}),
					],
				);
			} else if (input.author === "manager") {
				const updRes = await client.query<RawCardRow>(
					`UPDATE "${this.#schema}".cards
					 SET awaiting = 'answer',
					     updated_at = now()
					 WHERE card_id = $1
					 RETURNING ${CARD_SELECT_COLS}`,
					[input.cardId],
				);
				updatedRow = updRes.rows[0]!;
			} else {
				// A finished reply answers the question. An interim one leaves it waiting.
				const updRes = await client.query<RawCardRow>(
					`UPDATE "${this.#schema}".cards
					 SET awaiting = CASE WHEN $2 THEN awaiting ELSE null END, updated_at = now()
					 WHERE card_id = $1
					 RETURNING ${CARD_SELECT_COLS}`,
					[input.cardId, input.interim ?? false],
				);
				updatedRow = updRes.rows[0]!;
			}

			await client.query("COMMIT");
			return {
				card: decorateCardForDisplay(mapCardRow(updatedRow)),
				message,
			};
		} catch (err) {
			await client.query("ROLLBACK").catch(() => {});
			throw err;
		} finally {
			client.release();
		}
	}

	async listOpenCards(
		project?: string,
		view?: ProjectView,
		statuses: CardStatus[] = ["open"],
	): Promise<DecoratedCard[]> {
		const params: unknown[] = [statuses];
		let where = "status = ANY($1::text[])";
		if (project !== undefined) {
			params.push(project);
			where += " AND project = $2";
		}
		if (view) where += ` AND ${canSeeSql(view, params)}`;
		const res = await this.#pool.query<RawCardRow>(
			`SELECT ${CARD_SELECT_COLS}
			 FROM "${this.#schema}".cards
			 WHERE ${where}
			 ORDER BY created_at ${statuses.includes("resolved") || statuses.includes("withdrawn") ? "DESC LIMIT 100" : "ASC"}`,
			params,
		);
		return res.rows.map((r) => decorateCardForDisplay(mapCardRow(r)));
	}

	async getCardWithThread(cardId: string): Promise<CardWithThread | null> {
		const cardRes = await this.#pool.query<RawCardRow>(
			`SELECT ${CARD_SELECT_COLS}
			 FROM "${this.#schema}".cards
			 WHERE card_id = $1`,
			[cardId],
		);
		if (cardRes.rows.length === 0) return null;

		const [msgRes, obsRes] = await Promise.all([
			this.#pool.query<RawMessageRow>(
				`SELECT id::text, card_id, author, body, answers_message_id::text, interim, created_at::text
				 FROM "${this.#schema}".card_messages
				 WHERE card_id = $1
				 ORDER BY id ASC`,
				[cardId],
			),
			this.#pool.query<RawObservationRow>(
				`SELECT seq::text, card_id, offer_id, kind, actor, payload_json, recorded_at::text
				 FROM "${this.#schema}".card_observations
				 WHERE card_id = $1
				 ORDER BY seq ASC`,
				[cardId],
			),
		]);

		return {
			card: decorateCardForDisplay(mapCardRow(cardRes.rows[0]!)),
			messages: msgRes.rows.map(mapMessageRow),
			observations: obsRes.rows.map(mapObservationRow),
		};
	}

	async listAdrHistory(project?: string): Promise<AdrHistoryEntry[]> {
		const entries: AdrHistoryEntry[] = [];

		const cardParams: unknown[] = [];
		let cardWhere = "status = 'resolved' AND jsonb_array_length(actions_json) > 0";
		if (project !== undefined) {
			cardParams.push(project);
			cardWhere += " AND project = $1";
		}
		const cardRes = await this.#pool.query<RawCardRow>(
			`SELECT ${CARD_SELECT_COLS}
			 FROM "${this.#schema}".cards
			 WHERE ${cardWhere}
			 ORDER BY COALESCE(resolved_at, updated_at) ASC`,
			cardParams,
		);
		for (const raw of cardRes.rows) {
			const card = mapCardRow(raw);
			const res = card.resolution_json;
			const summary = res?.settled
				? (res.replyText ?? "Settled via thread")
				: res?.declined
					? `Declined${res.replyText ? `: ${res.replyText}` : ""}`
					: `${res?.actionLabel ?? res?.actionId ?? "Resolved"}${res?.replyText ? ` — ${res.replyText}` : ""}`;
			entries.push({
				kind: "card_decision",
				id: card.card_id,
				project: card.project,
				title: card.title,
				summary,
				decidedAt: card.resolved_at ?? card.updated_at,
				card,
			});
		}

		// Include standing_directions if the table exists in this schema
		const tableCheck = await this.#pool.query<{ reg: string | null }>(
			`SELECT to_regclass($1)::text AS reg`,
			[`"${this.#schema}".standing_directions`],
		);
		if (tableCheck.rows[0]?.reg) {
			const dirParams: unknown[] = [];
			let dirWhere = "true";
			if (project !== undefined) {
				dirParams.push(project);
				dirWhere = `(scope IN ('everywhere', 'chief') OR project = $1)`;
			}
			const dirRes = await this.#pool.query<RawStandingDirectionRow>(
				`SELECT id::text, scope, project, title, body, until_task_id,
				        supersedes_id::text, source_card_id, origin, active, created_at::text
				 FROM "${this.#schema}".standing_directions
				 WHERE ${dirWhere}
				 ORDER BY created_at ASC`,
				dirParams,
			);
			for (const raw of dirRes.rows) {
				const dir = mapStandingDirectionRow(raw);
				entries.push({
					kind: "standing_direction",
					id: `dir_${dir.id}`,
					project: dir.project,
					title: dir.title,
					summary: dir.body,
					scope: dir.scope,
					sourceCardId: dir.source_card_id,
					active: dir.active,
					decidedAt: dir.created_at,
					direction: dir,
				});
			}
		}

		entries.sort((a, b) => Date.parse(a.decidedAt) - Date.parse(b.decidedAt));
		return entries;
	}
}
