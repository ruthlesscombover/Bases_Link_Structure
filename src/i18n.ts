/**
 * UI locale mirrors Obsidian **Settings → About → Language** via the same storage key
 * the app uses (`language` in localStorage). Russian → `ru`; everything else → English.
 */
export type PluginLocale = "en" | "ru";

const messages = {
	en: {
		basesViewName: "Structure",
		settingsDescription:
			"This plugin currently uses per-view settings in the bases view.",
		renameEmptyName: "Enter a file name.",
		renameFileExists: "A file with this name already exists.",
		emptyNoEntries: "No entries found.",
		emptyNoRoots: "No roots found. Check for cyclic relations.",
		emptyNoMatch: 'No notes match "{q}".',
		expandAll: "Expand all",
		expandAllAria: "Expand all branches",
		collapseAll: "Collapse all",
		collapseAllAria: "Collapse all branches",
		showActiveFile: "Show active file",
		showActiveFileAria:
			"Expand path to active note, scroll to it; repeat to cycle duplicate rows",
		filterPlaceholder: "Filter by properties…",
		filterAria: "Filter tree by visible property values",
		clearFilterAria: "Clear filter",
		noticeNoActiveNote: "No active note.",
		noticeNothingToShow: "Nothing to show in this view.",
		noticeActiveNotInBase: "Active note is not in this base.",
		noticeActiveHiddenFilter: "Active note is hidden by the current filter.",
		noticeOccurrenceHiddenFilter:
			"This occurrence is hidden by the current filter.",
		menuRename: "Rename",
		menuDeleteFile: "Delete file",
		menuCreateSubNote: "Create sub-note",
		toggleBranchAria: "Expand or collapse branch",
		spineCollapseAria: "Collapse branch",
		newNoteBaseName: "New note",
		noticeCycle: "This operation would create a cycle.",
		couldNotCreateSubNote: "Could not create sub-note: {detail}",
		couldNotSaveRelation:
			'Could not save relation for "{name}": {detail}',
		viewOptionRelationProperty: "Relation property",
		viewOptionRelationPlaceholder: "up",
		viewOptionNextProperty: "Next property (manual order)",
		viewOptionNextPlaceholder: "next (empty = Bases sort)",
		dragHandleAria: "Drag to move",
		rowAddSibling: "Add sibling below (Enter)",
		rowAddChild: "Add child (Tab)",
		cmdAddSibling: "Add sibling note below selected row",
		cmdAddChild: "Add child note to selected row",
		menuMoveUp: "Move up",
		menuMoveDown: "Move down",
		manualOrderIndicatorAria: 'Manual order from "{property}" links; Bases sort is the fallback',
		couldNotSaveOrder: "Could not save order: {detail}",
		viewOptionLabelEditProperty: "Formula label edits",
		viewOptionLabelEditPlaceholder: "File name",
		viewOptionHandleColor: "Handle color",
		viewOptionCardWidth: "Card width",
		cardWidthVisible: "Fill column (deepest visible row)",
		cardWidthTree: "Fill column (deepest note in tree)",
		cardWidthFixed: "Fixed",
		viewOptionHandleColorPlaceholder: "Theme grey (property or formula with a CSS color)",
		inlineEditAria: "Name",
		viewOptionTreeProperty: "Tree label",
		viewOptionTreePropertyPlaceholder: "First column",
		viewOptionSubNoteTemplate: "Sub-note template",
		viewOptionSubNotePlaceholder: "Template from Templater folder",
		tplNotInstalled:
			"Templater is not installed or does not expose write_template_to_file.",
		tplTemplateNotFound: "Template file not found: {path}",
		tplTemplaterFailed: "Templater: {msg}",
	},
	ru: {
		basesViewName: "Структура",
		settingsDescription:
			"Сейчас плагин использует настройки отдельно для каждого вида Bases.",
		renameEmptyName: "Введите имя файла.",
		renameFileExists: "Файл с таким именем уже существует.",
		emptyNoEntries: "Записей не найдено.",
		emptyNoRoots: "Корней не найдено. Проверьте циклические связи.",
		emptyNoMatch: 'Нет заметок по запросу «{q}».',
		expandAll: "Развернуть всё",
		expandAllAria: "Развернуть все ветки",
		collapseAll: "Свернуть всё",
		collapseAllAria: "Свернуть все ветки",
		showActiveFile: "Показать активный файл",
		showActiveFileAria:
			"Развернуть путь к активной заметке и прокрутить к ней; повтор — следующий дубликат строки",
		filterPlaceholder: "Фильтр по свойствам…",
		filterAria: "Фильтр дерева по значениям видимых свойств",
		clearFilterAria: "Сбросить фильтр",
		noticeNoActiveNote: "Нет активной заметки.",
		noticeNothingToShow: "В этом виде нечего показать.",
		noticeActiveNotInBase: "Активная заметка не входит в эту базу.",
		noticeActiveHiddenFilter:
			"Активная заметка скрыта текущим фильтром.",
		noticeOccurrenceHiddenFilter:
			"Эта строка скрыта текущим фильтром.",
		menuRename: "Переименовать",
		menuDeleteFile: "Удалить файл",
		menuCreateSubNote: "Создать подзаметку",
		toggleBranchAria: "Развернуть или свернуть ветку",
		spineCollapseAria: "Свернуть ветку",
		newNoteBaseName: "Новая заметка",
		noticeCycle: "Эта операция создаст цикл.",
		couldNotCreateSubNote: "Не удалось создать подзаметку: {detail}",
		couldNotSaveRelation:
			'Не удалось сохранить связь для «{name}»: {detail}',
		viewOptionRelationProperty: "Свойство связи",
		viewOptionRelationPlaceholder: "up",
		viewOptionNextProperty: "Свойство «следующий» (ручной порядок)",
		viewOptionNextPlaceholder: "next (пусто = сортировка Bases)",
		dragHandleAria: "Перетащите, чтобы переместить",
		rowAddSibling: "Добавить соседнюю ниже (Enter)",
		rowAddChild: "Добавить дочернюю (Tab)",
		cmdAddSibling: "Добавить соседнюю заметку под выбранной строкой",
		cmdAddChild: "Добавить дочернюю заметку к выбранной строке",
		menuMoveUp: "Переместить вверх",
		menuMoveDown: "Переместить вниз",
		manualOrderIndicatorAria: "Ручной порядок по ссылкам «{property}»; сортировка Bases — запасной вариант",
		couldNotSaveOrder: "Не удалось сохранить порядок: {detail}",
		viewOptionLabelEditProperty: "Правка подписи-формулы",
		viewOptionLabelEditPlaceholder: "Имя файла",
		viewOptionHandleColor: "Цвет маркера",
		viewOptionHandleColorPlaceholder: "Серый темы (свойство или формула с CSS-цветом)",
		viewOptionCardWidth: "Ширина карточек",
		cardWidthVisible: "По ширине столбца (самая глубокая видимая строка)",
		cardWidthTree: "По ширине столбца (самая глубокая заметка в дереве)",
		cardWidthFixed: "Фиксированная",
		inlineEditAria: "Имя",
		viewOptionTreeProperty: "Подпись дерева",
		viewOptionTreePropertyPlaceholder: "Первый столбец",
		viewOptionSubNoteTemplate: "Шаблон подзаметки",
		viewOptionSubNotePlaceholder: "Шаблон из папки Templater",
		tplNotInstalled:
			"Templater не установлен или не предоставляет write_template_to_file.",
		tplTemplateNotFound: "Файл шаблона не найден: {path}",
		tplTemplaterFailed: "Templater: {msg}",
	},
} as const;

export type MessageKey = keyof typeof messages.en;

/** Root `window.localStorage` key Obsidian uses for UI language (not vault-scoped `App#loadLocalStorage`). */
function getObsidianLanguageCode(): string | null {
	try {
		return window.localStorage.getItem("language");
	} catch {
		return null;
	}
}

export function getPluginLocale(): PluginLocale {
	return getObsidianLanguageCode() === "ru" ? "ru" : "en";
}

export function t(locale: PluginLocale, key: MessageKey, vars?: Record<string, string>): string {
	let template: string = messages[locale][key];
	if (vars) {
		for (const k of Object.keys(vars)) {
			const v = vars[k];
			if (v === undefined) continue;
			template = template.split(`{${k}}`).join(v);
		}
	}
	return template;
}
