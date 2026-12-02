import { Plugin, WorkspaceLeaf } from "obsidian";
import { getPluginLocale, t } from "./i18n";
import { StructureView } from "./structure-view";

/** Internal: re-creates the leaf's view so Bases calls our (new) view factory again. */
type RebuildableLeaf = WorkspaceLeaf & { rebuildView?: () => Promise<void> | void };

export default class BasesStructurePlugin extends Plugin {
	async onload() {
		this.registerBasesView("structure", {
			name: t(getPluginLocale(), "basesViewName"),
			icon: "lucide-git-branch",
			factory: (controller, containerEl) =>
				new StructureView(controller, containerEl, this),
			options: () => StructureView.getViewOptions(this.app),
		});
		// Bases keeps already-open Structure views alive across a plugin reload, still running
		// the previous build's code. Rebuild them so a reload picks up the new code.
		this.app.workspace.onLayoutReady(() => this.rebuildOpenStructureViews());
	}

	private rebuildOpenStructureViews(): void {
		for (const leaf of this.app.workspace.getLeavesOfType("bases")) {
			if (!leaf.view.containerEl.querySelector(".bases-structure-container")) continue;
			void (leaf as RebuildableLeaf).rebuildView?.();
		}
	}
}
