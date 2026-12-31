import type { BlastRadius } from "./blast-radius.ts";
import type { EmitCardInput } from "./cards.ts";

export interface MergeOffer {
	project: string;
	goalId: string;
	runId: string;
	title: string;
	spec: string;
	branch: string;
	sha: string;
	checks: { name: string; status: string }[];
}

const esc = (text: string): string =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const count = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** One card the user can answer without opening the code: why it is asking, what was asked for, and what was counted. */
export function mergeCard(offer: MergeOffer, radius: BlastRadius): EmitCardInput {
	const { facts } = radius;
	const passed = offer.checks.filter((c) => c.status === "pass").map((c) => c.name);
	const other = offer.checks.filter((c) => c.status !== "pass").map((c) => `${c.name}: ${c.status}`);
	const tests = [
		facts.testsAdded ? `${facts.testsAdded} added` : "",
		facts.testsRemoved ? `${facts.testsRemoved} removed` : "",
		facts.testsSkipped > 0 ? `${facts.testsSkipped} turned off` : "",
	].filter(Boolean);
	const rows: [string, string][] = [
		...(radius.reach ? ([["Rated", `reaches ${radius.reach}, ${radius.importance}`]] as [string, string][]) : []),
		["Size", `${count(facts.files.length, "file")}, +${facts.linesAdded} −${facts.linesDeleted}`],
		["Used by", count(facts.usedBy, "other file")],
		["Tests", tests.join(", ") || "none added or removed"],
		["Checks", [passed.length > 0 ? `passed: ${passed.join(", ")}` : "none ran", ...other].join("; ")],
		["Exact version", `${offer.sha.slice(0, 8)} on ${offer.branch}`],
	];
	const files = facts.files.slice(0, 20).map((f) => `<li><code>${esc(f.path)}</code> +${f.added} −${f.deleted}</li>`);
	if (facts.files.length > 20) files.push(`<li>and ${facts.files.length - 20} more</li>`);
	const spec = offer.spec.trim();
	return {
		project: offer.project,
		author: "host",
		goalId: offer.goalId,
		taskId: offer.runId,
		title: `Merge "${offer.title.slice(0, 90)}"?`,
		bodyHtml: `<div class="inf-stack">
<p class="inf-lead"><strong>Why this needs you:</strong> ${radius.reasons.map(esc).join(" ")}</p>
${spec && spec !== offer.title.trim() ? `<p class="inf-lead"><strong>What was asked for:</strong> ${esc(spec.length > 400 ? `${spec.slice(0, 400)}…` : spec)}</p>` : ""}
<table data-inf-facts>${rows.map(([k, v]) => `<tr><th scope="row" style="width:1%;white-space:nowrap;text-align:left;vertical-align:top;padding:3px 18px 3px 0;font-weight:600">${esc(k)}</th><td>${esc(v)}</td></tr>`).join("")}</table>
<details><summary>Files</summary><ul>${files.join("")}</ul></details>
</div>`,
		actions: [
			{ id: "merge", label: "Merge it", default: true, description: "Lands this exact version on main after the checks run once more." },
			{ id: "keep-out", label: "Don't merge", declines: true, description: "Main stays as it is and the Chief hears why." },
		],
	};
}
