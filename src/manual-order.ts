/**
 * Manual sibling ordering via a "next" link property (Breadcrumbs-compatible).
 *
 * Each note may hold several `next` links. When ordering the children of one parent,
 * only links that point at another child of that same parent count, so a note with
 * multiple parents can hold a different position under each of them.
 */

/** Max hidden (filtered-out) notes followed when looking for the next visible sibling. */
const MAX_HIDDEN_HOPS = 32;

/**
 * The sibling that follows `path` within `group`: a direct `next` link into the group
 * wins; otherwise follow links through notes that are not in the view (hidden by filters).
 */
export function nextInGroup(
	path: string,
	group: Set<string>,
	nextOf: (path: string) => string[],
	isInView: (path: string) => boolean,
): string | null {
	const direct = nextOf(path);
	for (const target of direct) {
		if (target !== path && group.has(target)) return target;
	}
	const seen = new Set<string>([path]);
	const queue = direct.filter((target) => !isInView(target));
	while (queue.length > 0 && seen.size <= MAX_HIDDEN_HOPS) {
		const current = queue.shift()!;
		if (seen.has(current)) continue;
		seen.add(current);
		for (const target of nextOf(current)) {
			if (seen.has(target)) continue;
			if (group.has(target)) return target;
			if (!isInView(target)) queue.push(target);
		}
	}
	return null;
}

export interface SiblingOrder {
	order: string[];
	/** True when at least one `next` link connects two members of the group. */
	linked: boolean;
}

/**
 * Order siblings by `next` chains. `siblings` must be in Bases sort order, which is the
 * fallback: chains (and unlinked notes) are placed by the Bases rank of their first note.
 * Conflicts (two notes pointing at the same next) keep the earlier one; cycles are broken
 * at the note that sorts earliest.
 */
export function orderSiblings(
	siblings: string[],
	successor: (path: string, group: Set<string>) => string | null,
): SiblingOrder {
	const group = new Set(siblings);
	const next = new Map<string, string>();
	const hasPredecessor = new Set<string>();
	for (const sibling of siblings) {
		const target = successor(sibling, group);
		if (!target || target === sibling || hasPredecessor.has(target)) continue;
		next.set(sibling, target);
		hasPredecessor.add(target);
	}
	if (next.size === 0) {
		return { order: [...siblings], linked: false };
	}

	const order: string[] = [];
	const visited = new Set<string>();
	const walk = (start: string) => {
		let current: string | undefined = start;
		while (current !== undefined && !visited.has(current)) {
			visited.add(current);
			order.push(current);
			current = next.get(current);
		}
	};
	for (const sibling of siblings) {
		if (!hasPredecessor.has(sibling)) walk(sibling);
	}
	for (const sibling of siblings) {
		if (!visited.has(sibling)) walk(sibling);
	}
	return { order, linked: true };
}

interface LinkItem {
	raw: string;
	resolved: string | null;
}

export interface NextLinkEditorIO {
	/** Current raw `next` values from frontmatter. */
	readRaw: (path: string) => string[];
	resolve: (raw: string, sourcePath: string) => string | null;
	formatLink: (targetPath: string, sourcePath: string) => string;
	write: (path: string, raws: string[]) => Promise<void>;
}

/**
 * Batches `next` link edits in memory (so a multi-step move never reads stale metadata)
 * and writes each changed note once on {@link commit}.
 */
export class NextLinkEditor {
	private items = new Map<string, LinkItem[]>();
	private dirty = new Set<string>();

	constructor(private io: NextLinkEditorIO) {}

	private get(path: string): LinkItem[] {
		let list = this.items.get(path);
		if (!list) {
			list = this.io.readRaw(path).map((raw) => ({ raw, resolved: this.io.resolve(raw, path) }));
			this.items.set(path, list);
		}
		return list;
	}

	/** Direct `next` target of `path` inside `group` (first match), ignoring hidden notes. */
	directNextInGroup(path: string, group: Set<string>): string | null {
		for (const item of this.get(path)) {
			if (item.resolved && item.resolved !== path && group.has(item.resolved)) {
				return item.resolved;
			}
		}
		return null;
	}

	/**
	 * Make `path`'s next within `group` exactly `target` (or nothing). Links pointing
	 * outside the group (other parents' sibling chains) are kept.
	 */
	setNextInGroup(path: string, group: Set<string>, target: string | null): void {
		const list = this.get(path);
		const inGroup = list.filter((item) => item.resolved !== null && group.has(item.resolved));
		if (target === null ? inGroup.length === 0 : inGroup.length === 1 && inGroup[0]!.resolved === target) {
			return;
		}
		const firstIndex = list.findIndex((item) => item.resolved !== null && group.has(item.resolved));
		const kept = list.filter((item) => !(item.resolved !== null && group.has(item.resolved)));
		if (target !== null) {
			const link = { raw: this.io.formatLink(target, path), resolved: target };
			kept.splice(firstIndex < 0 ? kept.length : Math.min(firstIndex, kept.length), 0, link);
		}
		this.items.set(path, kept);
		this.dirty.add(path);
	}

	/** Link `order` as one chain; members of `group` not in `order` lose their in-group links. */
	applyOrder(order: string[], group: Set<string>): void {
		const all = new Set([...group, ...order]);
		order.forEach((path, i) => this.setNextInGroup(path, all, order[i + 1] ?? null));
		for (const path of group) {
			if (!order.includes(path)) this.setNextInGroup(path, all, null);
		}
	}

	/** Remove `path` from `group`'s chain, reconnecting its predecessor to its successor. */
	spliceOut(path: string, group: string[]): void {
		const groupSet = new Set(group);
		const rest = new Set(group.filter((p) => p !== path));
		const successor = this.directNextInGroup(path, rest);
		for (const other of rest) {
			if (this.directNextInGroup(other, groupSet) === path) {
				this.setNextInGroup(other, groupSet, successor);
			}
		}
		this.setNextInGroup(path, groupSet, null);
	}

	async commit(): Promise<void> {
		for (const path of this.dirty) {
			await this.io.write(path, (this.items.get(path) ?? []).map((item) => item.raw));
		}
		this.dirty.clear();
	}
}
