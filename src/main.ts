import { ItemView, Plugin, WorkspaceLeaf } from "obsidian";
import { getPluginLocale, t } from "./i18n";
import { StructureView, type QuickAddKind } from "./structure-view";

/** Internal: re-creates the leaf's view so Bases calls our (new) view factory again. */
type RebuildableLeaf = WorkspaceLeaf & { rebuildView?: () => Promise<void> | void };

export default class BasesStructurePlugin extends Plugin {
	/** Live Structure views (they add/remove themselves), used to route commands. */
	readonly structureViews = new Set<StructureView>();

	async onload() {
		const loc = getPluginLocale();
		this.registerBasesView("structure", {
			name: t(loc, "basesViewName"),
			icon: "lucide-git-branch",
			factory: (controller, containerEl) =>
				new StructureView(controller, containerEl, this),
			options: () => StructureView.getViewOptions(this.app),
		});
		this.addQuickAddCommand("add-sibling-note", t(loc, "cmdAddSibling"), "sibling");
		this.addQuickAddCommand("add-child-note", t(loc, "cmdAddChild"), "child");
		// Bases keeps already-open Structure views alive across a plugin reload, still running
		// the previous build's code. Rebuild them so a reload picks up the new code.
		this.app.workspace.onLayoutReady(() => this.rebuildOpenStructureViews());
	}

	/** No default hotkey (assign one in Settings → Hotkeys); Enter/Tab work inside the tree. */
	private addQuickAddCommand(id: string, name: string, kind: QuickAddKind): void {
		this.addCommand({
			id,
			name,
			checkCallback: (checking) => {
				const view = this.findActiveStructureView();
				if (!view?.hasActionRow()) return false;
				if (!checking) view.addNoteFromSelection(kind);
				return true;
			},
		});
	}

	/** The Structure view holding focus, else the one in the active leaf. */
	private findActiveStructureView(): StructureView | null {
		for (const view of this.structureViews) {
			if (view.containsFocus()) return view;
		}
		const activeEl = this.app.workspace.getActiveViewOfType(ItemView)?.containerEl;
		if (!activeEl) return null;
		for (const view of this.structureViews) {
			if (view.isInside(activeEl)) return view;
		}
		return null;
	}

	private rebuildOpenStructureViews(): void {
		for (const leaf of this.app.workspace.getLeavesOfType("bases")) {
			if (!leaf.view.containerEl.querySelector(".bases-structure-container")) continue;
			void (leaf as RebuildableLeaf).rebuildView?.();
		}
	}
}
