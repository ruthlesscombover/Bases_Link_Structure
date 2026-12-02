import { App, ButtonComponent, Modal, Notice, TFile, normalizePath } from "obsidian";
import { getPluginLocale, t } from "./i18n";

export interface RenameNoteModalOptions {
	onRenamed?: (newPath: string) => void;
	onClose?: () => void;
}

export class RenameNoteModal extends Modal {
	constructor(
		app: App,
		private readonly file: TFile,
		private readonly options: RenameNoteModalOptions = {},
	) {
		super(app);
	}

	onClose(): void {
		this.contentEl.empty();
		this.options.onClose?.();
	}

	onOpen(): void {
		const { contentEl } = this;
		const loc = getPluginLocale();
		contentEl.empty();
		this.setTitle(t(loc, "renameTitle"));

		const stem = this.file.basename.replace(/\.md$/i, "");
		const input = contentEl.createEl("input", {
			type: "text",
			cls: "rename-note-modal-input",
			value: stem,
			attr: { spellcheck: "false" },
		});

		const btnRow = contentEl.createDiv({ cls: "rename-note-modal-buttons" });
		new ButtonComponent(btnRow).setButtonText(t(loc, "renameCancel")).onClick(() => this.close());
		new ButtonComponent(btnRow)
			.setButtonText(t(loc, "renameSubmit"))
			.setCta()
			.onClick(() => {
				void this.submit(input.value);
			});

		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				void this.submit(input.value);
			}
		});

		window.setTimeout(() => {
			input.focus();
			input.select();
		}, 0);
	}

	private async submit(raw: string): Promise<void> {
		const loc = getPluginLocale();
		const name = raw.trim();
		if (!name) {
			new Notice(t(loc, "renameEmptyName"));
			return;
		}
		const base = /\.md$/i.test(name) ? name : `${name}.md`;
		const parentPath = this.file.parent?.path ?? "";
		const newPath = normalizePath(parentPath ? `${parentPath}/${base}` : base);
		if (newPath === this.file.path) {
			this.close();
			return;
		}
		if (this.app.vault.getAbstractFileByPath(newPath)) {
			new Notice(t(loc, "renameFileExists"));
			return;
		}
		try {
			await this.app.fileManager.renameFile(this.file, newPath);
			this.options.onRenamed?.(newPath);
			this.close();
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			new Notice(msg);
		}
	}
}

export function openRenameNoteModal(
	app: App,
	file: TFile,
	options?: RenameNoteModalOptions,
): void {
	new RenameNoteModal(app, file, options).open();
}

/** Prompt for a text value and store it in a frontmatter property (e.g. the tree label). */
export class SetPropertyModal extends Modal {
	constructor(
		app: App,
		private readonly file: TFile,
		private readonly propertyKey: string,
		private readonly label: string,
		private readonly onDone?: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		const loc = getPluginLocale();
		contentEl.empty();
		this.setTitle(this.label);

		const fm = this.app.metadataCache.getFileCache(this.file)?.frontmatter as
			| Record<string, unknown>
			| undefined;
		const current = fm?.[this.propertyKey];
		const input = contentEl.createEl("input", {
			type: "text",
			cls: "rename-note-modal-input",
			value: typeof current === "string" ? current : "",
			attr: { spellcheck: "false" },
		});

		const btnRow = contentEl.createDiv({ cls: "rename-note-modal-buttons" });
		new ButtonComponent(btnRow).setButtonText(t(loc, "renameCancel")).onClick(() => this.close());
		new ButtonComponent(btnRow)
			.setButtonText(t(loc, "setPropertySubmit"))
			.setCta()
			.onClick(() => {
				void this.submit(input.value);
			});

		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				void this.submit(input.value);
			}
		});

		window.setTimeout(() => {
			input.focus();
			input.select();
		}, 0);
	}

	onClose(): void {
		this.contentEl.empty();
		this.onDone?.();
	}

	private async submit(raw: string): Promise<void> {
		const value = raw.trim();
		try {
			await this.app.fileManager.processFrontMatter(this.file, (fm: Record<string, unknown>) => {
				if (value) {
					fm[this.propertyKey] = value;
				} else {
					delete fm[this.propertyKey];
				}
			});
			this.close();
		} catch (e) {
			new Notice(e instanceof Error ? e.message : String(e));
		}
	}
}

export function openSetPropertyModal(
	app: App,
	file: TFile,
	propertyKey: string,
	label: string,
	onDone?: () => void,
): void {
	new SetPropertyModal(app, file, propertyKey, label, onDone).open();
}
