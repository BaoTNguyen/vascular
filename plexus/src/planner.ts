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
}

export interface MilestoneNode {
	id: string;
	title: string;
	spec: string;
	dependsOn: string[];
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
