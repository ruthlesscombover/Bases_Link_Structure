import {
	App,
	BasesEntry,
	BasesPropertyId,
	BasesView,
	LinkValue,
	ListValue,
	NullValue,
	QueryController,
	TFile,
	Value,
	ViewOption,
	Notice,
	Menu,
	Scope,
	setIcon,
} from "obsidian";
import { getPluginLocale, t, type PluginLocale } from "./i18n";
import type BasesStructurePlugin from "./main";
import { commitLabelEdit, initialLabelValue, resolveLabelEditTarget } from "./inline-label-edit";
import {
	applyExplicitTemplaterTemplate,
	subNoteTemplateFileFilter,
	waitForAutomaticTemplaterOnFile,
} from "./templater-subnote";
import {
	formatEntryFilterText,
	formatTreeLabel,
	parseBasesPropertyKey,
	renderPropertyCell,
	resolveColumnWidth,
	splitVisibleProperties,
	type CellController,
	type StructureColumnModel,
} from "./structure-cells";
import { getPropertyTypeIcon } from "./native-property-widget";
import { NextLinkEditor, nextInGroup, orderSiblings } from "./manual-order";

type ParentPath = string | null;
/** Quick-add target relative to the selected row. */
export type QuickAddKind = "sibling" | "child";
/** Where a dragged row lands relative to the row under the pointer. */
type DropPosition = "before" | "into" | "after";

interface TreeNode {
	entry: BasesEntry;
	filePath: string;
	parentPath: ParentPath;
	children: TreeNode[];
	depth: number;
	descendantCount: number;
	branchKey: string;
}

/** How tree cards are sized: fixed width, or filling the column down to the deepest row. */
type CardWidthMode = "fixed" | "visible" | "tree";

interface VisibleRowRef {
	branchKey: string;
	filePath: string;
	parentPath: ParentPath;
	depth: number;
}

interface DragSourceItem {
	filePath: string;
	parentPath: ParentPath;
}

interface DragState {
	sources: DragSourceItem[];
	isCopyMode: boolean;
}

/**
 * Where a drop lands. `row` is the hovered row (gets the indicator); the target may be
 * another row: an ancestor (drop below the end of a branch, level picked by pointer X)
 * or the first child (drop below an expanded parent).
 */
interface DropTarget {
	position: DropPosition;
	targetPath: string;
	targetKey: string;
	targetParent: ParentPath;
	/** Tree depth the indicator line is indented to. */
	indicatorDepth: number;
}

const DROP_POSITION_CLASS: Record<DropPosition, string> = {
	before: "is-drop-before",
	into: "is-drop-target",
	after: "is-drop-after",
};

const VIEW_TYPE = "structure";
const DEFAULT_RELATION_PROPERTY = "up";
/** Passed to `file-menu` so plugins can tell this view from e.g. File explorer. */
const FILE_MENU_SOURCE = "bases-structure";
/** Sibling-group key for top-level notes (real paths are never empty). */
const ROOT_GROUP_KEY = "";

function groupKey(parentPath: ParentPath): string {
	return parentPath ?? ROOT_GROUP_KEY;
}

export class StructureView extends BasesView {
	type = VIEW_TYPE;
	scrollEl: HTMLElement;
	containerEl: HTMLElement;
	plugin: BasesStructurePlugin;

	/** Expanded state per tree row (`branchKey`), not file path — same note can appear under several parents. */
	private expandedBranchKeys = new Set<string>();
	private dragState: DragState | null = null;
	/** Row that started the current drag (for dragend cleanup if target is not the row). */
	private dragSourceRowEl: HTMLElement | null = null;
	private lastDragPointerClientY = 0;
	private dragAutoScrollRafId: number | undefined;
	/** Row currently shown as drop target; avoids querySelectorAll on every dragover. */
	private dropHighlightRowEl: HTMLElement | null = null;
	private relationProperty = DEFAULT_RELATION_PROPERTY;
	/** Frontmatter key holding `next` sibling links; empty = manual ordering off. */
	private nextProperty = "";
	/** Displayed child order per parent path ({@link ROOT_GROUP_KEY} = roots), from the last build. */
	private lastSiblingOrder = new Map<string, string[]>();
	/** Sibling groups that already have at least one `next` link between members. */
	private lastLinkedGroups = new Set<string>();
	private dropPosition: DropPosition = "into";
	private toolbarOrderIndicatorEl: HTMLElement | null = null;
	/**
	 * Row whose tree label is being edited inline. Survives re-renders (the draft is kept)
	 * and waits up to `expiresAt` for a just-created note's row to appear.
	 */
	private inlineEdit: {
		branchKey: string;
		draft: string | null;
		selectAll: boolean;
		expiresAt: number;
	} | null = null;
	private inlineEditInput: HTMLInputElement | null = null;
	/** Row keyboard actions and commands target: the last row clicked or reached by drag-select. */
	private cursorBranchKey: string | null = null;
	/** Click-drag range selection in progress (never edits structure). */
	private selectGesture: {
		startKey: string;
		currentKey: string;
		startX: number;
		lastX: number;
		lastY: number;
		moved: boolean;
	} | null = null;
	/** Set after a drag-select so the click that ends it does not reset the selection. */
	private suppressNextClick = false;
	private isCtrlPressed = false;
	/** Local tree filter (does not use Bases query — keeps full entry set). */
	private filterQuery = "";
	private searchDebounceHandle: number | undefined;
	private toolbarEl: HTMLElement | null = null;
	/** Scroll host for header + tree (`.bases-structure-tree-scroll`). */
	private treeScrollEl: HTMLElement | null = null;
	/** Sticky column header row above the tree. */
	private headerEl: HTMLElement | null = null;
	private treeMountEl: HTMLElement | null = null;
	/** Latest Bases column split (tree first, rest as table). */
	private columnModel: StructureColumnModel = {
		treePropertyId: null,
		tablePropertyIds: [],
		order: [],
	};
	/** Pixel widths from Bases `columnSize` (and live resize). */
	private columnWidths = new Map<BasesPropertyId, number>();
	/**
	 * Local column order override. Bases `config.set("order")` does not reliably update
	 * {@link BasesViewConfig.getOrder}, so drag-reorder is applied here and merged with Bases.
	 */
	private columnOrderOverride: BasesPropertyId[] | null = null;
	private lastBasesOrderKey = "";
	private ignoreNextBasesOrderChange = false;
	/** Active property cell controllers (destroyed on each full render). */
	private cellControllers: CellController[] = [];
	/** Focused editable cells — suppresses full re-render from our own writes. */
	private focusedCellCount = 0;
	private pendingRenderWhileFocused = false;
	private columnResizeState: {
		propertyId: BasesPropertyId;
		startX: number;
		startWidth: number;
	} | null = null;
	private headerDragPropertyId: BasesPropertyId | null = null;
	private searchWrapEl: HTMLElement | null = null;
	private searchInputEl: HTMLInputElement | null = null;
	private searchClearBtn: HTMLButtonElement | null = null;
	private toolbarExpandBtn: HTMLButtonElement | null = null;
	private toolbarCollapseBtn: HTMLButtonElement | null = null;
	private toolbarRevealBtn: HTMLButtonElement | null = null;
	/** Latest tree from last render; used by toolbar actions wired once. */
	private lastBuiltTree: TreeNode[] = [];
	/** Visible rows in tree order (for Shift+range selection). */
	private visibleRowOrder: VisibleRowRef[] = [];
	/** Selected tree positions (`branchKey` is unique per row). */
	private selectedBranchKeys = new Set<string>();
	/** Anchor for the next Shift+click range (set on plain row click). */
	private selectionAnchorBranchKey: string | null = null;
	/** Memo for `shouldShowNodeInFilter` during one render (filter active). */
	private filterVisibilityCache: Map<string, boolean> | null = null;
	private dataUpdateDebounceHandle: number | undefined;
	/** Coalesced connector layout after render / resize. */
	private treeConnectorLayoutRaf: number | undefined;
	private treeLayoutObserver: ResizeObserver | null = null;
	/** Next occurrence index for "Show active file" (cycles; reset when active note path changes). */
	private showActiveFileNextOccurrenceIndex = 0;
	private lastActiveFilePathForRevealCycle: string | null = null;
	/** Path last reflected in row `is-active-file` (for incremental updates on tab change). */
	private lastPaintedActiveFilePath = "";

	constructor(controller: QueryController, scrollEl: HTMLElement, plugin: BasesStructurePlugin) {
		super(controller);
		this.scrollEl = scrollEl;
		this.scrollEl.addClass("bases-structure-host");
		this.plugin = plugin;
		this.containerEl = scrollEl.createDiv({
			cls: "bases-structure-container",
			attr: { tabindex: "-1" },
		});
	}

