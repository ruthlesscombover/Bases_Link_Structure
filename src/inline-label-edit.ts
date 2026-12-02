import { App, BasesPropertyId, Notice, TFile, normalizePath } from "obsidian";
import { getPluginLocale, t } from "./i18n";
import { parseBasesPropertyKey } from "./structure-cells";

/** What an inline edit of the tree label changes. */
export type LabelEditTarget = { kind: "file" } | { kind: "property"; key: string };

function notePropertyKey(id: BasesPropertyId | null): string | null {
	if (!id) return null;
	const { type, name } = parseBasesPropertyKey(id);
	return type === "note" ? name : null;
}

/**
 * File-name label → rename the file; note property label → set that property.
 * Labels that cannot be written back (formulas, other file.* values) edit the
 * fallback note property when one is configured, otherwise the file name.
 */
export function resolveLabelEditTarget(
	treePropertyId: BasesPropertyId | null,
	fallbackPropertyId: BasesPropertyId | null,
): LabelEditTarget {
	const direct = notePropertyKey(treePropertyId);
	if (direct) return { kind: "property", key: direct };
	if (treePropertyId) {
		const { type, name } = parseBasesPropertyKey(treePropertyId);
		if (type === "file" && (name === "name" || name === "basename")) return { kind: "file" };
	} else {
		return { kind: "file" };
	}
	const fallback = notePropertyKey(fallbackPropertyId);
	return fallback ? { kind: "property", key: fallback } : { kind: "file" };
}

export function initialLabelValue(app: App, file: TFile, target: LabelEditTarget): string {
	if (target.kind === "file") return file.basename;
	const fm = app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
	const value = fm?.[target.key];
	return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

/** Applies the edit. Returns the new file path when the file was renamed, else null. */
export async function commitLabelEdit(
	app: App,
	file: TFile,
	target: LabelEditTarget,
	raw: string,
): Promise<string | null> {
	const loc = getPluginLocale();
	const value = raw.trim();
	if (target.kind === "property") {
		if (value === initialLabelValue(app, file, target)) return null;
		await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
			if (value) {
				fm[target.key] = value;
			} else {
				delete fm[target.key];
			}
		});
		return null;
	}

	if (!value) {
		new Notice(t(loc, "renameEmptyName"));
		return null;
	}
	const base = /\.md$/i.test(value) ? value : `${value}.md`;
	const folder = file.parent?.path ?? "";
	const newPath = normalizePath(folder && folder !== "/" ? `${folder}/${base}` : base);
	if (newPath === file.path) return null;
	if (app.vault.getAbstractFileByPath(newPath)) {
		new Notice(t(loc, "renameFileExists"));
		return null;
	}
	await app.fileManager.renameFile(file, newPath);
	return newPath;
}
