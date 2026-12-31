export interface DecisionAlternative {
	option: string;
	whyNot: string;
}

export interface PlanDecision {
	id: string;
	title: string;
	choice: string;
	rationale: string;
	dependsOn: string[];
	alternatives: DecisionAlternative[];
	status: "accepted" | "unread" | "edited";
}

export interface PlanCard {
	planId: string;
	decisions: PlanDecision[];
	preferredSeatId?: string;
	readOnly?: boolean;
	verifyCmd?: string;
}

export type MilestoneTier = "low" | "mid" | "high";

export type TierClassificationSource =
	| "system1-laya"
	| "system1-gliner"
	| "heuristic"
	| "operator";

export interface MilestoneTierClassification {
	tier: MilestoneTier;
	source: TierClassificationSource;
	confidence: number;
	reason: string;
}

export interface MilestoneClassifier {
	classify(node: MilestoneNode): Promise<MilestoneTierClassification>;
}

export interface MilestoneNode {
	id: string;
	title: string;
	spec: string;
	dependsOn: string[];
	tier?: MilestoneTier;
	tierSource?: TierClassificationSource;
	tierConfidence?: number;
}

export interface MilestoneResult {
	milestoneId: string;
	commitSha: string;
	summary: string;
}

/**
 * Top-down plan-approval invalidation rule:
 * Decisions may depend only on earlier decisions; editing decision `idx`
 * keeps 0..idx-1 untouched, marks `idx` edited, and invalidates idx+1..n as `unread`
 * so later decisions based on an outdated premise cannot stay implicitly approved.
 */
export function editPlanDecision(
	card: PlanCard,
	decisionId: string,
	newChoice: string,
	regenerator?: (d: PlanDecision, edited: PlanDecision) => Partial<Pick<PlanDecision, "choice" | "rationale">>,
): PlanCard {
	const idx = card.decisions.findIndex((d) => d.id === decisionId);
	if (idx === -1) throw new Error(`unknown plan decision: ${decisionId}`);

	const updated: PlanDecision[] = card.decisions.map((d) => ({ ...d }));
	const edited = updated[idx]!;
	edited.choice = newChoice;
	edited.status = "edited";

	for (let i = idx + 1; i < updated.length; i++) {
		const later = updated[i]!;
		if (regenerator) {
			const regen = regenerator(later, edited);
			if (regen.choice !== undefined) later.choice = regen.choice;
			if (regen.rationale !== undefined) later.rationale = regen.rationale;
		}
		later.status = "unread";
	}

	return { planId: card.planId, decisions: updated };
}

export function isPlanFullyApproved(card: PlanCard): boolean {
	return card.decisions.every((d) => d.status === "accepted" || d.status === "edited");
}

const HIGH_TIER_PATTERNS = [
	/\b(architect|architecture|security|sandbox|isolation|concurrency|deadlock|consensus|crypto|passkey|tla|kani|migration|schema|protocol|compiler|refactor\s+across|multi-crate|orchestrat)/i,
];

const LOW_TIER_PATTERNS = [
	/\b(docstring|readme|comment|format|lint\s+fix|rename|typo|scaffold|boilerplate|changelog|badge|css|color|label|copy\s+edit|unit\s+test\s+fixture)/i,
];

/**
 * Instant deterministic System-1 baseline classifier used standalone or as fallback
 * when a local Laya / GLiNER2.5-Decide HTTP server is not running.
 */
export function classifyMilestoneHeuristic(node: MilestoneNode): MilestoneTierClassification {
	const text = `${node.title}\n${node.spec}`;
	if (HIGH_TIER_PATTERNS.some((re) => re.test(text))) {
		return {
			tier: "high",
			source: "heuristic",
			confidence: 0.75,
			reason: "matched high-complexity architecture/security/concurrency signal",
		};
	}
	if (LOW_TIER_PATTERNS.some((re) => re.test(text)) && node.dependsOn.length === 0) {
		return {
			tier: "low",
			source: "heuristic",
			confidence: 0.72,
			reason: "matched self-contained low-complexity signal",
		};
	}
	return {
		tier: "mid",
		source: "heuristic",
		confidence: 0.65,
		reason: "default medium execution tier",
	};
}

/**
 * Calls a local System-1 decision model server (`convaiinnovations/laya` or
 * `fastino/GLiNER2.5-Decide`) with a strict latency budget and instant heuristic fallback.
 */