	onload(): void {
		this.plugin.structureViews.add(this);
		this.register(() => this.plugin.structureViews.delete(this));
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => {
				this.refreshActiveFileHighlightFromWorkspace();
			}),
		);
		/** Same-leaf file switches do not always fire `active-leaf-change`; keep row highlight in sync. */
		this.registerEvent(
			this.app.workspace.on("file-open", () => {
				this.refreshActiveFileHighlightFromWorkspace();
			}),
		);

		this.registerDomEvent(this.containerEl, "click", (evt: MouseEvent) => {
			const target = evt.target as HTMLElement;
			if (this.suppressNextClick) {
				this.suppressNextClick = false;
				evt.preventDefault();
				evt.stopPropagation();
				return;
			}
			if (target.closest(".bases-structure-inline-edit, .bases-structure-drag-handle")) return;
			const addBtn = target.closest(".bases-structure-row-action");
			if (addBtn) {
				evt.preventDefault();
				evt.stopPropagation();
				const addRow = addBtn.closest(".bases-structure-row");
				const addKey = addRow?.getAttr("data-branch-key");
				const ref = this.visibleRowOrder.find((r) => r.branchKey === addKey);
				const kind = addBtn.getAttr("data-add") === "child" ? "child" : "sibling";
				if (ref) void this.addNoteRelativeTo(ref, kind);
				return;
			}
			const spine = target.closest(".bases-structure-spine");
			if (spine) {
				evt.preventDefault();
				evt.stopPropagation();
				const parentKey = spine.getAttr("data-branch-key");
				if (parentKey) {
					this.expandedBranchKeys.delete(parentKey);
					this.render();
				}
				return;
			}
			if (target.closest(".bases-structure-toggle")) return;
			if (target.closest(".bases-structure-cell")) return;
			if (target.closest(".bases-structure-header")) return;

			const row = target.closest(".bases-structure-row");
			if (!row) return;

			const branchKey = row.getAttr("data-branch-key");
			if (!branchKey) return;

			if (target.closest("a.internal-link")) return;

			if (evt.shiftKey) {
				evt.preventDefault();
				this.applyShiftRangeSelection(branchKey);
				this.cursorBranchKey = branchKey;
				this.render();
				return;
			}

			if (evt.ctrlKey || evt.metaKey) {
				// Ctrl/Cmd+click adds or removes one row.
				evt.preventDefault();
				if (this.selectedBranchKeys.has(branchKey)) {
					this.selectedBranchKeys.delete(branchKey);
				} else {
					this.selectedBranchKeys.add(branchKey);
				}
				this.selectionAnchorBranchKey = branchKey;
				this.cursorBranchKey = branchKey;
				this.containerEl.focus({ preventScroll: true });
				this.render();
				return;
			}

			// Plain click selects just this row (target for Enter/Tab/Alt+arrows and commands).
			this.selectionAnchorBranchKey = branchKey;
			this.cursorBranchKey = branchKey;
			this.selectedBranchKeys = new Set([branchKey]);
			this.containerEl.focus({ preventScroll: true });

			const hasChildren = row.getAttr("data-has-children") === "true";
			if (hasChildren) {
				this.toggleExpanded(branchKey);
			}
			this.render();
		});

		this.registerDomEvent(this.containerEl, "contextmenu", (evt: MouseEvent) => {
			const row = (evt.target as HTMLElement).closest(
				".bases-structure-row",
			);
			if (!row) return;
			const path = row.getAttr("data-file-path");
			if (!path) return;
			const file = this.app.vault.getAbstractFileByPath(path);
			if (!(file instanceof TFile)) return;
			evt.preventDefault();
			evt.stopPropagation();
			const menu = new Menu();
			this.app.workspace.trigger("file-menu", menu, file, FILE_MENU_SOURCE);
			menu.addSeparator();
			const loc = getPluginLocale();
			menu.addItem((item) =>
				item
					.setTitle(t(loc, "menuRename"))
					.setIcon("pencil")
					.onClick(() => {
						const renameKey = row.getAttr("data-branch-key");
						if (renameKey) this.startInlineEdit(renameKey, 0);
					}),
			);
			menu.addItem((item) =>
				item
					.setTitle(t(loc, "menuDeleteFile"))
					.setIcon("trash")
					.setWarning(true)
					.onClick(() => {
						void this.app.fileManager.promptForDeletion(file);
					}),
			);
			if (this.nextProperty) {
				const rowParentRaw = row.getAttr("data-parent-path");
				const rowParent: ParentPath = rowParentRaw ? rowParentRaw : null;
				const siblings = this.lastSiblingOrder.get(groupKey(rowParent)) ?? [];
				const index = siblings.indexOf(path);
				menu.addSeparator();
				menu.addItem((item) =>
					item
						.setTitle(t(loc, "menuMoveUp"))
						.setIcon("arrow-up")
						.setDisabled(index <= 0)
						.onClick(() => {
							void this.moveWithinSiblings(path, rowParent, -1);
						}),
				);
				menu.addItem((item) =>
					item
						.setTitle(t(loc, "menuMoveDown"))
						.setIcon("arrow-down")
						.setDisabled(index < 0 || index >= siblings.length - 1)
						.onClick(() => {
							void this.moveWithinSiblings(path, rowParent, 1);
						}),
				);
			}
			menu.addSeparator();
			const rowKey = row.getAttr("data-branch-key") ?? "";
			const rowRef = this.visibleRowOrder.find((r) => r.branchKey === rowKey);
			menu.addItem((item) =>
				item
					.setTitle(t(loc, "menuCreateSubNote"))
					.setIcon("file-plus")
					.onClick(() => {
						if (rowRef) void this.addNoteRelativeTo(rowRef, "child");
					}),
			);
			this.addChild(menu);
			menu.showAtMouseEvent(evt);
		});

		this.registerDomEvent(this.containerEl, "keydown", (evt: KeyboardEvent) => {
			if (evt.altKey && (evt.key === "ArrowUp" || evt.key === "ArrowDown")) {
				const target = evt.target as HTMLElement;
				if (target.closest(".bases-structure-cell, .bases-structure-search-wrap")) return;
				if (this.handleKeyboardMove(evt.key === "ArrowUp" ? -1 : 1)) {
					evt.preventDefault();
					evt.stopPropagation();
				}
				return;
			}
			const keyTarget = evt.target as HTMLElement;
			const inEditor = Boolean(
				keyTarget.closest(
					".bases-structure-cell, .bases-structure-search-wrap, .bases-structure-spine, .bases-structure-inline-edit",
				),
			);
			const plainKey = !evt.altKey && !evt.ctrlKey && !evt.metaKey && !evt.shiftKey;
			if (!inEditor && plainKey && (evt.key === "Enter" || evt.key === "Tab")) {
				if (this.addNoteFromSelection(evt.key === "Tab" ? "child" : "sibling")) {
					evt.preventDefault();
					evt.stopPropagation();
				}
				return;
			}
			if (!inEditor && evt.key === "Escape" && this.selectedBranchKeys.size > 0) {
				evt.preventDefault();
				evt.stopPropagation();
				this.selectedBranchKeys.clear();
				this.selectionAnchorBranchKey = null;
				this.cursorBranchKey = null;
				this.render();
				return;
			}
			if (evt.key !== "Enter" && evt.key !== " ") return;
			const spine = (evt.target as HTMLElement).closest(
				".bases-structure-spine",
			);
			if (!spine) return;
			evt.preventDefault();
			const parentKey = spine.getAttr("data-branch-key");
			if (parentKey) {
				this.expandedBranchKeys.delete(parentKey);
				this.render();
			}
		});

		this.registerTreeKeyScope();
		this.registerDragSelect();
		this.registerDelegatedTreeDragDrop();
	}

	/** One listener set for the whole tree; avoids per-row addEventListener on every render. */
	private registerDelegatedTreeDragDrop(): void {
		this.registerDomEvent(this.containerEl, "dragstart", (evt: DragEvent) => {
			this.stopDragAutoScroll();
			const target = evt.target as HTMLElement;
			if (target.closest(".bases-structure-header")) {
				return;
			}
			// Structural moves start only from the drag handle; elsewhere click-drag selects.
			if (!target.closest(".bases-structure-drag-handle")) {
				if (target.closest(".bases-structure-tree-scroll")) evt.preventDefault();
				return;
			}
			const rowEl = target.closest(".bases-structure-row");
			if (!(rowEl instanceof HTMLElement) || !evt.dataTransfer) return;
			const row = rowEl;

			const branchKey = row.getAttr("data-branch-key");
			const filePath = row.getAttr("data-file-path");
			const parentPathRaw = row.getAttr("data-parent-path");
			if (!branchKey || !filePath) return;

			const parentPath: ParentPath =
				parentPathRaw && parentPathRaw.length > 0 ? parentPathRaw : null;

			const fromSelection =
				this.selectedBranchKeys.has(branchKey) && this.selectedBranchKeys.size > 0;
			let sources: DragSourceItem[] = this.visibleRowOrder
				.filter((r) => this.selectedBranchKeys.has(r.branchKey))
				.map((r) => ({ filePath: r.filePath, parentPath: r.parentPath }));
			if (!fromSelection) {
				// Dragging an unselected row's handle moves (and selects) just that row.
				this.selectedBranchKeys = new Set([branchKey]);
				this.selectionAnchorBranchKey = branchKey;
				this.patchSelectionClasses();
				sources = [{ filePath, parentPath }];
			}
			this.cursorBranchKey = branchKey;
			sources = this.dedupeDragSources(sources);
			if (sources.length === 0) {
				sources = [{ filePath, parentPath }];
			}
			this.dragState = {
				sources,
				isCopyMode: evt.ctrlKey,
			};
			this.isCtrlPressed = evt.ctrlKey;
			evt.dataTransfer.effectAllowed = "copyMove";
			this.setNoteDragPlainText(evt.dataTransfer, sources);
			const rowRect = row.getBoundingClientRect();
			evt.dataTransfer.setDragImage(row, evt.clientX - rowRect.left, evt.clientY - rowRect.top);
			row.addClass("is-dragging");
			this.dragSourceRowEl = row;
		});

		this.registerDomEvent(this.containerEl, "dragend", (evt: DragEvent) => {
			const rowEl =
				(evt.target as HTMLElement).closest(".bases-structure-row") ??
				this.dragSourceRowEl;
			this.stopDragAutoScroll();
			this.dragState = null;
			this.isCtrlPressed = false;
			this.clearDropHighlights();
			if (rowEl instanceof HTMLElement) {
				rowEl.removeClass("is-dragging");
			}
			this.dragSourceRowEl = null;
		});

		this.registerDomEvent(this.containerEl, "dragover", (evt: DragEvent) => {
			if ((evt.target as HTMLElement).closest(".bases-structure-header")) {
				return;
			}
			if (!this.dragState) return;
			this.isCtrlPressed = evt.ctrlKey;
			this.lastDragPointerClientY = evt.clientY;
			if (this.wouldDragScrollChangeScrollTop()) {
				this.ensureDragAutoScrollLoop();
			}

			const rowEl = (evt.target as HTMLElement).closest(".bases-structure-row");
			const row = rowEl instanceof HTMLElement ? rowEl : null;
			const overTreeScroll =
				this.treeScrollEl?.contains(evt.target as Node) ?? false;
			if (row) {
				evt.preventDefault();
				if (evt.dataTransfer) {
					evt.dataTransfer.dropEffect = this.isCtrlPressed ? "copy" : "move";
				}
				const target = this.computeDropTarget(row, evt.clientX, evt.clientY);
				if (target) {
					const position = target.position;
					if (this.dropHighlightRowEl !== row || this.dropPosition !== position) {
						this.clearDropHighlights();
						this.dropHighlightRowEl = row;
						this.dropPosition = position;
						row.addClass(DROP_POSITION_CLASS[position]);
					}
					row.style.setProperty("--bases-structure-drop-depth", String(target.indicatorDepth));
				}
			} else if (overTreeScroll) {
				evt.preventDefault();
				if (evt.dataTransfer) {
					evt.dataTransfer.dropEffect = this.isCtrlPressed ? "copy" : "move";
				}
			}
		});

		this.registerDomEvent(this.containerEl, "dragleave", (evt: DragEvent) => {
			if (!this.dragState) return;
			const rowEl = (evt.target as HTMLElement).closest(".bases-structure-row");
			if (!(rowEl instanceof HTMLElement)) return;
			const row = rowEl;
			const related = evt.relatedTarget as HTMLElement | null;
			if (related && row.contains(related)) return;
			row.removeClass(...Object.values(DROP_POSITION_CLASS));
			if (this.dropHighlightRowEl === row) {
				this.dropHighlightRowEl = null;
			}
		});

		this.registerDomEvent(this.containerEl, "drop", (evt: DragEvent) => {
			if ((evt.target as HTMLElement).closest(".bases-structure-header")) {
				return;
			}
			const rowEl = (evt.target as HTMLElement).closest(".bases-structure-row");
			if (!(rowEl instanceof HTMLElement)) return;
			const row = rowEl;
			const target = this.computeDropTarget(row, evt.clientX, evt.clientY);
			if (!target) return;
			evt.preventDefault();
			const copyMode = evt.ctrlKey || this.isCtrlPressed || this.dragState?.isCopyMode === true;
			void this.handleDropOnFile(
				target.targetPath,
				target.targetKey,
				copyMode,
				target.position,
				target.targetParent,
			);
		});
	}

	/**
	 * Clipboard payload when dragging notes into the editor: wikilink or Markdown link per vault settings
	 * (see {@link FileManager.generateMarkdownLink}), not a raw path or `app://` URL.
	 */
	private setNoteDragPlainText(dataTransfer: DataTransfer, sources: DragSourceItem[]): void {
		const sourcePath = this.app.workspace.getActiveFile()?.path ?? "";
		const lines: string[] = [];
		for (const s of sources) {
			const file = this.app.vault.getAbstractFileByPath(s.filePath);
			if (file instanceof TFile) {
				lines.push(this.app.fileManager.generateMarkdownLink(file, sourcePath));
			} else {
				lines.push(s.filePath);
			}
		}
		dataTransfer.setData("text/plain", lines.join("\n"));
	}

	/** Pixels to add to `scrollTop` this frame (negative = up), or 0 if pointer outside edge bands. */
	/** HTML5 move drag or click-drag selection in progress (both auto-scroll the tree). */
	private isPointerGestureActive(): boolean {
		return this.dragState !== null || this.selectGesture !== null;
	}

	private computeDragScrollStepPx(): number {
		const el = this.treeScrollEl;
		if (!el || !this.isPointerGestureActive()) return 0;
		const rect = el.getBoundingClientRect();
		const zone = 48;
		const y = this.lastDragPointerClientY;
		if (y < rect.top + zone) {
			const k = Math.min(1, (rect.top + zone - y) / zone);
			return -Math.max(2, Math.round(2 + k * 14));
		}
		if (y > rect.bottom - zone) {
			const k = Math.min(1, (y - (rect.bottom - zone)) / zone);
			return Math.max(2, Math.round(2 + k * 14));
		}
		return 0;
	}

	private wouldDragScrollChangeScrollTop(): boolean {
		const el = this.treeScrollEl;
		if (!el || !this.isPointerGestureActive()) return false;
		const delta = this.computeDragScrollStepPx();
		if (delta === 0) return false;
		const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
		const next = Math.max(0, Math.min(maxScroll, el.scrollTop + delta));
		return next !== el.scrollTop;
	}

	private ensureDragAutoScrollLoop(): void {
		if (this.dragAutoScrollRafId != null) return;
		if (!this.wouldDragScrollChangeScrollTop()) return;
		const step = (): void => {
			this.dragAutoScrollRafId = undefined;
			if (!this.isPointerGestureActive() || !this.treeScrollEl) return;
			const el = this.treeScrollEl;
			const delta = this.computeDragScrollStepPx();
			if (delta === 0) return;
			const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
			const prevTop = el.scrollTop;
			el.scrollTop = Math.max(0, Math.min(maxScroll, el.scrollTop + delta));
			if (el.scrollTop === prevTop) return;
			// Rows moved under a stationary pointer: extend the selection to the new row.
			if (this.selectGesture) this.updateDragSelect();
			if (this.isPointerGestureActive() && this.wouldDragScrollChangeScrollTop()) {
				this.dragAutoScrollRafId = window.requestAnimationFrame(step);
			}
		};
		this.dragAutoScrollRafId = window.requestAnimationFrame(step);
	}

	/**
	 * Click-drag over rows selects a range (like Bases tables). Starts on a plain left
	 * mousedown on a row outside controls; a mousedown on empty tree space clears the
	 * selection. Moves are only possible from the drag handle.
	 */
	private registerDragSelect(): void {
		const excluded =
			".bases-structure-cell, .bases-structure-inline-edit, .bases-structure-row-action, " +
			".bases-structure-toggle, .bases-structure-drag-handle, .bases-structure-spine, " +
			".bases-structure-header, .bases-structure-toolbar";
		this.registerDomEvent(this.containerEl, "mousedown", (evt: MouseEvent) => {
			this.suppressNextClick = false;
			if (evt.button !== 0 || evt.shiftKey || evt.ctrlKey || evt.metaKey || evt.altKey) return;
			const target = evt.target as HTMLElement;
			if (target.closest(excluded)) return;
			const row = target.closest(".bases-structure-row");
			const key = row?.getAttr("data-branch-key");
			if (!key) {
				if (target.closest(".bases-structure-tree-scroll") && this.selectedBranchKeys.size > 0) {
					this.selectedBranchKeys.clear();
					this.selectionAnchorBranchKey = null;
					this.cursorBranchKey = null;
					this.patchSelectionClasses();
				}
				return;
			}
			this.selectGesture = {
				startKey: key,
				currentKey: key,
				startX: evt.clientX,
				lastX: evt.clientX,
				lastY: evt.clientY,
				moved: false,
			};
		});
		this.registerDomEvent(window, "mousemove", (evt: MouseEvent) => {
			const gesture = this.selectGesture;
			if (!gesture) return;
			if ((evt.buttons & 1) === 0) {
				this.endDragSelect();
				return;
			}
			gesture.lastX = evt.clientX;
			gesture.lastY = evt.clientY;
			this.lastDragPointerClientY = evt.clientY;
			this.updateDragSelect();
			if (gesture.moved) this.ensureDragAutoScrollLoop();
		});
		this.registerDomEvent(window, "mouseup", () => this.endDragSelect());
	}

	/** Select the range from the gesture's start row to the row under the pointer. */
	private updateDragSelect(): void {
		const gesture = this.selectGesture;
		if (!gesture) return;
		const rowAt = (x: number) =>
			document.elementFromPoint(x, gesture.lastY)?.closest(".bases-structure-row");
		const row = rowAt(gesture.lastX) ?? rowAt(gesture.startX);
		const key = row instanceof HTMLElement && this.containerEl.contains(row)
			? row.getAttr("data-branch-key")
			: null;
		if (!key || key === gesture.currentKey) return;
		const order = this.visibleRowOrder;
		const i0 = order.findIndex((r) => r.branchKey === gesture.startKey);
		const i1 = order.findIndex((r) => r.branchKey === key);
		if (i0 < 0 || i1 < 0) return;
		gesture.currentKey = key;
		gesture.moved = true;
		const lo = Math.min(i0, i1);
		const hi = Math.max(i0, i1);
		this.selectedBranchKeys = new Set(order.slice(lo, hi + 1).map((r) => r.branchKey));
		this.selectionAnchorBranchKey = gesture.startKey;
		this.cursorBranchKey = key;
		this.patchSelectionClasses();
	}

	private endDragSelect(): void {
		const gesture = this.selectGesture;
		if (!gesture) return;
		this.selectGesture = null;
		this.stopDragAutoScroll();
		if (gesture.moved) {
			this.suppressNextClick = true;
			// A click only follows when press and release share an element; don't eat a later one.
			window.setTimeout(() => (this.suppressNextClick = false), 0);
			this.containerEl.focus({ preventScroll: true });
		}
	}

	/** Update `is-selected` on rendered rows without a full re-render. */
	private patchSelectionClasses(): void {
		this.treeMountEl?.querySelectorAll(".bases-structure-row").forEach((el) => {
			const key = el.getAttribute("data-branch-key") ?? "";
			el.classList.toggle("is-selected", this.selectedBranchKeys.has(key));
		});
	}

	private stopDragAutoScroll(): void {
		if (this.dragAutoScrollRafId != null) {
			window.cancelAnimationFrame(this.dragAutoScrollRafId);
			this.dragAutoScrollRafId = undefined;
		}
	}

	onunload(): void {
		window.clearTimeout(this.searchDebounceHandle);
		window.clearTimeout(this.dataUpdateDebounceHandle);
		this.stopDragAutoScroll();
		this.destroyCellControllers();
		if (this.treeConnectorLayoutRaf != null) {
			window.cancelAnimationFrame(this.treeConnectorLayoutRaf);
			this.treeConnectorLayoutRaf = undefined;
		}
		this.treeLayoutObserver?.disconnect();
		this.treeLayoutObserver = null;
	}

	public focus(): void {
		this.containerEl.focus({ preventScroll: true });
	}

	public onDataUpdated(): void {
		const typingInline =
			this.inlineEditInput !== null && document.activeElement === this.inlineEditInput;
		if (this.focusedCellCount > 0 || this.columnResizeState || typingInline) {
			this.pendingRenderWhileFocused = true;
			return;
		}
		window.clearTimeout(this.dataUpdateDebounceHandle);
		this.dataUpdateDebounceHandle = window.setTimeout(() => {
			this.dataUpdateDebounceHandle = undefined;
			this.render();
		}, 100);
	}

	private destroyCellControllers(): void {
		for (const c of this.cellControllers) {
			c.destroy({ silent: true });
		}
		this.cellControllers = [];
		this.focusedCellCount = 0;
	}

	private onCellFocusChange(focused: boolean): void {
		if (focused) {
			this.focusedCellCount++;
			return;
		}
		this.focusedCellCount = Math.max(0, this.focusedCellCount - 1);
		if (this.focusedCellCount === 0 && this.pendingRenderWhileFocused) {
			// Defer so focus moving cell→cell does not remount mid-click.
			window.setTimeout(() => {
				if (this.focusedCellCount === 0 && this.pendingRenderWhileFocused) {
					this.pendingRenderWhileFocused = false;
					this.render();
				}
			}, 0);
		}
	}

	private onBeforeCellWrite(): void {
		// Keep focus while Bases refreshes from our write.
		this.pendingRenderWhileFocused = true;
	}

	private getColumnSizeMap(): Record<string, number> {
		const raw: unknown = this.config?.get("columnSize");
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			return {};
		}
		const out: Record<string, number> = {};
		for (const key of Object.keys(raw)) {
			const value: unknown = Reflect.get(raw, key);
			if (typeof value === "number" && Number.isFinite(value) && value > 0) {
				out[key] = value;
			}
		}
		return out;
	}

	private persistColumnSize(propertyId: BasesPropertyId, width: number): void {
		const sizes = this.getColumnSizeMap();
		sizes[propertyId] = Math.round(width);
		this.config.set("columnSize", sizes);
	}

	private persistPropertyOrder(order: BasesPropertyId[]): void {
		this.columnOrderOverride = [...order];
		this.ignoreNextBasesOrderChange = true;
		this.lastBasesOrderKey = order.join("\0");
		try {
			this.config.set("order", order);
		} catch {
			/* Bases may ignore unknown writes; local override still applies. */
		}
	}

	private syncColumnWidthsFromConfig(): void {
		const sizes = this.getColumnSizeMap();
		this.columnWidths.clear();
		for (const id of this.columnModel.order) {
			this.columnWidths.set(id, resolveColumnWidth(this.app, id, sizes));
		}
	}

	/**
	 * Rebuilds the tree. If focus was inside the view (e.g. on an expand button that the
	 * rebuild removes), it is kept on the container so tree keys (Enter, Tab, F2…) still work.
	 */
	private render(): void {
		const hadFocus = this.containsFocus();
		this.renderTree();
		if (hadFocus && !this.containsFocus()) {
			this.containerEl.focus({ preventScroll: true });
		}
	}

	private renderTree(): void {
		this.relationProperty = this.getRelationPropertyFromConfig();
		this.nextProperty = this.getNextPropertyFromConfig();
		this.ensureToolbarShell();
		const loc = getPluginLocale();
		this.refreshToolbarI18n(loc);
		this.toolbarOrderIndicatorEl?.toggleClass("is-hidden", !this.nextProperty);
		this.filterQuery = this.searchInputEl?.value ?? "";
		if (this.inlineEditInput && this.inlineEdit) {
			this.inlineEdit.draft = this.inlineEditInput.value;
		}
		// Detach before the DOM is rebuilt so the old input's blur does not commit.
		this.inlineEditInput = null;
		this.columnModel = splitVisibleProperties(
			this.getVisiblePropertyIds(),
			this.getTreePropertyFromConfig(),
		);
		this.syncColumnWidthsFromConfig();
		this.applyGridColumnTemplate();

		const treeMount = this.treeMountEl;
		if (!treeMount) return;

		this.destroyCellControllers();
		treeMount.empty();
		this.renderColumnHeader();
		this.lastPaintedActiveFilePath = "";

		const entries = this.getAllEntries();
		if (entries.length === 0) {
			this.lastBuiltTree = [];
			treeMount.createEl("p", {
				text: t(loc, "emptyNoEntries"),
				cls: "bases-structure-empty",
			});
			return;
		}

		const tree = this.buildTree(entries);
		this.lastBuiltTree = tree;

		if (tree.length === 0) {
			treeMount.createEl("p", {
				text: t(loc, "emptyNoRoots"),
				cls: "bases-structure-empty",
			});
			return;
		}

		const q = this.filterQuery.trim();
		const filterActive = q.length > 0;
		this.filterVisibilityCache = filterActive ? new Map() : null;
		if (filterActive) {
			const anyVisible = tree.some((root) => this.shouldShowNodeInFilter(root, false));
			if (!anyVisible) {
				treeMount.createEl("p", {
					text: t(loc, "emptyNoMatch", { q }),
					cls: "bases-structure-empty",
				});
				return;
			}
		}

		const activePath = this.app.workspace.getActiveFile()?.path ?? "";
		this.visibleRowOrder = [];
		for (const root of tree) {
			this.renderNode(treeMount, root, true, false, activePath, loc);
		}
		this.lastPaintedActiveFilePath = activePath;
		this.applyCardWidth(treeMount, tree);
		if (this.inlineEdit && !this.inlineEditInput && Date.now() > this.inlineEdit.expiresAt) {
			this.inlineEdit = null;
		}
		this.ensureTreeLayoutObserver();
		this.scheduleTreeConnectorLayout();
	}

	private applyGridColumnTemplate(): void {
		const scroll = this.treeScrollEl;
		if (!scroll) return;
		const widths = this.columnModel.order.map(
			(id) => this.columnWidths.get(id) ?? resolveColumnWidth(this.app, id, {}),
		);
		// Columns keep their set widths; the last one also stretches to fill the pane,
		// except while it is being resized, so it follows the cursor at its real width.
		// Rows and header are at least the sum of the widths, so wider tables scroll.
		const lastId = this.columnModel.order[widths.length - 1];
		const fillLast = this.columnResizeState?.propertyId !== lastId;
		const cols = widths.map((w, i) =>
			i === widths.length - 1 && fillLast ? `minmax(${w}px, 1fr)` : `${w}px`,
		);
		const template = cols.length > 0 ? cols.join(" ") : "minmax(220px, 1fr)";
		scroll.style.setProperty("--bases-structure-grid-cols", template);
		const total = widths.reduce((sum, w) => sum + w, 0);
		scroll.style.setProperty("--bases-structure-grid-min-width", `${total}px`);
		scroll.toggleClass("has-property-columns", this.columnModel.tablePropertyIds.length > 0);
	}

	private renderColumnHeader(): void {
		const header = this.headerEl;
		if (!header) return;
		header.empty();

		const order = this.columnModel.order;
		if (order.length === 0) {
			const treeHead = header.createDiv({ cls: "bases-structure-header-cell is-tree" });
			treeHead.createDiv({
				cls: "bases-structure-header-label",
				text: t(getPluginLocale(), "basesViewName"),
			});
			return;
		}

		/** Tree column chosen via the "Tree label" view option stays first and is not reorderable. */
		const treePinned = this.getTreePropertyFromConfig() !== null;
		order.forEach((propId, index) => {
			const isTree = index === 0;
			const pinnedTree = isTree && treePinned;
			const cell = header.createDiv({
				cls: "bases-structure-header-cell" + (isTree ? " is-tree" : ""),
				attr: {
					"data-property-id": propId,
					draggable: pinnedTree ? "false" : "true",
				},
			});
			const labelWrap = cell.createDiv({ cls: "bases-structure-header-label-wrap" });
			const { type: propType, name: propName } = parseBasesPropertyKey(propId);
			const iconEl = labelWrap.createDiv({ cls: "bases-structure-header-icon" });
			setIcon(iconEl, getPropertyTypeIcon(this.app, propType, propName));
			labelWrap.createDiv({
				cls: "bases-structure-header-label",
				text: this.config.getDisplayName(propId),
			});
			const resizer = cell.createDiv({ cls: "bases-structure-header-resizer" });
			resizer.addEventListener("mousedown", (evt) => {
				evt.preventDefault();
				evt.stopPropagation();
				this.beginColumnResize(propId, evt.clientX, cell.getBoundingClientRect().width, resizer);
			});
			if (!pinnedTree) {
				this.bindHeaderColumnDrag(cell, propId);
			}
		});
	}

	/** Starts from the displayed width, so a stretched last column resizes from where it is. */
	private beginColumnResize(
		propertyId: BasesPropertyId,
		startX: number,
		displayedWidth: number,
		handle: HTMLElement,
	): void {
		const startWidth = Math.round(displayedWidth) ||
			(this.columnWidths.get(propertyId) ?? resolveColumnWidth(this.app, propertyId, {}));
		this.columnResizeState = { propertyId, startX, startWidth };
		const order = this.columnModel.order;
		const isLast = order[order.length - 1] === propertyId;
		this.treeScrollEl?.addClass("is-resizing-columns");
		// Resize cursor everywhere for the whole drag (not the header's grab hand), and
		// highlight only the handle being dragged.
		document.body.addClass("bases-structure-col-resizing");
		handle.addClass("is-active");

		const onMove = (evt: MouseEvent) => {
			if (!this.columnResizeState) return;
			const delta = evt.clientX - this.columnResizeState.startX;
			const next = Math.max(40, this.columnResizeState.startWidth + delta);
			this.columnWidths.set(this.columnResizeState.propertyId, next);
			this.applyGridColumnTemplate();
			// Widening the last column past the pane edge: keep its edge (the handle) at
			// the pane edge and slide the content left, like shrinking already does.
			const scroll = this.treeScrollEl;
			if (scroll && isLast) scroll.scrollLeft = scroll.scrollWidth - scroll.clientWidth;
		};
		const onUp = () => {
			window.removeEventListener("mousemove", onMove);
			window.removeEventListener("mouseup", onUp);
			const state = this.columnResizeState;
			this.columnResizeState = null;
			this.treeScrollEl?.removeClass("is-resizing-columns");
			document.body.removeClass("bases-structure-col-resizing");
			handle.removeClass("is-active");
			// Back to filling any spare space.
			if (isLast) this.applyGridColumnTemplate();
			if (state) {
				const width = this.columnWidths.get(state.propertyId) ?? state.startWidth;
				this.persistColumnSize(state.propertyId, width);
			}
			if (this.pendingRenderWhileFocused && this.focusedCellCount === 0) {
				this.pendingRenderWhileFocused = false;
				this.render();
			}
		};
		window.addEventListener("mousemove", onMove);
		window.addEventListener("mouseup", onUp);
	}

	private bindHeaderColumnDrag(cell: HTMLElement, propertyId: BasesPropertyId): void {
		cell.addEventListener("dragstart", (evt) => {
			if (this.columnResizeState) {
				evt.preventDefault();
				return;
			}
			evt.stopPropagation();
			this.headerDragPropertyId = propertyId;
			cell.addClass("is-dragging-header");
			if (evt.dataTransfer) {
				evt.dataTransfer.setData("text/plain", propertyId);
				evt.dataTransfer.setData("application/x-bases-structure-column", propertyId);
				evt.dataTransfer.effectAllowed = "move";
			}
		});
		cell.addEventListener("dragend", (evt) => {
			evt.stopPropagation();
			this.headerDragPropertyId = null;
			cell.removeClass("is-dragging-header");
			this.clearHeaderDropHighlights();
		});
		cell.addEventListener("dragover", (evt) => {
			const fromId =
				this.headerDragPropertyId ??
				(evt.dataTransfer?.types.includes("application/x-bases-structure-column")
					? "pending"
					: null);
			if (!fromId || this.headerDragPropertyId === propertyId) return;
			evt.preventDefault();
			evt.stopPropagation();
			if (evt.dataTransfer) evt.dataTransfer.dropEffect = "move";
			this.clearHeaderDropHighlights();
			cell.addClass("is-drop-target-header");
		});
		cell.addEventListener("dragleave", (evt) => {
			if (!cell.contains(evt.relatedTarget as Node)) {
				cell.removeClass("is-drop-target-header");
			}
		});
		cell.addEventListener("drop", (evt) => {
			evt.preventDefault();
			evt.stopPropagation();
			cell.removeClass("is-drop-target-header");
			const fromData =
				evt.dataTransfer?.getData("application/x-bases-structure-column") ||
				evt.dataTransfer?.getData("text/plain") ||
				"";
			const fromId = (this.headerDragPropertyId ?? fromData) as BasesPropertyId;
			this.headerDragPropertyId = null;
			if (!fromId || fromId === propertyId) return;
			const treeOverride = this.getTreePropertyFromConfig();
			// With a pinned tree property, only the table columns are reorderable.
			const order = treeOverride
				? [...this.columnModel.tablePropertyIds]
				: [...this.columnModel.order];
			if (!order.includes(fromId)) return;
			const fromIdx = order.indexOf(fromId);
			const toIdx = order.indexOf(propertyId);
			if (fromIdx < 0 || toIdx < 0) return;
			order.splice(fromIdx, 1);
			order.splice(toIdx, 0, fromId);
			if (treeOverride && this.getVisiblePropertyIds().includes(treeOverride)) {
				// Keep the tree property in the Bases order so it stays visible elsewhere.
				order.unshift(treeOverride);
			}
			this.persistPropertyOrder(order);
			this.render();
		});
	}

	private clearHeaderDropHighlights(): void {
		const header = this.headerEl;
		if (!header) return;
		header.querySelectorAll(".is-drop-target-header").forEach((el) => {
			el.removeClass("is-drop-target-header");
		});
	}

	/**
	 * Updates which tree row is marked active for the current workspace note.
	 * Does not scroll: scrolling is reserved for explicit “Show active file” and reveal flows;
	 * otherwise focusing the bases pane (active-leaf-change) mimicked that button.
	 */
	private refreshActiveFileHighlightFromWorkspace(): void {
		const f = this.app.workspace.getActiveFile();
		const path = f?.path ?? "";
		if (path !== this.lastActiveFilePathForRevealCycle) {
			this.showActiveFileNextOccurrenceIndex = 0;
			this.lastActiveFilePathForRevealCycle = path;
		}
		this.syncActiveFileHighlight(false, "nearest");
	}

	/**
	 * Highlights rows whose `data-file-path` matches the editor’s active note.
	 * @returns hasMatch: any such row in the DOM; branchScrolled: if scrolling, the target row was found (see options.scrollToBranchKey).
	 */
	private syncActiveFileHighlight(
		scrollToRow: boolean,
		scrollBlock: ScrollLogicalPosition = "nearest",
		options?: { scrollToBranchKey?: string },
	): { hasMatch: boolean; branchScrolled: boolean } {
		const path = this.app.workspace.getActiveFile()?.path ?? "";
		this.patchActiveFileHighlightInDom(path);
		const pathMatches = this.queryRowElsByFilePath(path);
		const hasMatch = pathMatches.length > 0;
		let branchScrolled = true;
		if (scrollToRow) {
			let scrollTarget: HTMLElement | null = null;
			const branchKey = options?.scrollToBranchKey;
			if (branchKey) {
				scrollTarget =
					pathMatches.find((r) => r.getAttr("data-branch-key") === branchKey) ?? null;
				branchScrolled = scrollTarget !== null;
			} else {
				scrollTarget = pathMatches[0] ?? null;
				branchScrolled = scrollTarget !== null;
			}
			scrollTarget?.scrollIntoView({ block: scrollBlock, inline: "nearest" });
		}
		return { hasMatch, branchScrolled };
	}

	private activeRowSelectorForPath(filePath: string): string {
		return `.bases-structure-row[data-file-path="${CSS.escape(filePath)}"]`;
	}

	private queryRowElsByFilePath(filePath: string): HTMLElement[] {
		const tm = this.treeMountEl;
		if (!filePath || !tm) return [];
		return Array.from(tm.querySelectorAll(this.activeRowSelectorForPath(filePath)));
	}

	/** Update row classes when the active file changed without a full `render()`. */
	private patchActiveFileHighlightInDom(newPath: string): void {
		const tm = this.treeMountEl;
		if (!tm) return;
		const oldPath = this.lastPaintedActiveFilePath;
		if (oldPath && oldPath !== newPath) {
			Array.from(tm.querySelectorAll(this.activeRowSelectorForPath(oldPath))).forEach((el) => {
				(el as HTMLElement).removeClass("is-active-file");
			});
		}
		if (newPath && newPath !== oldPath) {
			Array.from(tm.querySelectorAll(this.activeRowSelectorForPath(newPath))).forEach((el) => {
				(el as HTMLElement).addClass("is-active-file");
			});
		}
		this.lastPaintedActiveFilePath = newPath;
	}

	private ensureToolbarShell(): void {
		if (this.toolbarEl && this.treeMountEl) return;

		const toolbar = this.containerEl.createDiv({ cls: "bases-structure-toolbar" });
		this.toolbarEl = toolbar;

		const toolbarLeft = toolbar.createDiv({ cls: "bases-structure-toolbar-left" });

		const expandBtn = toolbarLeft.createEl("button", {
			cls: "bases-structure-toolbar-btn",
			attr: { type: "button" },
		});
		this.toolbarExpandBtn = expandBtn;
		setIcon(expandBtn, "unfold-vertical");

		const collapseBtn = toolbarLeft.createEl("button", {
			cls: "bases-structure-toolbar-btn",
			attr: { type: "button" },
		});
		this.toolbarCollapseBtn = collapseBtn;
		setIcon(collapseBtn, "fold-vertical");

		expandBtn.addEventListener("click", (evt) => {
			evt.preventDefault();
			this.expandAllFromTree(this.lastBuiltTree);
			this.render();
		});

		collapseBtn.addEventListener("click", (evt) => {
			evt.preventDefault();
			this.expandedBranchKeys.clear();
			this.render();
		});

		const revealActiveBtn = toolbarLeft.createEl("button", {
			cls: "bases-structure-toolbar-btn",
			attr: { type: "button" },
		});
		this.toolbarRevealBtn = revealActiveBtn;
		setIcon(revealActiveBtn, "scan-search");
		revealActiveBtn.addEventListener("click", (evt) => {
			evt.preventDefault();
			this.revealAndScrollToActiveFile();
		});

		const orderIndicator = toolbarLeft.createDiv({
			cls: "bases-structure-order-indicator is-hidden",
		});
		this.toolbarOrderIndicatorEl = orderIndicator;
		setIcon(orderIndicator, "list-ordered");

		const searchWrap = toolbar.createDiv({ cls: "bases-structure-search-wrap" });
		this.searchWrapEl = searchWrap;

		const searchInput = searchWrap.createEl("input", {
			cls: "bases-structure-search",
			type: "search",
			attr: {
				spellcheck: "false",
			},
		});
		this.searchInputEl = searchInput;

		const clearBtn = searchWrap.createEl("button", {
			cls: "bases-structure-search-clear clickable-icon",
			attr: { type: "button" },
		});
		this.searchClearBtn = clearBtn;
		setIcon(clearBtn, "x");

		clearBtn.addEventListener("click", (evt) => {
			evt.preventDefault();
			evt.stopPropagation();
			searchInput.value = "";
			this.filterQuery = "";
			this.updateSearchAdornments();
			this.render();
			window.requestAnimationFrame(() => searchInput.focus());
		});

		searchInput.addEventListener("input", () => {
			this.filterQuery = searchInput.value;
			this.updateSearchAdornments();
			window.clearTimeout(this.searchDebounceHandle);
			this.searchDebounceHandle = window.setTimeout(() => {
				this.render();
			}, 120);
		});
		searchInput.addEventListener("keydown", (evt) => {
			if (evt.key === "Escape") {
				evt.stopPropagation();
				searchInput.value = "";
				this.filterQuery = "";
				this.updateSearchAdornments();
				this.render();
			}
		});

		const treeScroll = this.containerEl.createDiv({ cls: "bases-structure-tree-scroll" });
		this.treeScrollEl = treeScroll;
		this.headerEl = treeScroll.createDiv({ cls: "bases-structure-header" });
		this.treeMountEl = treeScroll.createDiv({ cls: "bases-structure-tree" });
		this.ensureTreeLayoutObserver();
	}

	private refreshToolbarI18n(locale: PluginLocale): void {
		const ex = this.toolbarExpandBtn;
		if (ex) {
			ex.setAttr("aria-label", t(locale, "expandAllAria"));
			ex.removeAttribute("title");
		}
		const col = this.toolbarCollapseBtn;
		if (col) {
			col.setAttr("aria-label", t(locale, "collapseAllAria"));
			col.removeAttribute("title");
		}
		const rev = this.toolbarRevealBtn;
		if (rev) {
			rev.setAttr("aria-label", t(locale, "showActiveFileAria"));
			rev.removeAttribute("title");
		}
		const orderEl = this.toolbarOrderIndicatorEl;
		if (orderEl) {
			orderEl.setAttr(
				"aria-label",
				t(locale, "manualOrderIndicatorAria", { property: this.nextProperty }),
			);
		}
		const search = this.searchInputEl;
		if (search) {
			search.setAttr("placeholder", t(locale, "filterPlaceholder"));
			search.setAttr("aria-label", t(locale, "filterAria"));
		}
		const clear = this.searchClearBtn;
		if (clear) {
			clear.setAttr("aria-label", t(locale, "clearFilterAria"));
		}
	}

	/** Observe tree size so connector segments stay aligned after layout changes. */
	private ensureTreeLayoutObserver(): void {
		const mount = this.treeMountEl;
		if (!mount) return;
		if (this.treeLayoutObserver) return;
		this.treeLayoutObserver = new ResizeObserver(() => {
			this.scheduleTreeConnectorLayout();
		});
		this.register(() => {
			this.treeLayoutObserver?.disconnect();
			this.treeLayoutObserver = null;
		});
		this.treeLayoutObserver.observe(mount);
	}

	private scheduleTreeConnectorLayout(): void {
		if (this.treeConnectorLayoutRaf != null) return;
		this.treeConnectorLayoutRaf = window.requestAnimationFrame(() => {
			this.treeConnectorLayoutRaf = undefined;
			this.layoutTreeConnectors();
		});
	}

	/**
	 * Positions each `.bases-structure-spine` so the vertical runs from the parent row
	 * center to the last *direct* child row center only (no tail through deeper subtrees).
	 */
	private layoutTreeConnectors(): void {
		const mount = this.treeMountEl;
		if (!mount) return;
		const blocks = mount.querySelectorAll(".bases-structure-children");
		for (let i = 0; i < blocks.length; i++) {
			const block = blocks[i] as HTMLElement;
			const spineEl = block.querySelector(":scope > .bases-structure-spine");
			if (!(spineEl instanceof HTMLElement)) continue;

			const parentItem = block.parentElement;
			const parentRowEl =
				parentItem?.matches(".bases-structure-item") === true
					? parentItem.querySelector(":scope > .bases-structure-row")
					: null;
			const childItems = block.querySelectorAll(":scope > .bases-structure-item");
			if (!(parentRowEl instanceof HTMLElement) || childItems.length === 0) {
				spineEl.style.top = `${0}px`;
				spineEl.style.height = `${0}px`;
				continue;
			}

			const lastItem = childItems[childItems.length - 1] as HTMLElement;
			const lastRowEl = lastItem.querySelector(":scope > .bases-structure-row");
			if (!(lastRowEl instanceof HTMLElement)) {
				spineEl.style.top = `${0}px`;
				spineEl.style.height = `${0}px`;
				continue;
			}

			const br = block.getBoundingClientRect();
			const pr = parentRowEl.getBoundingClientRect();
			const lr = lastRowEl.getBoundingClientRect();
			const toggle = parentRowEl.querySelector(".bases-structure-toggle-wrap");
			const toggleBottom =
				toggle instanceof HTMLElement
					? toggle.getBoundingClientRect().bottom + 2
					: pr.top + pr.height / 2;
			const topPx = toggleBottom - br.top;
			const bottomPx = lr.top + lr.height / 2 - br.top;
			const h = Math.max(0, bottomPx - topPx);
			spineEl.style.top = `${topPx}px`;
			spineEl.style.height = `${h}px`;
		}
	}

	private updateSearchAdornments(): void {
		if (!this.searchWrapEl || !this.searchInputEl) return;
		const has = this.searchInputEl.value.trim().length > 0;
		this.searchWrapEl.toggleClass("has-value", has);
	}

	private expandAllFromTree(nodes: TreeNode[]): void {
		const walk = (list: TreeNode[]) => {
			for (const node of list) {
				if (node.children.length > 0) {
					this.expandedBranchKeys.add(node.branchKey);
					walk(node.children);
				}
			}
		};
		walk(nodes);
	}

	/** All root→leaf chains whose leaf matches `targetPath` (preorder of end nodes). */
	private findAllChainsToFile(nodes: TreeNode[], targetPath: string): TreeNode[][] {
		const out: TreeNode[][] = [];
		const walk = (list: TreeNode[], prefix: TreeNode[]) => {
			for (const node of list) {
				const chain = [...prefix, node];
				if (node.filePath === targetPath) {
					out.push(chain);
				}
				if (node.children.length > 0) {
					walk(node.children, chain);
				}
			}
		};
		walk(nodes, []);
		return out;
	}

	private revealAndScrollToActiveFile(): void {
		const loc = getPluginLocale();
		const file = this.app.workspace.getActiveFile();
		if (!file) {
			new Notice(t(loc, "noticeNoActiveNote"));
			return;
		}
		if (this.lastBuiltTree.length === 0) {
			new Notice(t(loc, "noticeNothingToShow"));
			return;
		}
		if (file.path !== this.lastActiveFilePathForRevealCycle) {
			this.showActiveFileNextOccurrenceIndex = 0;
			this.lastActiveFilePathForRevealCycle = file.path;
		}
		const chains = this.findAllChainsToFile(this.lastBuiltTree, file.path);
		if (chains.length === 0) {
			new Notice(t(loc, "noticeActiveNotInBase"));
			return;
		}
		const n = chains.length;
		const idx = this.showActiveFileNextOccurrenceIndex % n;
		const chain = chains[idx]!;
		const targetBranchKey = chain[chain.length - 1]!.branchKey;

		for (let i = 0; i < chain.length - 1; i++) {
			const ancestor = chain[i]!;
			if (ancestor.children.length > 0) {
				this.expandedBranchKeys.add(ancestor.branchKey);
			}
		}
		this.showActiveFileNextOccurrenceIndex = (idx + 1) % n;

		this.render();
		window.requestAnimationFrame(() => {
			const { hasMatch, branchScrolled } = this.syncActiveFileHighlight(true, "center", {
				scrollToBranchKey: targetBranchKey,
			});
			if (!hasMatch) {
				new Notice(t(loc, "noticeActiveHiddenFilter"));
			} else if (!branchScrolled) {
				new Notice(t(loc, "noticeOccurrenceHiddenFilter"));
			}
		});
	}

	private nodeNameMatchesFilter(node: TreeNode): boolean {
		const q = this.filterQuery.trim().toLowerCase();
		if (!q) return false;
		const hay = formatEntryFilterText(node.entry, this.columnModel.order).toLowerCase();
		return hay.includes(q);
	}

	/** Show node, path to matches, and full subtree under any matching node. */
	private shouldShowNodeInFilter(node: TreeNode, underMatchedParent: boolean): boolean {
		const q = this.filterQuery.trim();
		if (!q) return true;
		const cache = this.filterVisibilityCache;
		const cacheKey = `${node.branchKey}\0${underMatchedParent}`;
		if (cache?.has(cacheKey)) {
			return cache.get(cacheKey)!;
		}
		let result: boolean;
		if (underMatchedParent) {
			result = true;
		} else if (this.nodeNameMatchesFilter(node)) {
			result = true;
		} else {
			result = node.children.some((child) => this.shouldShowNodeInFilter(child, false));
		}
		cache?.set(cacheKey, result);
		return result;
	}

	private getAllEntries(): BasesEntry[] {
		const groupedData = this.data?.groupedData ?? [];
		if (groupedData.length > 0) {
			const allEntries: BasesEntry[] = [];
			for (const group of groupedData) {
				allEntries.push(...group.entries);
			}
			return allEntries;
		}
		return this.data?.data ?? [];
	}

	/** Property chosen for the tree label via view options; null = use first column. */
	private getTreePropertyFromConfig(): BasesPropertyId | null {
		const raw = this.config?.get("treeProperty");
		if (typeof raw === "string" && raw.trim().length > 0) {
			return raw.trim() as BasesPropertyId;
		}
		return null;
	}

	/**
	 * Handle colour from the configured property/formula: any CSS colour string
	 * (name, hex, rgb(), hsl()...). Empty or invalid values fall back to the theme grey.
	 */
	private getHandleColor(entry: BasesEntry): string | null {
		const raw = this.config?.get("handleColorProperty");
		if (typeof raw !== "string" || raw.trim().length === 0) return null;
		const value = entry.getValue(raw.trim() as BasesPropertyId);
		if (value == null || value instanceof NullValue) return null;
		const color = value.toString().trim();
		if (color.length === 0 || !CSS.supports("color", color)) return null;
		return color;
	}

	private getCardWidthModeFromConfig(): CardWidthMode {
		const raw = this.config?.get("cardWidth");
		return raw === "fixed" || raw === "tree" ? raw : "visible";
	}

	/**
	 * Cards share one width; in the fill modes the deepest row's card ends at the
	 * column edge and shallower cards keep a right margin of one indent per level
	 * (CSS uses --bases-structure-max-depth against each row's depth).
	 */
	private applyCardWidth(treeMount: HTMLElement, tree: TreeNode[]): void {
		const mode = this.getCardWidthModeFromConfig();
		treeMount.setAttr("data-card-width", mode);
		let maxDepth = 0;
		if (mode === "visible") {
			for (const row of this.visibleRowOrder) maxDepth = Math.max(maxDepth, row.depth);
		} else if (mode === "tree") {
			const stack = [...tree];
			while (stack.length > 0) {
				const node = stack.pop()!;
				maxDepth = Math.max(maxDepth, node.depth);
				stack.push(...node.children);
			}
		}
		treeMount.style.setProperty("--bases-structure-max-depth", String(maxDepth));
	}

	private getNextPropertyFromConfig(): string {
		const raw = this.config?.get("nextProperty");
		return typeof raw === "string" ? raw.trim() : "";
	}

	private getRelationPropertyFromConfig(): string {
		const raw = this.config?.get("relationProperty");
		if (typeof raw === "string" && raw.trim().length > 0) {
			return raw.trim();
		}
		return DEFAULT_RELATION_PROPERTY;
	}

	/** Vault path to a Templater template `.md` for “Create sub-note”; empty = rely on Templater’s new-file rules only. */
	private getSubNoteTemplatePathFromConfig(): string {
		const raw = this.config?.get("subNoteTemplate");
		return typeof raw === "string" ? raw.trim() : "";
	}

	private getRelationPropertyId(): BasesPropertyId {
		return `note.${this.relationProperty}` as BasesPropertyId;
	}

	/**
	 * Property column order from Bases: {@link BasesViewConfig.getOrder}, or visible
	 * properties from the query when order is empty (see {@link BasesQueryResult.properties}).
	 * Drag-reorder is applied via {@link columnOrderOverride}.
	 */
	private getVisiblePropertyIds(): BasesPropertyId[] {
		const ordered = this.config?.getOrder() ?? [];
		const basesList =
			ordered.length > 0 ? ordered : (this.data?.properties ?? []);
		const basesKey = basesList.join("\0");

		if (basesKey !== this.lastBasesOrderKey) {
			if (this.ignoreNextBasesOrderChange) {
				this.ignoreNextBasesOrderChange = false;
			} else {
				this.columnOrderOverride = null;
			}
			this.lastBasesOrderKey = basesKey;
		}

		if (!this.columnOrderOverride || this.columnOrderOverride.length === 0) {
			return [...basesList];
		}

		const remaining = new Set(basesList);
		const merged: BasesPropertyId[] = [];
		for (const id of this.columnOrderOverride) {
			if (remaining.has(id)) {
				merged.push(id);
				remaining.delete(id);
			}
		}
		for (const id of basesList) {
			if (remaining.has(id)) {
				merged.push(id);
			}
		}
		return merged;
	}

	/**
	 * Parent links for all entries (one `extractParentPaths` per entry, shared path set — O(n)).
	 */
	private buildRelationMaps(entries: BasesEntry[]): {
		parentMap: Map<string, string[]>;
		childrenMap: Map<string, string[]>;
	} {
		const availablePaths = new Set(entries.map((e) => e.file.path));
		const parentMap = new Map<string, string[]>();
		for (const entry of entries) {
			parentMap.set(entry.file.path, this.extractParentPaths(entry, availablePaths));
		}
		const childrenMap = new Map<string, string[]>();
		for (const [childPath, parents] of parentMap.entries()) {
			for (const parentPath of parents) {
				const list = childrenMap.get(parentPath) ?? [];
				list.push(childPath);
				childrenMap.set(parentPath, list);
			}
		}
		return { parentMap, childrenMap };
	}

	private buildTree(entries: BasesEntry[]): TreeNode[] {
		const entryMap = new Map<string, BasesEntry>();
		for (const entry of entries) {
			entryMap.set(entry.file.path, entry);
		}

		const { parentMap, childrenMap } = this.buildRelationMaps(entries);

		const roots = this.applySiblingOrder(
			entries,
			entryMap,
			childrenMap,
			entries.filter((entry) => {
				const parents = parentMap.get(entry.file.path) ?? [];
				return parents.length === 0;
			}),
		);

		const buildNode = (
			entry: BasesEntry,
			parentPath: ParentPath,
			depth: number,
			ancestry: Set<string>,
			branchKey: string,
		): TreeNode => {
			const filePath = entry.file.path;
			const nextAncestry = new Set(ancestry);
			nextAncestry.add(filePath);

			const childPaths = childrenMap.get(filePath) ?? [];
			const children: TreeNode[] = [];

			for (const childPath of childPaths) {
				if (nextAncestry.has(childPath)) {
					continue;
				}
				const childEntry = entryMap.get(childPath);
				if (!childEntry) {
					continue;
				}

				const childBranchKey = `${branchKey}>${childPath}`;
				children.push(
					buildNode(childEntry, filePath, depth + 1, nextAncestry, childBranchKey),
				);
			}

			return {
				entry,
				filePath,
				parentPath,
				children,
				depth,
				descendantCount: this.countDescendants(children),
				branchKey,
			};
		};

		return roots.map((root) =>
			buildNode(root, null, 0, new Set<string>(), root.file.path),
		);
	}

	/**
	 * Reorders `childrenMap` in place (and returns ordered roots) by `next` link chains,
	 * keeping Bases sort as the fallback. Records each group's order for drag/move edits.
	 */
	private applySiblingOrder(
		entries: BasesEntry[],
		entryMap: Map<string, BasesEntry>,
		childrenMap: Map<string, string[]>,
		roots: BasesEntry[],
	): BasesEntry[] {
		this.lastSiblingOrder = new Map();
		this.lastLinkedGroups = new Set();
		const rootPaths = roots.map((entry) => entry.file.path);
		if (!this.nextProperty) {
			for (const [parent, children] of childrenMap) {
				this.lastSiblingOrder.set(parent, [...children]);
			}
			this.lastSiblingOrder.set(ROOT_GROUP_KEY, rootPaths);
			return roots;
		}

		const inView = new Set(entries.map((entry) => entry.file.path));
		const nextCache = new Map<string, string[]>();
		const nextOf = (path: string): string[] => {
			let targets = nextCache.get(path);
			if (!targets) {
				const file = this.app.vault.getAbstractFileByPath(path);
				targets =
					file instanceof TFile
						? this.extractPathsFromFrontmatter(this.readNextRaw(file), file)
						: [];
				nextCache.set(path, targets);
			}
			return targets;
		};
		const successor = (path: string, group: Set<string>) =>
			nextInGroup(path, group, nextOf, (p) => inView.has(p));
		const orderGroup = (key: string, paths: string[]): string[] => {
			const result = orderSiblings(paths, successor);
			this.lastSiblingOrder.set(key, result.order);
			if (result.linked) this.lastLinkedGroups.add(key);
			return result.order;
		};

		for (const [parent, children] of childrenMap) {
			childrenMap.set(parent, orderGroup(parent, children));
		}
		return orderGroup(ROOT_GROUP_KEY, rootPaths)
			.map((path) => entryMap.get(path))
			.filter((entry): entry is BasesEntry => entry !== undefined);
	}

	private readNextRaw(file: TFile): string[] {
		const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
		if (!fm || typeof fm !== "object" || Array.isArray(fm)) return [];
		return this.normalizeFrontmatterLinks((fm as Record<string, unknown>)[this.nextProperty]);
	}

	private createNextLinkEditor(): NextLinkEditor {
		const property = this.nextProperty;
		const fileAt = (path: string) => {
			const file = this.app.vault.getAbstractFileByPath(path);
			return file instanceof TFile ? file : null;
		};
		return new NextLinkEditor({
			readRaw: (path) => {
				const file = fileAt(path);
				return file ? this.readNextRaw(file) : [];
			},
			resolve: (raw, sourcePath) => {
				const file = fileAt(sourcePath);
				return file ? this.resolvePathFromString(raw, file) : null;
			},
			formatLink: (targetPath, sourcePath) => {
				const target = fileAt(targetPath);
				return target
					? this.app.fileManager.generateMarkdownLink(target, sourcePath)
					: this.formatFallbackRelationLink(targetPath);
			},
			write: async (path, raws) => {
				const file = fileAt(path);
				if (!file) return;
				await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
					if (raws.length === 0) {
						delete fm[property];
					} else {
						fm[property] = raws;
					}
				});
			},
		});
	}

	private async commitNextLinks(editor: NextLinkEditor): Promise<void> {
		try {
			await editor.commit();
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			new Notice(t(getPluginLocale(), "couldNotSaveOrder", { detail }), 8000);
		}
	}

	/** Swap a note with its neighbour among the siblings under `parentPath`. */
	private async moveWithinSiblings(
		filePath: string,
		parentPath: ParentPath,
		delta: -1 | 1,
	): Promise<void> {
		if (!this.nextProperty) return;
		const group = this.lastSiblingOrder.get(groupKey(parentPath));
		if (!group) return;
		const from = group.indexOf(filePath);
		const to = from + delta;
		if (from < 0 || to < 0 || to >= group.length) return;
		const order = [...group];
		order[from] = order[to]!;
		order[to] = filePath;
		const editor = this.createNextLinkEditor();
		editor.applyOrder(order, new Set(group));
		await this.commitNextLinks(editor);
		this.render();
	}

	/** Alt+Up/Down on the selected (or last clicked) row. Returns true when handled. */
	private handleKeyboardMove(delta: -1 | 1): boolean {
		if (!this.nextProperty) return false;
		const row = this.getActionRow();
		if (!row) return false;
		this.selectedBranchKeys = new Set([row.branchKey]);
		this.selectionAnchorBranchKey = row.branchKey;
		this.cursorBranchKey = row.branchKey;
		void this.moveWithinSiblings(row.filePath, row.parentPath, delta);
		return true;
	}

	/**
	 * Insert dragged notes before/after a target row: reparent to the target's parent when
	 * needed, splice them out of their old sibling chain, then link the whole target group.
	 */
	private async handleReorderDrop(
		sources: DragSourceItem[],
		targetPath: string,
		targetParent: ParentPath,
		position: DropPosition,
		isCopyMode: boolean,
	): Promise<void> {
		if (sources.some((s) => s.filePath === targetPath)) return;
		const loc = getPluginLocale();
		// A note cannot be top-level and keep its parents, so copying to the top level is a move.
		const copy = isCopyMode && targetParent !== null;
		const groups = this.lastSiblingOrder;
		const targetGroup = groups.get(groupKey(targetParent)) ?? [];
		const entries = this.getAllEntries();
		const entryMap = new Map(entries.map((e) => [e.file.path, e] as const));
		const { childrenMap } = this.buildRelationMaps(entries);
		const editor = this.createNextLinkEditor();
		const placed: string[] = [];

		for (const item of sources) {
			if (placed.includes(item.filePath)) continue;
			const entry = entryMap.get(item.filePath);
			if (!entry) continue;
			if (targetParent && this.wouldCreateCycle(item.filePath, targetParent, childrenMap)) {
				if (sources.length === 1) new Notice(t(loc, "noticeCycle"));
				continue;
			}
			if (item.parentPath !== targetParent) {
				try {
					await this.updateRelationForMove(entry.file, targetParent, item.parentPath, copy);
				} catch (err) {
					const detail = err instanceof Error ? err.message : String(err);
					new Notice(
						t(loc, "couldNotSaveRelation", { name: entry.file.basename, detail }),
						8000,
					);
					continue;
				}
				if (!copy) {
					editor.spliceOut(item.filePath, groups.get(groupKey(item.parentPath)) ?? []);
				}
			}
			placed.push(item.filePath);
		}
		if (placed.length === 0) return;

		const order = targetGroup.filter((path) => !placed.includes(path));
		let index = order.indexOf(targetPath);
		if (index < 0) index = order.length;
		else if (position === "after") index += 1;
		order.splice(index, 0, ...placed);
		editor.applyOrder(order, new Set(targetGroup));
		await this.commitNextLinks(editor);

		this.selectedBranchKeys.clear();
		this.selectionAnchorBranchKey = null;
	}

	private countDescendants(children: TreeNode[]): number {
		let total = 0;
		for (const child of children) {
			total += 1 + child.descendantCount;
		}
		return total;
	}

	private extractParentPaths(entry: BasesEntry, availablePaths: Set<string>): string[] {
		const propertyId = this.getRelationPropertyId();
		const value = entry.getValue(propertyId);
		const rawParents: string[] = [];

		if (value && !(value instanceof NullValue)) {
			rawParents.push(...this.extractPathsFromValue(value, entry.file));
		}

		if (rawParents.length === 0) {
			const cache = this.app.metadataCache.getFileCache(entry.file);
			const fm = cache?.frontmatter;
			let rawFrontmatter: unknown;
			if (fm && typeof fm === "object" && !Array.isArray(fm)) {
				rawFrontmatter = (fm as Record<string, unknown>)[this.relationProperty];
			} else {
				rawFrontmatter = undefined;
			}
			rawParents.push(...this.extractPathsFromFrontmatter(rawFrontmatter, entry.file));
		}

		return Array.from(new Set(rawParents)).filter((path) => availablePaths.has(path));
	}

	private extractPathsFromValue(value: Value, currentFile: TFile): string[] {
		if (value instanceof ListValue) {
			const anyList = value as unknown as { data?: Value[] };
			const values = anyList.data ?? [];
			const results: string[] = [];
			for (const item of values) {
				const resolved = this.resolvePathFromValueItem(item, currentFile);
				if (resolved) results.push(resolved);
			}
			return results;
		}

		const single = this.resolvePathFromValueItem(value, currentFile);
		return single ? [single] : [];
	}

	private extractPathsFromFrontmatter(rawValue: unknown, currentFile: TFile): string[] {
		if (!rawValue) return [];

		if (Array.isArray(rawValue)) {
			const results: string[] = [];
			for (const item of rawValue) {
				if (typeof item !== "string") continue;
				const resolved = this.resolvePathFromString(item, currentFile);
				if (resolved) results.push(resolved);
			}
			return results;
		}

		if (typeof rawValue === "string") {
			const resolved = this.resolvePathFromString(rawValue, currentFile);
			return resolved ? [resolved] : [];
		}

		return [];
	}

	private resolvePathFromValueItem(value: Value, currentFile: TFile): string | null {
		if (value instanceof LinkValue) {
			const anyLink = value as unknown as { path?: string };
			const maybePath = anyLink.path ?? value.toString();
			return this.resolvePathFromString(maybePath, currentFile);
		}
		return this.resolvePathFromString(value.toString(), currentFile);
	}

	private resolvePathFromString(raw: string, currentFile: TFile): string | null {
		const source = raw.trim();
		if (!source) return null;

		const mdHref = this.tryExtractMarkdownLinkHref(source);
		if (mdHref !== null) {
			const fromMd = this.resolveVaultHrefToPath(mdHref, currentFile);
			if (fromMd) return fromMd;
		}

		const wikiMatch = source.match(/\[\[([^\]]+)\]\]/);
		const wiki = wikiMatch && wikiMatch[1] ? wikiMatch[1] : source;
		const linkTarget = wiki.split("|")[0]?.trim() ?? "";
		if (!linkTarget) return null;
		const resolved = this.app.metadataCache.getFirstLinkpathDest(linkTarget, currentFile.path);
		if (resolved instanceof TFile) {
			return resolved.path;
		}
		return null;
	}

	/** First `[label](href)` in the string, or null if none (avoids touching `[[wikilinks]]`). */
	private tryExtractMarkdownLinkHref(source: string): string | null {
		if (!source.includes("](")) return null;
		const m = source.match(/\[([^\]]*)\]\(([^)]+)\)/);
		if (!m?.[2]) return null;
		return m[2].trim();
	}

	/** Resolve a vault path or relative `.md` href from a markdown link to canonical file path. */
	private resolveVaultHrefToPath(href: string, currentFile: TFile): string | null {
		let path = href.trim();
		if (!path) return null;
		if (/^https?:\/\//i.test(path) || /^mailto:/i.test(path)) return null;
		try {
			path = decodeURIComponent(path);
		} catch {
			/* keep encoded */
		}
		const pathOnly = path.split("#")[0] ?? "";
		if (!pathOnly) return null;
		const normalized = pathOnly.replace(/\\/g, "/");
		const resolved = this.app.metadataCache.getFirstLinkpathDest(normalized, currentFile.path);
		if (resolved instanceof TFile) {
			return resolved.path;
		}
		return null;
	}

	private renderNode(
		parentEl: HTMLElement,
		node: TreeNode,
		isLast: boolean,
		underMatchedParent: boolean,
		activePath: string,
		locale: PluginLocale,
	): void {
		const filterActive = this.filterQuery.trim().length > 0;
		if (filterActive && !this.shouldShowNodeInFilter(node, underMatchedParent)) {
			return;
		}

		const itemEl = parentEl.createDiv({ cls: "bases-structure-item" });
		itemEl.toggleClass("is-last", isLast);

		const hasChildren = node.children.length > 0;
		const rowEl = itemEl.createDiv({
			cls: "bases-structure-row",
			attr: {
				"data-file-path": node.filePath,
				"data-parent-path": node.parentPath ?? "",
				"data-branch-key": node.branchKey,
				"data-depth": String(node.depth),
				...(hasChildren ? { "data-has-children": "true" } : {}),
			},
		});
		rowEl.toggleClass("is-root", node.depth === 0);
		rowEl.toggleClass("is-selected", this.selectedBranchKeys.has(node.branchKey));
		rowEl.toggleClass("is-active-file", Boolean(activePath) && node.filePath === activePath);

		this.visibleRowOrder.push({
			branchKey: node.branchKey,
			filePath: node.filePath,
			parentPath: node.parentPath,
			depth: node.depth,
		});


		const nextUnderMatched =
			underMatchedParent || (filterActive && this.nodeNameMatchesFilter(node));
		const anyChildMatchesFilter =
			filterActive &&
			node.children.some((child) =>
				this.shouldShowNodeInFilter(child, nextUnderMatched),
			);
		const expanded =
			hasChildren &&
			(this.expandedBranchKeys.has(node.branchKey) ||
				(filterActive && anyChildMatchesFilter));

		const treeCell = rowEl.createDiv({
			cls: "bases-structure-tree-cell",
			attr: { "data-depth": String(node.depth) },
		});
		treeCell.toggleClass("is-root", node.depth === 0);
		treeCell.style.setProperty("--bases-structure-depth", String(node.depth));

		const treeInner = treeCell.createDiv({ cls: "bases-structure-tree-inner" });

		const toggleWrap = treeInner.createDiv({ cls: "bases-structure-toggle-wrap" });
		if (hasChildren) {
			const btn = toggleWrap.createEl("button", {
				cls: "bases-structure-toggle clickable-icon",
				attr: { "aria-label": t(locale, "toggleBranchAria") },
			});
			setIcon(btn, expanded ? "minus" : "plus");
			btn.addEventListener("click", (evt) => {
				evt.stopPropagation();
				this.toggleExpanded(node.branchKey);
				this.render();
			});
		} else {
			toggleWrap.createSpan({ cls: "bases-structure-toggle-placeholder" });
		}

		// Coloured block between toggle and label: the only place a move can start.
		const handle = treeInner.createDiv({
			cls: "bases-structure-drag-handle",
			attr: { draggable: "true", "aria-label": t(locale, "dragHandleAria") },
		});
		const handleColor = this.getHandleColor(node.entry);
		if (handleColor) handle.style.setProperty("--bases-structure-handle-color", handleColor);

		// Label, add buttons and child count share one card element.
		const cardEl = treeInner.createDiv({ cls: "bases-structure-card" });
		const titleEl = cardEl.createDiv({ cls: "bases-structure-title" });
		if (this.inlineEdit?.branchKey === node.branchKey) {
			this.mountInlineEditor(titleEl, rowEl, node);
		} else {
			this.renderTitleLink(titleEl, node);
		}

		const actions = cardEl.createDiv({ cls: "bases-structure-row-actions" });
		for (const [kind, icon, labelKey] of [
			["sibling", "plus", "rowAddSibling"],
			["child", "corner-down-right", "rowAddChild"],
		] as const) {
			const btn = actions.createEl("button", {
				cls: "bases-structure-row-action clickable-icon",
				attr: { type: "button", "data-add": kind, "aria-label": t(locale, labelKey) },
			});
			setIcon(btn, icon);
		}

		cardEl.createDiv({
			cls: "bases-structure-counter",
			text: `${node.descendantCount}`,
		});

		for (const propId of this.columnModel.tablePropertyIds) {
			const cellEl = rowEl.createDiv({ cls: "bases-structure-cell" });
			const controller = renderPropertyCell({
				app: this.app,
				cellEl,
				entry: node.entry,
				propertyId: propId,
				onFocusChange: (focused) => this.onCellFocusChange(focused),
				onBeforeWrite: () => this.onBeforeCellWrite(),
			});
			this.cellControllers.push(controller);
		}

		if (!hasChildren || !expanded) {
			return;
		}

		const childrenEl = itemEl.createDiv({
			cls: "bases-structure-children",
			attr: { "data-parent-depth": String(node.depth) },
		});
		childrenEl.style.setProperty("--bases-structure-parent-depth", String(node.depth));
		childrenEl.createDiv({
			cls: "bases-structure-spine",
			attr: {
				role: "button",
				tabindex: "0",
				"aria-label": t(locale, "spineCollapseAria"),
				"data-branch-key": node.branchKey,
			},
		});
		node.children.forEach((child, index) => {
			this.renderNode(
				childrenEl,
				child,
				index === node.children.length - 1,
				nextUnderMatched,
				activePath,
				locale,
			);
		});
	}

	private renderTitleLink(titleEl: HTMLElement, node: TreeNode): void {
		const treeLabel = formatTreeLabel(node.entry, this.columnModel.treePropertyId);
		const linkEl = titleEl.createEl("a", {
			cls: "internal-link" + (treeLabel.length === 0 ? " is-empty-label" : ""),
			text: treeLabel.length > 0 ? treeLabel : "\u00A0",
			/** Native link drags use `app://…` URLs in `text/plain`; row drag uses {@link setNoteDragPlainText}. */
			attr: {
				href: node.filePath,
				draggable: "false",
				title: node.entry.file.basename,
			},
		});
		linkEl.addEventListener("click", (evt) => {
			if (evt.shiftKey) {
				evt.preventDefault();
				evt.stopPropagation();
				this.applyShiftRangeSelection(node.branchKey);
				this.render();
				return;
			}
			evt.preventDefault();
			// Opening a note also selects its row, so keyboard actions and commands target
			// the note just opened rather than a previously clicked row.
			this.selectionAnchorBranchKey = node.branchKey;
			this.cursorBranchKey = node.branchKey;
			this.selectedBranchKeys = new Set([node.branchKey]);
			this.render();
			void this.app.workspace.openLinkText(node.filePath, "", evt.ctrlKey || evt.metaKey);
		});
		linkEl.addEventListener("mouseover", (evt) => {
			this.app.workspace.trigger("hover-link", {
				event: evt,
				source: FILE_MENU_SOURCE,
				hoverParent: this.app.renderContext,
				targetEl: linkEl,
				linktext: node.filePath,
			});
		});
	}

	private getLabelEditTarget() {
		const raw = this.config?.get("labelEditProperty");
		const fallback =
			typeof raw === "string" && raw.trim().length > 0 ? (raw.trim() as BasesPropertyId) : null;
		return resolveLabelEditTarget(this.columnModel.treePropertyId, fallback);
	}

	/** Edit a row's tree label in place. `waitMs`: how long to wait for a new note's row to appear. */
	private startInlineEdit(branchKey: string, waitMs: number): void {
		this.inlineEdit = { branchKey, draft: null, selectAll: true, expiresAt: Date.now() + waitMs };
		this.render();
	}

	/**
	 * Inline input replacing the title link. Enter/Tab/blur commit, Esc cancels. Commits rename
	 * the file or set the label's property (see {@link resolveLabelEditTarget}).
	 */
	private mountInlineEditor(titleEl: HTMLElement, rowEl: HTMLElement, node: TreeNode): void {
		const edit = this.inlineEdit!;
		const file = node.entry.file;
		const target = this.getLabelEditTarget();
		titleEl.addClass("is-editing");
		const input = titleEl.createEl("input", {
			cls: "bases-structure-inline-edit",
			type: "text",
			attr: { spellcheck: "false", "aria-label": t(getPluginLocale(), "inlineEditAria") },
		});
		input.value = edit.draft ?? initialLabelValue(this.app, file, target);
		this.inlineEditInput = input;

		const finish = async (commit: boolean) => {
			if (this.inlineEditInput !== input) return;
			this.inlineEditInput = null;
			this.inlineEdit = null;
			if (commit) {
				try {
					const newPath = await commitLabelEdit(this.app, file, target, input.value);
					if (newPath) this.remapPathInKeys(node.filePath, newPath);
				} catch (err) {
					new Notice(err instanceof Error ? err.message : String(err));
				}
			}
			this.containerEl.focus({ preventScroll: true });
			this.render();
		};

		input.addEventListener("keydown", (evt) => {
			evt.stopPropagation();
			if (evt.isComposing) return;
			if (evt.key === "Enter" || evt.key === "Tab") {
				evt.preventDefault();
				void finish(true);
			} else if (evt.key === "Escape") {
				evt.preventDefault();
				void finish(false);
			}
		});
		input.addEventListener("blur", () => {
			// Switching to another app keeps the edit open; clicking elsewhere commits.
			if (!document.hasFocus()) return;
			void finish(true);
		});
		input.addEventListener("mousedown", (evt) => evt.stopPropagation());

		window.requestAnimationFrame(() => {
			if (this.inlineEditInput !== input) return;
			input.focus({ preventScroll: false });
			if (edit.selectAll) {
				input.select();
				edit.selectAll = false;
			} else {
				input.setSelectionRange(input.value.length, input.value.length);
			}
		});
	}

	/**
	 * F2 while focus is in the tree edits the selected row's label. Obsidian binds F2 to
	 * "Rename file" (which would rename the base itself) and runs hotkeys before DOM
	 * listeners, so the tree pushes its own key scope while it has focus. Obsidian swaps
	 * the active scope on focus changes, so the scope is re-pushed after each focusin.
	 */
	private registerTreeKeyScope(): void {
		const scope = new Scope(this.app.scope);
		scope.register([], "F2", () => {
			const active = document.activeElement;
			const inEditor =
				active instanceof HTMLElement &&
				Boolean(active.closest(".bases-structure-cell, .bases-structure-inline-edit"));
			const row = this.getActionRow();
			if (!inEditor && row && !this.inlineEditInput) this.startInlineEdit(row.branchKey, 0);
			return false;
		});
		const sync = () => {
			window.setTimeout(() => {
				this.app.keymap.popScope(scope);
				if (this.containsFocus()) this.app.keymap.pushScope(scope);
			}, 0);
		};
		this.registerDomEvent(this.containerEl, "focusin", sync);
		this.registerDomEvent(this.containerEl, "focusout", sync);
		this.register(() => this.app.keymap.popScope(scope));
	}

	/** After a rename, keep expansion/selection on branch keys that contain the old path. */
	private remapPathInKeys(oldPath: string, newPath: string): void {
		const remap = (key: string) =>
			key
				.split(">")
				.map((segment) => (segment === oldPath ? newPath : segment))
				.join(">");
		this.expandedBranchKeys = new Set([...this.expandedBranchKeys].map(remap));
		this.selectedBranchKeys = new Set([...this.selectedBranchKeys].map(remap));
		if (this.selectionAnchorBranchKey) {
			this.selectionAnchorBranchKey = remap(this.selectionAnchorBranchKey);
		}
		if (this.cursorBranchKey) {
			this.cursorBranchKey = remap(this.cursorBranchKey);
		}
	}

	private toggleExpanded(branchKey: string): void {
		if (this.expandedBranchKeys.has(branchKey)) {
			this.expandedBranchKeys.delete(branchKey);
		} else {
			this.expandedBranchKeys.add(branchKey);
		}
	}

	private applyShiftRangeSelection(clickedBranchKey: string): void {
		const order = this.visibleRowOrder;
		if (this.selectionAnchorBranchKey === null) {
			this.selectionAnchorBranchKey = clickedBranchKey;
			this.selectedBranchKeys = new Set([clickedBranchKey]);
			return;
		}
		const i0 = order.findIndex((r) => r.branchKey === this.selectionAnchorBranchKey);
		const i1 = order.findIndex((r) => r.branchKey === clickedBranchKey);
		if (i0 < 0 || i1 < 0) {
			this.selectionAnchorBranchKey = clickedBranchKey;
			this.selectedBranchKeys = new Set([clickedBranchKey]);
			return;
		}
		const lo = Math.min(i0, i1);
		const hi = Math.max(i0, i1);
		this.selectedBranchKeys = new Set(order.slice(lo, hi + 1).map((r) => r.branchKey));
	}

	private dedupeDragSources(sources: DragSourceItem[]): DragSourceItem[] {
		const seen = new Set<string>();
		const out: DragSourceItem[] = [];
		for (const s of sources) {
			if (seen.has(s.filePath)) continue;
			seen.add(s.filePath);
			out.push(s);
		}
		return out;
	}

	private sortSourcesDeepestFirst(sources: DragSourceItem[]): DragSourceItem[] {
		const depthByPath = new Map(this.visibleRowOrder.map((r) => [r.filePath, r.depth] as const));
		return [...sources].sort((a, b) => {
			const da = depthByPath.get(a.filePath) ?? 0;
			const db = depthByPath.get(b.filePath) ?? 0;
			return db - da;
		});
	}

	private clearDropHighlights(): void {
		this.dropHighlightRowEl?.removeClass(...Object.values(DROP_POSITION_CLASS));
		this.dropHighlightRowEl?.style.removeProperty("--bases-structure-drop-depth");
		this.dropHighlightRowEl = null;
	}

	/**
	 * Resolve a drop on `row`. Middle = make child; top quarter = insert before (manual
	 * order only). Bottom quarter (manual order only):
	 * - below an expanded parent: insert as its first child (where the line is drawn);
	 * - below the last row of one or more branches: the pointer's X picks the level, so
	 *   moving left past the indents inserts after the parent, grandparent, ... instead;
	 * - otherwise: insert after this row.
	 */
	private computeDropTarget(row: HTMLElement, clientX: number, clientY: number): DropTarget | null {
		const key = row.getAttr("data-branch-key");
		const path = row.getAttr("data-file-path");
		if (!key || !path) return null;
		const parentRaw = row.getAttr("data-parent-path");
		const parent: ParentPath = parentRaw ? parentRaw : null;
		const index = this.visibleRowOrder.findIndex((r) => r.branchKey === key);
		const depth = index >= 0 ? this.visibleRowOrder[index]!.depth : 0;
		const self = (position: DropPosition): DropTarget => ({
			position,
			targetPath: path,
			targetKey: key,
			targetParent: parent,
			indicatorDepth: depth,
		});
		if (!this.nextProperty) return self("into");

		const rect = row.getBoundingClientRect();
		const edge = rect.height * 0.25;
		const y = clientY - rect.top;
		if (y < edge) return self("before");
		if (y <= rect.height - edge) return self("into");

		const next = index >= 0 ? this.visibleRowOrder[index + 1] : undefined;
		if (next && next.depth > depth && next.branchKey.startsWith(`${key}>`)) {
			return {
				position: "before",
				targetPath: next.filePath,
				targetKey: next.branchKey,
				targetParent: next.parentPath,
				indicatorDepth: next.depth,
			};
		}

		// Levels this row closes: from its own depth up to the next row's depth.
		const minDepth = next ? Math.min(next.depth, depth) : 0;
		let level = depth;
		if (minDepth < depth) {
			const cell = row.querySelector(".bases-structure-tree-cell");
			const style = cell instanceof HTMLElement ? getComputedStyle(cell) : null;
			const indent = parseFloat(style?.getPropertyValue("--bases-structure-indent") ?? "") || 22;
			const inset = parseFloat(style?.getPropertyValue("--bases-structure-tree-inset") ?? "") || 8;
			const left = (cell instanceof HTMLElement ? cell.getBoundingClientRect().left : rect.left) + inset;
			const pointerLevel = Math.floor((clientX - left) / indent);
			level = Math.max(minDepth, Math.min(depth, pointerLevel));
		}
		if (level === depth) return self("after");
		const parts = key.split(">");
		const ancestorKey = parts.slice(0, level + 1).join(">");
		return {
			position: "after",
			targetPath: parts[level]!,
			targetKey: ancestorKey,
			targetParent: level > 0 ? parts[level - 1]! : null,
			indicatorDepth: level,
		};
	}

	/**
	 * Ensures the row for {@link branchKey} and every ancestor row is expanded.
	 * Keys follow {@link buildTree}: `rootPath`, then `rootPath>childPath`, etc.
	 */
	private expandAncestorsByBranchKey(branchKey: string): void {
		if (!branchKey) return;
		const parts = branchKey.split(">");
		let prefix = "";
		for (let i = 0; i < parts.length; i++) {
			const segment = parts[i];
			if (segment === undefined || segment.length === 0) continue;
			prefix = i === 0 ? segment : `${prefix}>${segment}`;
			this.expandedBranchKeys.add(prefix);
		}
	}

	private async getUniqueNotePath(folderPath: string, baseName: string): Promise<string> {
		const prefix =
			folderPath === "" || folderPath === "/" ? "" : folderPath.replace(/\/$/, "") + "/";
		let path = `${prefix}${baseName}.md`;
		let i = 1;
		while (this.app.vault.getAbstractFileByPath(path)) {
			path = `${prefix}${baseName} ${i}.md`;
			i++;
		}
		return path;
	}

	/** True when focus is inside this view (used to route plugin commands). */
	containsFocus(): boolean {
		const active = document.activeElement;
		return active instanceof Node && this.containerEl.contains(active);
	}

	isInside(el: HTMLElement): boolean {
		return el.contains(this.containerEl);
	}

	/** The row keyboard actions apply to: the cursor row, else the single selected row. */
	private getActionRow(): VisibleRowRef | null {
		const keys = [
			this.cursorBranchKey,
			this.selectedBranchKeys.size === 1 ? [...this.selectedBranchKeys][0] : null,
			this.selectionAnchorBranchKey,
		];
		for (const key of keys) {
			const row = key ? this.visibleRowOrder.find((r) => r.branchKey === key) : undefined;
			if (row) return row;
		}
		return null;
	}

	hasActionRow(): boolean {
		return this.getActionRow() !== null;
	}

	/** Command / shortcut entry point: add a sibling below, or a child of, the selected row. */
	addNoteFromSelection(kind: QuickAddKind): boolean {
		const row = this.getActionRow();
		if (!row) return false;
		void this.addNoteRelativeTo(row, kind);
		return true;
	}

	/**
	 * Creates an empty note in the reference note's folder (running the Templater template
	 * like "Create sub-note"), links it as a sibling below or a child of the reference row,
	 * selects it without leaving the tree, then prompts for its name.
	 */
	private async addNoteRelativeTo(ref: VisibleRowRef, kind: QuickAddKind): Promise<void> {
		const loc = getPluginLocale();
		this.relationProperty = this.getRelationPropertyFromConfig();
		const refFile = this.app.vault.getAbstractFileByPath(ref.filePath);
		if (!(refFile instanceof TFile)) return;

		const parentPath: ParentPath = kind === "child" ? ref.filePath : ref.parentPath;
		const parentBranchKey =
			kind === "child"
				? ref.branchKey
				: ref.branchKey.includes(">")
					? ref.branchKey.slice(0, ref.branchKey.lastIndexOf(">"))
					: null;

		let newFile: TFile;
		try {
			newFile = await this.createNoteWithTemplate(refFile.parent?.path ?? "");
			if (parentPath) {
				const parentLink = this.formatRelationLinkToParent(parentPath, newFile);
				await this.app.fileManager.processFrontMatter(newFile, (fm: Record<string, unknown>) => {
					fm[this.relationProperty] = [parentLink];
				});
			}
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			new Notice(t(loc, "couldNotCreateSubNote", { detail }), 8000);
			return;
		}

		if (this.nextProperty) {
			const key = groupKey(parentPath);
			const group = (this.lastSiblingOrder.get(key) ?? []).filter((p) => p !== newFile.path);
			const editor = this.createNextLinkEditor();
			if (kind === "sibling") {
				// Inserting at a position fixes the whole group's order (same rule as a reorder drop).
				const order = [...group];
				const index = order.indexOf(ref.filePath);
				order.splice(index < 0 ? order.length : index + 1, 0, newFile.path);
				editor.applyOrder(order, new Set(group));
			} else if (this.lastLinkedGroups.has(key)) {
				editor.applyOrder([...group, newFile.path], new Set(group));
			}
			await this.commitNextLinks(editor);
		}

		if (parentBranchKey) this.expandAncestorsByBranchKey(parentBranchKey);
		const newKey = parentBranchKey ? `${parentBranchKey}>${newFile.path}` : newFile.path;
		this.selectedBranchKeys = new Set([newKey]);
		this.selectionAnchorBranchKey = newKey;
		this.cursorBranchKey = newKey;
		// Wait for Bases to report the new note before the inline editor can mount on its row.
		this.startInlineEdit(newKey, 5000);
	}

	/** Empty note in `folderPath`, with the view's (or automatic) Templater template applied. */
	private async createNoteWithTemplate(folderPath: string): Promise<TFile> {
		const loc = getPluginLocale();
		const notePath = await this.getUniqueNotePath(folderPath, t(loc, "newNoteBaseName"));
		const newFile = await this.app.vault.create(notePath, "");
		const templatePath = this.getSubNoteTemplatePathFromConfig();
		if (templatePath.length > 0) {
			const applied = await applyExplicitTemplaterTemplate(this.app, templatePath, newFile, loc);
			if (!applied.ok) {
				if (applied.reason.length > 0) {
					new Notice(applied.reason, 8000);
				}
				await waitForAutomaticTemplaterOnFile(this.app, newFile);
			}
		} else {
			await waitForAutomaticTemplaterOnFile(this.app, newFile);
		}
		return newFile;
	}

	private async handleDropOnFile(
		targetFilePath: string,
		targetBranchKey: string,
		isCopyMode: boolean,
		position: DropPosition = "into",
		targetParentPath: ParentPath = null,
	): Promise<void> {
		this.stopDragAutoScroll();
		const drag = this.dragState;
		this.dragState = null;
		this.isCtrlPressed = false;
		this.clearDropHighlights();
		if (!drag) return;

		if (position !== "into" && this.nextProperty) {
			await this.handleReorderDrop(
				drag.sources,
				targetFilePath,
				targetParentPath,
				position,
				isCopyMode,
			);
			this.render();
			return;
		}

		const loc = getPluginLocale();
		const ordered = this.sortSourcesDeepestFirst(drag.sources);
		const groups = this.lastSiblingOrder;
		const editor = this.nextProperty ? this.createNextLinkEditor() : null;
		const appended: string[] = [];
		let moved = 0;
		for (const item of ordered) {
			if (item.filePath === targetFilePath) {
				continue;
			}
			const entries = this.getAllEntries();
			const entryMap = new Map(entries.map((e) => [e.file.path, e] as const));
			const sourceEntry = entryMap.get(item.filePath);
			const targetEntry = entryMap.get(targetFilePath);
			if (!sourceEntry || !targetEntry) {
				continue;
			}
			const { childrenMap } = this.buildRelationMaps(entries);
			if (this.wouldCreateCycle(item.filePath, targetFilePath, childrenMap)) {
				if (ordered.length === 1) {
					new Notice(t(loc, "noticeCycle"));
				}
				continue;
			}
			try {
				await this.updateRelationForMove(
					sourceEntry.file,
					targetEntry.file.path,
					item.parentPath,
					isCopyMode,
				);
				moved += 1;
				if (editor && item.parentPath !== targetFilePath) {
					if (!isCopyMode) {
						editor.spliceOut(item.filePath, groups.get(groupKey(item.parentPath)) ?? []);
					}
					appended.push(item.filePath);
				}
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				new Notice(
					t(loc, "couldNotSaveRelation", {
						name: sourceEntry.file.basename,
						detail,
					}),
					8000,
				);
			}
		}

		if (editor) {
			// Target already manually ordered: new children go to the end, in visual order.
			if (appended.length > 0 && this.lastLinkedGroups.has(targetFilePath)) {
				const group = groups.get(targetFilePath) ?? [];
				const rowIndex = new Map(this.visibleRowOrder.map((r, i) => [r.filePath, i] as const));
				const added = appended
					.filter((p) => !group.includes(p))
					.sort((a, b) => (rowIndex.get(a) ?? 0) - (rowIndex.get(b) ?? 0));
				editor.applyOrder([...group, ...added], new Set(group));
			}
			await this.commitNextLinks(editor);
		}

		if (moved > 0) {
			this.selectedBranchKeys.clear();
			this.selectionAnchorBranchKey = null;
			this.expandedBranchKeys.add(targetBranchKey);
		}
		this.render();
	}

	private wouldCreateCycle(
		sourcePath: string,
		newParentPath: string,
		childrenMap: Map<string, string[]>,
	): boolean {
		const stack = [sourcePath];
		const seen = new Set<string>();
		while (stack.length > 0) {
			const current = stack.pop()!;
			if (current === newParentPath) {
				return true;
			}
			if (seen.has(current)) continue;
			seen.add(current);
			const children = childrenMap.get(current) ?? [];
			stack.push(...children);
		}
		return false;
	}

	/** `newParentPath` null = make it a top-level note (removes `oldParentPath` only). */
	private async updateRelationForMove(
		file: TFile,
		newParentPath: string | null,
		oldParentPath: ParentPath,
		isCopyMode: boolean,
	): Promise<void> {
		// Dropping onto the current parent must not remove that parent below.
		if (newParentPath === oldParentPath) return;
		if (newParentPath === null && isCopyMode) return;
		const property = this.relationProperty;
		const newParentLink =
			newParentPath === null ? null : this.formatRelationLinkToParent(newParentPath, file);

		await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
			const current = fm[property];
			const rawLinks = this.normalizeFrontmatterLinks(current);
			const relationItems = rawLinks.map((raw) => ({
				raw,
				resolvedPath: this.resolvePathFromString(raw, file),
			}));

			const alreadyHasNewParent = relationItems.some(
				(item) => item.resolvedPath === newParentPath,
			);
			if (newParentLink !== null && !alreadyHasNewParent) {
				relationItems.push({ raw: newParentLink, resolvedPath: newParentPath });
			}

			if (!isCopyMode && oldParentPath) {
				for (let i = relationItems.length - 1; i >= 0; i--) {
					const item = relationItems[i];
					if (item && item.resolvedPath === oldParentPath) {
						relationItems.splice(i, 1);
						break;
					}
				}
			}

			const links = relationItems.map((item) => item.raw);
			if (links.length === 0) {
				delete fm[property];
			} else {
				fm[property] = links;
			}
		});
	}

	private normalizeFrontmatterLinks(rawValue: unknown): string[] {
		if (!rawValue) return [];
		if (Array.isArray(rawValue)) {
			return rawValue.filter((v): v is string => typeof v === "string");
		}
		if (typeof rawValue === "string") {
			return [rawValue];
		}
		return [];
	}

	/**
	 * Link text for `relationProperty` when reparenting — matches vault **Settings → Files & links**
	 * (wikilinks vs Markdown links) and shortest path, same as the editor.
	 */
	private formatRelationLinkToParent(parentPath: string, childFile: TFile): string {
		const parent = this.app.vault.getAbstractFileByPath(parentPath);
		if (!(parent instanceof TFile)) {
			return this.formatFallbackRelationLink(parentPath);
		}
		return this.app.fileManager.generateMarkdownLink(parent, childFile.path);
	}

	private useMarkdownLinksSetting(): boolean {
		const vault = this.app.vault as unknown as { getConfig?: (key: string) => unknown };
		return Boolean(vault.getConfig?.("useMarkdownLinks"));
	}

	/** If the parent file is missing from the vault, approximate user link style (wikilink vs md). */
	private formatFallbackRelationLink(path: string): string {
		const useMd = this.useMarkdownLinksSetting();
		const normalized = path.replace(/\\/g, "/");
		const stem = normalized.endsWith(".md") ? normalized.slice(0, -3) : normalized;
		const label = stem.includes("/") ? (stem.split("/").pop() ?? stem) : stem;
		if (useMd) {
			const href = encodeURI(normalized + (normalized.endsWith(".md") ? "" : ".md"));
			return `[${label}](${href})`;
		}
		return `[[${stem}]]`;
	}

	static getViewOptions(app: App): ViewOption[] {
		const loc = getPluginLocale();
		return [
			{
				key: "relationProperty",
				displayName: t(loc, "viewOptionRelationProperty"),
				type: "text",
				default: DEFAULT_RELATION_PROPERTY,
				placeholder: t(loc, "viewOptionRelationPlaceholder"),
			},
			{
				key: "nextProperty",
				displayName: t(loc, "viewOptionNextProperty"),
				type: "text",
				default: "",
				placeholder: t(loc, "viewOptionNextPlaceholder"),
			},
			{
				key: "treeProperty",
				displayName: t(loc, "viewOptionTreeProperty"),
				type: "property",
				default: "",
				placeholder: t(loc, "viewOptionTreePropertyPlaceholder"),
			},
			{
				key: "handleColorProperty",
				displayName: t(loc, "viewOptionHandleColor"),
				type: "property",
				default: "",
				placeholder: t(loc, "viewOptionHandleColorPlaceholder"),
			},
			{
				key: "cardWidth",
				displayName: t(loc, "viewOptionCardWidth"),
				type: "dropdown",
				default: "visible",
				options: {
					visible: t(loc, "cardWidthVisible"),
					tree: t(loc, "cardWidthTree"),
					fixed: t(loc, "cardWidthFixed"),
				},
			},
			{
				key: "labelEditProperty",
				displayName: t(loc, "viewOptionLabelEditProperty"),
				type: "property",
				default: "",
				placeholder: t(loc, "viewOptionLabelEditPlaceholder"),
				filter: (prop: BasesPropertyId) => prop.startsWith("note."),
			},
			{
				key: "subNoteTemplate",
				displayName: t(loc, "viewOptionSubNoteTemplate"),
				type: "file",
				default: "",
				placeholder: t(loc, "viewOptionSubNotePlaceholder"),
				filter: (file: TFile) => subNoteTemplateFileFilter(app, file),
			},
		];
	}
}
