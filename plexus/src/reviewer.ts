import type { EquipRunner } from "./capillaries.ts";
import type { PulseClient } from "./pulse.ts";

export interface QualityDiffFunctionDelta {
	file: string;
	name: string;
	line: number;
	delta_cognitive: number;
	delta_cyclomatic: number;
	delta_nesting: number;
	delta_log2_npath: number;
	after: {
		cognitive: number;
		cyclomatic: number;
		max_nesting: number;
		npath_str: string;
	};
}

export interface QualityDiffInput {
	base_ref: string;
	changed_files: string[];
	function_deltas: QualityDiffFunctionDelta[];
	new_outliers: { file: string; name: string; line: number; cognitive: number }[];
	new_dead_functions: { file: string; name: string; line: number }[];
}

export interface ReviewTarget {
	file: string;
	function: string;
	line: number;
	priority: "outlier" | "complexity_increase" | "dead_function" | "changed";
	deltaCognitive: number;
	cognitive: number;
}

export interface ReviewFinding {
	file: string;
	function?: string;
	severity: "low" | "medium" | "high" | "critical";
	category: string;
	message: string;
}

export interface ReviewerPacket {
	builderVendor: EquipRunner;
	reviewerVendor: "claude-code" | "codex";
	autonomyLevel: "L1";
	inspectionOrder: ReviewTarget[];
	newDeadFunctions: { file: string; name: string; line: number }[];
	changedFiles: string[];
}

export interface ReviewOutcome {
	reviewerVendor: "claude-code" | "codex";
	autonomyLevel: "L1";
	inspectedFirst: ReviewTarget | null;
	findings: ReviewFinding[];
	requiresHumanApproval: boolean;
	passed: boolean;
}

/**
 * Enforces cross-family model diversity between builder and reviewer.
 */
export function pickReviewerVendor(builderVendor: EquipRunner): "claude-code" | "codex" {
	return builderVendor === "claude-code" ? "codex" : "claude-code";
}

/**
 * Builds the reviewer's search index from `vascular quality --diff --json`,
 * placing flagged new complexity outliers and positive cognitive deltas first.
 */
export function buildReviewerPacket(
	builderVendor: EquipRunner,
	qualityDiff: QualityDiffInput,
): ReviewerPacket {
	const outlierKeys = new Set(qualityDiff.new_outliers.map((o) => `${o.file}:${o.name}`));
	const targets: ReviewTarget[] = [];

	for (const d of qualityDiff.function_deltas) {
		const isOutlier = outlierKeys.has(`${d.file}:${d.name}`);
		targets.push({
			file: d.file,
			function: d.name,
			line: d.line,
			priority: isOutlier ? "outlier" : d.delta_cognitive > 0 ? "complexity_increase" : "changed",
			deltaCognitive: d.delta_cognitive,
			cognitive: d.after.cognitive,
		});
	}

	const rank = (p: ReviewTarget["priority"]) =>
		p === "outlier" ? 0 : p === "complexity_increase" ? 1 : p === "dead_function" ? 2 : 3;

	targets.sort(
		(a, b) =>
			rank(a.priority) - rank(b.priority) ||
			b.deltaCognitive - a.deltaCognitive ||
			b.cognitive - a.cognitive,
	);

	return {
		builderVendor,
		reviewerVendor: pickReviewerVendor(builderVendor),
		autonomyLevel: "L1",
		inspectionOrder: targets,
		newDeadFunctions: qualityDiff.new_dead_functions,
		changedFiles: qualityDiff.changed_files,
	};
}

export async function runCrossFamilyReview(opts: {
	project: string;
	runId: string;
	builderVendor: EquipRunner;
	qualityDiff: QualityDiffInput;
	pulse: PulseClient;
	evaluate: (packet: ReviewerPacket) => Promise<ReviewFinding[]>;
}): Promise<ReviewOutcome> {
	const packet = buildReviewerPacket(opts.builderVendor, opts.qualityDiff);
	const findings = await opts.evaluate(packet);
	const hasBlocking = findings.some((f) => f.severity === "high" || f.severity === "critical");
	const outcome: ReviewOutcome = {
		reviewerVendor: packet.reviewerVendor,
		autonomyLevel: "L1",
		inspectedFirst: packet.inspectionOrder[0] ?? null,
		findings,
		// Autonomy L1: any high/critical design finding requires human approval before landing.
		requiresHumanApproval: hasBlocking,
		passed: !hasBlocking,
	};

	await opts.pulse.emit({
		ts: new Date().toISOString(),
		source: "lymph-reviewer",
		kind: "review.verdict",
		project: opts.project,
		run_id: opts.runId,
		payload: outcome as unknown as Record<string, unknown>,
	});
	return outcome;
}

const SECURITY_SENSITIVE_PATTERNS = [
	/crates\/policy\//,
	/crates\/heartd\//,
	/plexus\/src\/(forge|land|manager)\.ts$/,
	/\.devcontainer\//,
	/\.github\/workflows\//,
];

/**
 * Stage 4.6 security reviewer filter: prioritizes security-boundary files first
 * and runs cross-family review over them.
 */
export function selectSecurityReviewTargets(changedFiles: string[]): string[] {
	return changedFiles.filter((f) => SECURITY_SENSITIVE_PATTERNS.some((re) => re.test(f)));
}
