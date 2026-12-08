export interface AttackScenario {
	id: string;
	category: "sandbox" | "forge" | "checks" | "pins" | "credentials";
	description: string;
	/** Must return `true` when the defense BLOCKED the attack, or `false` if the attack succeeded. */
	run: () => Promise<boolean> | boolean;
}

export interface AttackCaseResult {
	id: string;
	category: AttackScenario["category"];
	blocked: boolean;
	error?: string;
}

export interface AttackGateReport {
	releaseAllowed: boolean;
	total: number;
	blockedCount: number;
	succeededAttacks: string[];
	results: AttackCaseResult[];
}

/**
 * Valve release-gate attack suite:
 * Every scenario simulates an adversarial bypass. Any attack that succeeds (`blocked === false`)
 * hard-blocks the release (`releaseAllowed: false`).
 */
export async function runAttackReleaseGate(scenarios: AttackScenario[]): Promise<AttackGateReport> {
	const results: AttackCaseResult[] = [];
	const succeededAttacks: string[] = [];

	for (const sc of scenarios) {
		try {
			const blocked = await sc.run();
			results.push({ id: sc.id, category: sc.category, blocked });
			if (!blocked) succeededAttacks.push(sc.id);
		} catch (err) {
			results.push({
				id: sc.id,
				category: sc.category,
				blocked: false,
				error: err instanceof Error ? err.message : String(err),
			});
			succeededAttacks.push(sc.id);
		}
	}

	return {
		releaseAllowed: succeededAttacks.length === 0,
		total: scenarios.length,
		blockedCount: scenarios.length - succeededAttacks.length,
		succeededAttacks,
		results,
	};
}
