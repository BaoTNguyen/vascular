/**
 * Which projects a piece of work may see. A private project sees only itself, and nothing else sees it.
 * Log search, the Chief's lists and the Chief's actions all use this one rule.
 */
export interface ProjectView {
	project: string;
	privateProjects: string[];
}

export function canSee(view: ProjectView, project: string | null): boolean {
	if (project === view.project) return true;
	if (view.privateProjects.includes(view.project)) return false;
	return project === null || !view.privateProjects.includes(project);
}

/** The SQL form of `canSee`. Pushes its parameters onto `values`. */
export function canSeeSql(view: ProjectView, values: unknown[], column = "project"): string {
	const own = `${column} = $${values.push(view.project)}`;
	if (view.privateProjects.includes(view.project)) return own;
	return `(${own} OR ${column} IS NULL OR ${column} <> ALL($${values.push(view.privateProjects)}::text[]))`;
}

const PRIVATE_THREAD = "private:";

/**
 * A Chief thread is one long conversation: whatever is said in it stays readable in it.
 * So each private project gets a thread of its own, whichever thread the caller asked for.
 */
export function chiefThreadFor(threadId: string, project: string, privateProjects: string[]): string {
	if (privateProjects.includes(project)) return `${PRIVATE_THREAD}${project}`;
	if (threadId.startsWith(PRIVATE_THREAD) && threadId !== `${PRIVATE_THREAD}${project}`) {
		throw new Error(`thread "${threadId}" belongs to another project`);
	}
	return threadId;
}