export function createSystem1HttpClassifier(opts: {
	endpoint: string;
	kind: "laya" | "gliner";
	timeoutMs?: number;
}): MilestoneClassifier {
	const timeoutMs = opts.timeoutMs ?? 500;
	const source: TierClassificationSource =
		opts.kind === "laya" ? "system1-laya" : "system1-gliner";

	return {
		async classify(node: MilestoneNode): Promise<MilestoneTierClassification> {
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), timeoutMs);
			try {
				const res = await fetch(opts.endpoint, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						text: `${node.title}\n\n${node.spec}`,
						labels: ["low", "mid", "high"],
						metadata: { id: node.id, deps: node.dependsOn.length },
					}),
					signal: ctrl.signal,
				});
				if (!res.ok) return classifyMilestoneHeuristic(node);
				const data = (await res.json()) as {
					label?: string;
					tier?: string;
					confidence?: number;
					reason?: string;
				};
				const raw = data.tier ?? data.label;
				if (raw !== "low" && raw !== "mid" && raw !== "high") {
					return classifyMilestoneHeuristic(node);
				}
				return {
					tier: raw,
					source,
					confidence: typeof data.confidence === "number" ? data.confidence : 0.8,
					reason: data.reason ?? `classified by ${opts.kind}`,
				};
			} catch {
				return classifyMilestoneHeuristic(node);
			} finally {
				clearTimeout(timer);
			}
		},
	};
}

export async function classifyPlanMilestones(
	nodes: MilestoneNode[],
	classifier?: MilestoneClassifier,
): Promise<{ nodes: MilestoneNode[]; classifications: Record<string, MilestoneTierClassification> }> {
	const classifications: Record<string, MilestoneTierClassification> = {};
	const out: MilestoneNode[] = [];
	for (const node of nodes) {
		if (node.tier) {
			const cls: MilestoneTierClassification = {
				tier: node.tier,
				source: node.tierSource ?? "operator",
				confidence: node.tierConfidence ?? 1.0,
				reason: "pre-assigned tier",
			};
			classifications[node.id] = cls;
			out.push({ ...node, tierSource: cls.source, tierConfidence: cls.confidence });
			continue;
		}
		const cls = classifier
			? await classifier.classify(node)
			: classifyMilestoneHeuristic(node);
		classifications[node.id] = cls;
		out.push({
			...node,
			tier: cls.tier,
			tierSource: cls.source,
			tierConfidence: cls.confidence,
		});
	}
	return { nodes: out, classifications };
}

export function roleForTier(tier: MilestoneTier): "builder-low" | "builder-mid" | "builder-high" {
	if (tier === "high") return "builder-high";
	if (tier === "low") return "builder-low";
	return "builder-mid";
}

export function escalateTier(current: MilestoneTier): MilestoneTier | null {
	if (current === "low") return "mid";
	if (current === "mid") return "high";
	return null;
}

/**
 * Picks an independent cross-family reviewer seat so a model family never grades its own build.
 * Inner-loop reviews stay on Codex <-> Claude to keep Antigravity (`agy`) reserved for outer-loop work.
 */
export function selectCrossFamilyReviewerSeat(
	builderVendor: "agy" | "codex" | "claude-code" | "local" | "command" | "pi",
): string[] {
	if (builderVendor === "agy") return ["codex-high", "claude-primary"];
	if (builderVendor === "codex") return ["claude-primary", "claude-high"];
	if (builderVendor === "claude-code") return ["codex-high", "codex-primary"];
	return ["codex-high", "claude-primary"];
}

export function topologicalOrderMilestones(nodes: MilestoneNode[]): MilestoneNode[] {
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const visited = new Set<string>();
	const visiting = new Set<string>();
	const order: MilestoneNode[] = [];

	function visit(id: string) {
		if (visited.has(id)) return;
		if (visiting.has(id)) throw new Error(`milestone dependency cycle at ${id}`);
		const node = byId.get(id);
		if (!node) throw new Error(`unknown milestone dependency: ${id}`);
		visiting.add(id);
		for (const dep of node.dependsOn) visit(dep);
		visiting.delete(id);
		visited.add(id);
		order.push(node);
	}

	for (const n of nodes) visit(n.id);
	return order;
}

export async function executeMilestoneGraph(
	nodes: MilestoneNode[],
	runMilestone: (node: MilestoneNode, upstream: MilestoneResult[]) => Promise<MilestoneResult>,
	maxParallel = 10,
): Promise<Map<string, MilestoneResult>> {
	// Validates DAG acyclicity & existence of every dependency up front.
	const ordered = topologicalOrderMilestones(nodes);
	const results = new Map<string, MilestoneResult>();
	const remaining = new Map<string, MilestoneNode>(ordered.map((n) => [n.id, n]));
	const inFlight = new Set<string>();
	const limit = Math.max(1, maxParallel);

	return new Promise<Map<string, MilestoneResult>>((resolve, reject) => {
		let failed = false;

		function schedule() {
			if (failed) return;
			if (remaining.size === 0 && inFlight.size === 0) {
				resolve(results);
				return;
			}
			for (const [id, node] of remaining) {
				if (inFlight.size >= limit) break;
				if (!node.dependsOn.every((dep) => results.has(dep))) continue;

				remaining.delete(id);
				inFlight.add(id);
				const upstream = node.dependsOn.map((depId) => results.get(depId)!);
				Promise.resolve()
					.then(() => runMilestone(node, upstream))
					.then((res) => {
						inFlight.delete(id);
						results.set(id, res);
						schedule();
					})
					.catch((err) => {
						if (!failed) {
							failed = true;
							reject(err);
						}
					});
			}
		}

		schedule();
	});
}
