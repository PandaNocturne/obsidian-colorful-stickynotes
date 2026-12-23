import {
	Component,
	ItemView,
	MarkdownRenderer,
	Menu,
	TAbstractFile,
	TFile,
	TFolder,
	WorkspaceLeaf,
	debounce,
	normalizePath,
	setIcon,
	type Debouncer
} from 'obsidian';
import type ColorfulStickyNotesPlugin from '../main';
import { t } from '../lang/helpers';
import type { MessageKey } from '../lang/locale/en';
import { clampViewContentZoom } from '../settings';
import {
	VIEW_STICKY_NOTE_LIST,
	NOTE_LIST_WORKSPACE_FILTER_ACTIVE_ID,
	NOTE_LIST_WORKSPACE_FILTER_UNCATEGORIZED_ID,
	NOTE_LIST_WORKSPACE_FILTER_UNGROUPED_ID,
	NOTE_LIST_WORKSPACE_FILTER_UNTAGGED_ID,
	WS_TAB_GROUP_UNGROUPED_ID,
	type NoteListArchiveFilter,
	type NoteListFloatOpenFilter,
	type NoteListSort,
	type StickyColorId,
	type StickyWorkspace
} from '../types';
import '../obsidian-augmentations';
import { resolveStickyBgColorForFile } from '../utils/sticky-bg-from-file';
import { resolveStickyArchivedForFile } from '../utils/sticky-archived-from-file';
import { SHEET_COLOR_ORDER } from '../sticky/sticky-color-order';
import { ListBatchDeleteConfirmModal } from '../modals/ListBatchDeleteConfirmModal';
import { collectMarkdownUnderFolder } from '../utils/collect-markdown-under-folder';
import {
	buildPaginationEntries,
	compareStickyListFiles,
	filterStickyFilesByArchiveFilter,
	filterStickyFilesByColors,
	filterStickyFilesByKeywords,
	pinnedSortRank
} from '../utils/query-sticky-list';
import {
	appendGroupedWorkspacePicker,
	buildWorkspaceMenuGroups
} from '../utils/workspace-transfer-menu';
import { hashPathList } from '../utils/hash-path-list';
import { mapPool } from '../utils/map-pool';
import {
	mountStickyTagToolbar,
	type StickyTagToolbarHandle
} from '../utils/sticky-tag-toolbar';
import { getStickyTagsForFile } from '../utils/sticky-tags-from-file';
import { resolveWorkspaceTabGroupId } from '../workspace-store';
import {
	InlineStickyCardEditor,
	isStickyCardInlineEditTarget
} from '../utils/inline-sticky-card-editor';

/** 列表卡片预览：维基嵌入语法，由 Obsidian 按阅读视图嵌入管线渲染整篇便笺。 */
function listPreviewEmbedMarkdown(file: TFile): string {
	const pathNoExt = file.path.replace(/\.md$/i, '');
	return `![[${pathNoExt}]]\n`;
}

/** 展开/紧凑工具栏上的排序按钮默认图标（时间类排序共用；文件名称排序另设 `toolbarIcon`）。 */
const NOTE_LIST_SORT_TOOLBAR_ICON = 'arrow-down-wide-narrow';

/** 排序模式：`menuIcon` 用于菜单行；`toolbarIcon` 省略时工具栏按钮用 `NOTE_LIST_SORT_TOOLBAR_ICON`。 */
const NOTE_LIST_SORT_SPECS: readonly {
	mode: NoteListSort;
	menuIcon: string;
	toolbarIcon?: string;
	titleKey: MessageKey;
}[] = [
		{ mode: 'ctime-desc', menuIcon: 'calendar-arrow-down', titleKey: 'SORT_CTIME_DESC_NEW' },
		{ mode: 'ctime-asc', menuIcon: 'calendar-arrow-up', titleKey: 'SORT_CTIME_ASC_OLD' },
		{ mode: 'mtime-desc', menuIcon: 'clock-arrow-down', titleKey: 'SORT_MTIME_DESC_NEW' },
		{ mode: 'mtime-asc', menuIcon: 'clock-arrow-up', titleKey: 'SORT_MTIME_ASC_OLD' },
		{
			mode: 'basename-asc',
			menuIcon: 'arrow-up-narrow-wide',
			toolbarIcon: 'arrow-up-narrow-wide',
			titleKey: 'SORT_BASENAME_AZ'
		},
		{
			mode: 'basename-desc',
			menuIcon: 'arrow-down-narrow-wide',
			toolbarIcon: 'arrow-down-narrow-wide',
			titleKey: 'SORT_BASENAME_ZA'
		}
	];

/** 工具栏「浮动窗口」筛选：与 `settings.noteListFloatOpenFilter` 一一对应。 */
const NOTE_LIST_FLOAT_OPEN_SPECS: readonly {
	mode: NoteListFloatOpenFilter;
	icon: string;
	titleKey: MessageKey;
}[] = [
		{ mode: 'all', icon: 'layout-grid', titleKey: 'FLOAT_ALL_STICKIES' },
		{ mode: 'open', icon: 'square-pen', titleKey: 'FLOAT_OPEN_ONLY' },
		{ mode: 'closed', icon: 'file', titleKey: 'FLOAT_CLOSED_ONLY' }
	];

/** 工具栏「归档」筛选：与 `settings.noteListArchiveFilter` 一一对应。 */
const NOTE_LIST_ARCHIVE_SPECS: readonly {
	mode: NoteListArchiveFilter;
	icon: string;
	titleKey: MessageKey;
}[] = [
		{ mode: 'all', icon: 'list', titleKey: 'ARCHIVE_FILTER_ALL' },
		{ mode: 'unarchived', icon: 'inbox', titleKey: 'ARCHIVE_FILTER_UNARCHIVED' },
		{ mode: 'archived', icon: 'archive', titleKey: 'ARCHIVE_FILTER_ARCHIVED' }
	];

function buildStickyBgSubmenuTitle(
	colorId: StickyColorId,
	label: string,
	selected: boolean
): DocumentFragment {
	return createFragment(frag => {
		const row = frag.createSpan({ cls: 'csn-list-bg-menu-row' });
		row.dataset.csnBg = colorId;
		row.createSpan({ cls: 'csn-list-bg-menu-label', text: label });
		if (selected) {
			const check = row.createSpan({ cls: 'csn-list-bg-menu-check' });
			setIcon(check, 'check');
		}
	});
}

/** 工作区成员路径与便笺目录 .md 的交集数量（`memberPaths` 为按 id 解析后的当前路径）。 */
function countWorkspaceStickyPathsInFolder(
	memberPaths: ReadonlySet<string>,
	stickyMdPathSet: ReadonlySet<string>
): number {
	let n = 0;
	for (const p of memberPaths) {
		if (stickyMdPathSet.has(p)) n++;
	}
	return n;
}

/** 便笺目录中未加入任何活动/归档工作区的 .md 数量。 */
function countUncategorizedStickyPathsInFolder(
	stickyMdPathSet: ReadonlySet<string>,
	categorizedPaths: ReadonlySet<string>
): number {
	let n = 0;
	for (const p of stickyMdPathSet) {
		if (!categorizedPaths.has(p)) n++;
	}
	return n;
}

/** 便笺目录中属于「未分组」工作区成员的 .md 数量。 */
function countUngroupedStickyPathsInFolder(
	ungroupedMemberPaths: ReadonlySet<string>,
	stickyMdPathSet: ReadonlySet<string>
): number {
	return countWorkspaceStickyPathsInFolder(ungroupedMemberPaths, stickyMdPathSet);
}

/** 便笺目录中无标签的 .md 数量。 */
function countUntaggedStickyPathsInFolder(
	app: import('obsidian').App,
	stickyFiles: readonly TFile[]
): number {
	let n = 0;
	for (const f of stickyFiles) {
		if (getStickyTagsForFile(app, f).length === 0) n++;
	}
	return n;
}

export class StickyNoteListView extends ItemView {
	private listItemsEl: HTMLElement | null = null;
	/** 搜索 + 工具栏外层容器（与卡片区分隔）。 */
	private listToolRegionEl: HTMLElement | null = null;
	private readonly colorFilterBtnById = new Map<StickyColorId, HTMLButtonElement>();
	private floatFilterDropdownBtn: HTMLButtonElement | null = null;
	private workspaceFilterDropdownBtn: HTMLButtonElement | null = null;
	private archiveFilterDropdownBtn: HTMLButtonElement | null = null;
	private sortDropdownBtn: HTMLButtonElement | null = null;
	/** 颜色筛选：调色板按钮 + 右侧展开的色条 */
	private colorFilterWrapEl: HTMLElement | null = null;
	private colorFilterPaletteBtn: HTMLButtonElement | null = null;
	private searchInput: HTMLInputElement | null = null;
	private searchInnerEl: HTMLElement | null = null;
	private searchClearBtn: HTMLButtonElement | null = null;
	private paginationEl: HTMLElement | null = null;
	private paginationRowEl: HTMLElement | null = null;
	private paginationPagesEl: HTMLElement | null = null;
	private paginationPrevBtn: HTMLButtonElement | null = null;
	private paginationNextBtn: HTMLButtonElement | null = null;
	private paginationMetaEl: HTMLElement | null = null;
	/** 每张列表卡片嵌入预览各自一个 Component，便于翻页时按路径卸载/复用。 */
	private readonly listCardMarkdownHosts = new Map<string, Component>();
	private readonly cardTagToolbars = new WeakMap<HTMLElement, StickyTagToolbarHandle>();
	private listItemsDelegatedEvents = false;
	/** 上次渲染的筛选指纹（不含路径集）；与结构 key 配合区分「仅成员变更」与筛选切换。 */
	private lastListFilterKey = '';
	/** 上次渲染的列表结构指纹（排序、筛选、便笺集等）；一致时翻页可走 DOM 增量。 */
	private lastListStructureKey = '';
	private lastRenderedPageIndex: number | null = null;
	private listPageIndex = 0;
	private debouncedListStructureRefresh: Debouncer<[], void> | null = null;
	private debouncedListContentRefresh: Debouncer<[], void> | null = null;
	/** 串行执行列表渲染，避免并发清空/填充 DOM 或误清 `listPrioritizeStickyPath` 导致置顶与预览错乱。 */
	private listRenderChain: Promise<void> = Promise.resolve();
	/** 开启后卡片头部显示归档复选框，便于勾选修改。 */
	private listArchiveCheckboxEditMode = false;
	/** 列表卡片多选：当前选中的便笺路径（normalizePath）。 */
	private readonly selectedListNotePaths = new Set<string>();
	/** Shift 范围选择的锚点（最后一次显式选择）。 */
	private lastSelectedListNotePath: string | null = null;
	private listBulkEditBtn: HTMLButtonElement | null = null;
	/** 卡片正文双击内联编辑；同一视图同时只编辑一张。 */
	private inlineEditor: InlineStickyCardEditor | null = null;
	/** 编辑期间被拦截的重绘（保存/取消后补跑）。 */
	private pendingListRenderWhileInlineEdit = false;
	/** 列表预览区是否在固定高度内裁剪/滚动（与 `settings.noteListCardOverflowHidden` 一致）。 */
	private listCardOverflowClipBtn: HTMLButtonElement | null = null;
	private stickyTagToolbarToggleBtn: HTMLButtonElement | null = null;
	/** 颜色条 `aria-controls` / `id`，避免多开列表视图时 DOM id 冲突 */
	private readonly colorFilterStripDomId = `csn-list-cf-${typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : String(Date.now())}`;
	/** 从拖拽手柄拖拽时，附着在 `document.body` 上的 Canvas 行为说明浮层（拖拽结束或关闭视图时移除）。 */
	private canvasDragCanvasHintEl: HTMLElement | null = null;
	constructor(
		leaf: WorkspaceLeaf,
		private readonly plugin: ColorfulStickyNotesPlugin
	) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_STICKY_NOTE_LIST;
	}

	getDisplayText(): string {
		return t('DISPLAY_STICKY_LIST');
	}

	getIcon(): string {
		return 'layout-list';
	}

	/** 立即整表重绘（不取消已排队的防抖；一般不要用在与 `create` 防抖叠加的场景）。 */
	requestRedraw(): void {
		void this.renderList();
	}

	/**
	 * 取消结构/正文防抖并立即重绘。新建便笺后由插件调用，避免 `vault.create` 已触发的防抖与主动刷新各跑一次 `renderList`。
	 */
	flushListRedraw(): void {
		this.cancelListRefreshDebouncers();
		void this.renderList();
	}

	/** 每页条数等变更时回到第一页并重绘。 */
	resetPageAndRedraw(): void {
		this.listPageIndex = 0;
		void this.renderList();
	}

	private syncPinButton(card: HTMLElement, path: string, pinnedSet: ReadonlySet<string>): void {
		const pinBtn = card.querySelector('.csn-list-card-pin-btn');
		if (!(pinBtn instanceof HTMLButtonElement)) return;
		const on = pinnedSet.has(normalizePath(path));
		pinBtn.toggleClass('is-active', on);
		pinBtn.setAttr('aria-pressed', on ? 'true' : 'false');
		pinBtn.setAttr('aria-label', on ? t('UNPIN_ARIA') : t('PIN_ARIA'));
	}

	/** 根节点类名控制归档复选框是否可见（与「编辑」按钮联动）。 */
	private syncListArchiveCheckboxEditUI(): void {
		this.contentEl.toggleClass('csn-list-view--archive-checkbox-edit', this.listArchiveCheckboxEditMode);
		if (this.listBulkEditBtn) {
			this.listBulkEditBtn.toggleClass('is-active', this.listArchiveCheckboxEditMode);
			this.listBulkEditBtn.setAttr(
				'aria-pressed',
				this.listArchiveCheckboxEditMode ? 'true' : 'false'
			);
		}
	}

	private syncArchiveChromeOnCard(card: HTMLElement, archived: boolean): void {
		card.setAttr('data-csn-archived', archived ? 'true' : 'false');
		const wrap = card.querySelector('.csn-list-card-archive-wrap');
		const input = card.querySelector('.csn-list-card-archive-checkbox');
		if (wrap?.instanceOf(HTMLElement)) wrap.toggleClass('is-archived', archived);
		if (input instanceof HTMLInputElement) {
			input.checked = archived;
			input.setAttr(
				'aria-label',
				archived ? t('LIST_CARD_ARCHIVE_CBOX_ARIA_CHECKED') : t('LIST_CARD_ARCHIVE_CBOX_ARIA_UNCHECKED')
			);
		}
	}

	private listShouldRerenderForArchiveState(archived: boolean): boolean {
		const m = this.plugin.settings.noteListArchiveFilter;
		if (m === 'all') return false;
		if (m === 'unarchived') return archived;
		return !archived;
	}

	private async togglePinForPath(path: string): Promise<void> {
		const p = normalizePath(path);
		const cur = this.plugin.settings.noteListPinnedPaths.map(x => normalizePath(x));
		const i = cur.indexOf(p);
		if (i >= 0) cur.splice(i, 1);
		else cur.unshift(p);
		this.plugin.settings.noteListPinnedPaths = cur;
		await this.plugin.saveSettings();
		this.listPageIndex = 0;
		void this.renderList();
	}

	/** 按设置里的 `noteListViewContentZoom` 更新已渲染卡片上的 CSS 变量，不重渲 Markdown。 */
	syncViewContentZoomFromSettings(): void {
		if (!this.listItemsEl) return;
		const zoom = clampViewContentZoom(this.plugin.settings.noteListViewContentZoom);
		this.listItemsEl.querySelectorAll('.csn-list-card').forEach(card => {
			if (card?.instanceOf(HTMLElement)) {
				card.style.setProperty('--csn-sticky-view-content-zoom', String(zoom));
			}
		});
	}

	/** 同步「列表卡片标签工具栏」开关到当前页卡片。 */
	syncStickyTagToolbarFromSettings(): void {
		this.syncStickyTagToolbarToggleBtn();
		const enabled = this.plugin.settings.noteListStickyTagToolbarEnabled !== false;
		this.listItemsEl?.querySelectorAll('.csn-list-card').forEach(node => {
			if (!node?.instanceOf(HTMLElement)) return;
			if (enabled) {
				if (!this.cardTagToolbars.has(node)) this.attachCardTagToolbar(node);
				else this.cardTagToolbars.get(node)?.setEnabled(true);
			} else {
				this.detachCardTagToolbar(node);
			}
		});
	}

	private syncStickyTagToolbarToggleBtn(): void {
		if (!this.stickyTagToolbarToggleBtn) return;
		const on = this.plugin.settings.noteListStickyTagToolbarEnabled !== false;
		this.stickyTagToolbarToggleBtn.toggleClass('is-active', on);
		this.stickyTagToolbarToggleBtn.setAttr('aria-pressed', on ? 'true' : 'false');
	}

	private attachCardTagToolbar(card: HTMLElement): void {
		this.detachCardTagToolbar(card);
		if (!this.plugin.settings.noteListStickyTagToolbarEnabled) return;
		const handle = mountStickyTagToolbar(card, {
			app: this.app,
			getFile: () => {
				const path = card.dataset.csnNotePath;
				if (!path) return null;
				const abs = this.app.vault.getAbstractFileByPath(normalizePath(path));
				return abs instanceof TFile ? abs : null;
			},
			enabled: true,
			variant: 'card',
			stickyFolder: this.plugin.settings.stickyFolder
		});
		this.cardTagToolbars.set(card, handle);
	}

	private detachCardTagToolbar(card: HTMLElement): void {
		const h = this.cardTagToolbars.get(card);
		if (!h) return;
		h.destroy();
		this.cardTagToolbars.delete(card);
	}

	private ensureCardTagToolbar(card: HTMLElement): void {
		if (!this.plugin.settings.noteListStickyTagToolbarEnabled) {
			this.detachCardTagToolbar(card);
			return;
		}
		if (!this.cardTagToolbars.has(card)) this.attachCardTagToolbar(card);
		else this.cardTagToolbars.get(card)?.refresh();
	}

	/** 从设置写入根节点 CSS 变量（网格列宽、卡片高度）及预览区 overflow（`.csn-list-card-body--rendered`）。 */
	syncListGridMetricsFromSettings(): void {
		if (!this.contentEl.hasClass('csn-list-view')) return;
		const h = this.plugin.settings.noteListCardHeight.trim();
		const w = this.plugin.settings.noteListGridMinWidth.trim();
		this.contentEl.style.setProperty('--csn-list-card-height', h);
		this.contentEl.style.setProperty('--csn-list-grid-min-width', w);
		this.contentEl.toggleClass(
			'csn-list-view--card-overflow-visible',
			!this.plugin.settings.noteListCardOverflowHidden
		);
		this.syncCardOverflowClipToolbarBtn();
	}

	private syncCardOverflowClipToolbarBtn(): void {
		if (!this.listCardOverflowClipBtn) return;
		const clip = this.plugin.settings.noteListCardOverflowHidden;
		this.listCardOverflowClipBtn.toggleClass('is-active', clip);
		this.listCardOverflowClipBtn.setAttr('aria-pressed', clip ? 'true' : 'false');
	}

	private disposeMarkdownHostForPath(path: string): void {
		const c = this.listCardMarkdownHosts.get(path);
		if (c) {
			this.removeChild(c);
			this.listCardMarkdownHosts.delete(path);
		}
	}

	private disposeAllListCardMarkdownHosts(): void {
		for (const p of [...this.listCardMarkdownHosts.keys()]) {
			this.disposeMarkdownHostForPath(p);
		}
	}

	private ensureMarkdownHostForPath(path: string): Component {
		let c = this.listCardMarkdownHosts.get(path);
		if (!c) {
			c = new Component();
			this.listCardMarkdownHosts.set(path, c);
			this.addChild(c);
		}
		return c;
	}

	private hideCanvasDragBehaviorHint(): void {
		this.canvasDragCanvasHintEl?.remove();
		this.canvasDragCanvasHintEl = null;
	}

	private updateCanvasDragBehaviorHintPos(clientX: number, clientY: number): void {
		const el = this.canvasDragCanvasHintEl;
		if (!el) return;
		const m = 16;
		const w = window.innerWidth;
		const h = window.innerHeight;
		const x = Math.min(Math.max(m, clientX + 18), Math.max(m, w - m));
		const y = Math.min(Math.max(m, clientY + 18), Math.max(m, h - m));
		el.style.left = `${x}px`;
		el.style.top = `${y}px`;
	}

	private updateCanvasDragBehaviorHintState(ctrlOrCmd: boolean, shift: boolean): void {
		const wrap = this.canvasDragCanvasHintEl;
		if (!wrap) return;
		const fileRefEl = wrap.querySelector('[data-csn-drag-mode="fileRef"]');
		const embedEl = wrap.querySelector('[data-csn-drag-mode="embed"]');
		const shiftEl = wrap.querySelector('[data-csn-drag-mode="deleteOriginal"]');
		if (!fileRefEl?.instanceOf(HTMLElement)) return;
		if (!embedEl?.instanceOf(HTMLElement)) return;
		if (!shiftEl?.instanceOf(HTMLElement)) return;
		const isDeleteOriginal = shift && !ctrlOrCmd;
		const isEmbed = ctrlOrCmd && !shift;
		const isFileRef = !isDeleteOriginal && !isEmbed;
		fileRefEl.toggleClass('is-active', isFileRef);
		embedEl.toggleClass('is-active', isEmbed);
		shiftEl.toggleClass('is-active', isDeleteOriginal);
	}

	/** 从列表拖向 Canvas（或编辑器）期间的按键说明：固定于视口底部，不拦截指针。 */
	private showCanvasDragBehaviorHint(selectedCount: number, evt?: DragEvent): void {
		this.hideCanvasDragBehaviorHint();
		const wrap = document.body.createDiv({ cls: 'csn-canvas-drag-hint', attr: { 'aria-live': 'polite' } });
		this.canvasDragCanvasHintEl = wrap;
		wrap.createDiv({ cls: 'csn-canvas-drag-hint-title', text: t('LIST_DRAG_CANVAS_HINT_TITLE') });
		if (selectedCount > 1) {
			wrap.createDiv({
				cls: 'csn-canvas-drag-hint-batch',
				text: t('LIST_DRAG_CANVAS_HINT_BATCH', { n: selectedCount })
			});
		}
		const ul = wrap.createEl('ul', { cls: 'csn-canvas-drag-hint-list' });
		ul.createEl('li', {
			text: t('LIST_DRAG_CANVAS_HINT_PLAIN'),
			attr: { 'data-csn-drag-mode': 'fileRef' }
		});
		ul.createEl('li', {
			text: t('LIST_DRAG_CANVAS_HINT_CTRL_OR_CMD'),
			attr: { 'data-csn-drag-mode': 'embed' }
		});
		ul.createEl('li', {
			text: t('LIST_DRAG_CANVAS_HINT_SHIFT'),
			attr: { 'data-csn-drag-mode': 'deleteOriginal' }
		});
		wrap.createDiv({ cls: 'csn-canvas-drag-hint-note', text: t('LIST_DRAG_CANVAS_HINT_NOTE_LINK') });
		if (evt) {
			this.updateCanvasDragBehaviorHintPos(evt.clientX, evt.clientY);
			this.updateCanvasDragBehaviorHintState(evt.ctrlKey || evt.metaKey, evt.shiftKey);
		} else {
			this.updateCanvasDragBehaviorHintState(false, false);
		}
	}

	private buildListFilterKey(
		sortMode: NoteListSort,
		query: string,
		colorFilters: readonly StickyColorId[],
		floatOpen: NoteListFloatOpenFilter,
		archiveFilter: NoteListArchiveFilter,
		workspaceFilterId: string | null,
		activeWorkspaceId: string | null,
		pageSize: number
	): string {
		return JSON.stringify({
			sort: sortMode,
			query,
			colors: [...colorFilters].sort(),
			floatOpen,
			archive: archiveFilter,
			workspaceFilter: workspaceFilterId ?? '',
			activeWorkspace:
				workspaceFilterId === NOTE_LIST_WORKSPACE_FILTER_ACTIVE_ID ? (activeWorkspaceId ?? '') : '',
			pageSize
		});
	}

	private buildListStructureKey(
		sortMode: NoteListSort,
		query: string,
		colorFilters: readonly StickyColorId[],
		floatOpen: NoteListFloatOpenFilter,
		archiveFilter: NoteListArchiveFilter,
		workspaceFilterId: string | null,
		activeWorkspaceId: string | null,
		pageSize: number,
		prioPath: string | null,
		filtered: TFile[],
		pinnedPaths: readonly string[]
	): string {
		return JSON.stringify({
			filter: this.buildListFilterKey(
				sortMode,
				query,
				colorFilters,
				floatOpen,
				archiveFilter,
				workspaceFilterId,
				activeWorkspaceId,
				pageSize
			),
			prio: prioPath ?? '',
			paths: hashPathList(filtered.map(f => f.path)),
			pinned: hashPathList(pinnedPaths)
		});
	}

	private resolveListWorkspaceFilterWorkspace(wsFilterId: string | null): StickyWorkspace | undefined {
		if (!wsFilterId) return undefined;
		if (wsFilterId === NOTE_LIST_WORKSPACE_FILTER_ACTIVE_ID) {
			return this.plugin.stickies.activeWorkspace();
		}
		return this.plugin.stickies.workspaces.workspaces.find(w => w.id === wsFilterId);
	}

	/**
	 * 列表新建归属：按当前工作区筛选加入；「全部 / 未分类 / 未标签」保持未分类。
	 * 「未分组」加入所有未分组工作区；「活动工作区」加入当前活动区。
	 */
	private resolveCreateTargetWorkspaceIds(): string[] {
		const wfId = this.plugin.settings.noteListWorkspaceFilterId;
		if (
			!wfId ||
			wfId === NOTE_LIST_WORKSPACE_FILTER_UNCATEGORIZED_ID ||
			wfId === NOTE_LIST_WORKSPACE_FILTER_UNTAGGED_ID
		) {
			return [];
		}
		const file = this.plugin.stickies.workspaces;
		if (wfId === NOTE_LIST_WORKSPACE_FILTER_UNGROUPED_ID) {
			return file.workspaces
				.filter(w => resolveWorkspaceTabGroupId(w, file.tabGroups) === WS_TAB_GROUP_UNGROUPED_ID)
				.map(w => w.id);
		}
		if (wfId === NOTE_LIST_WORKSPACE_FILTER_ACTIVE_ID) {
			const active = this.plugin.stickies.activeWorkspace();
			return active ? [active.id] : [];
		}
		return file.workspaces.some(w => w.id === wfId) ? [wfId] : [];
	}

	private async assignCreatedStickyToFilterWorkspaces(file: TFile): Promise<void> {
		const wsIds = this.resolveCreateTargetWorkspaceIds();
		for (const wsId of wsIds) {
			await this.plugin.stickies.addFilesToWorkspace(wsId, [file], { skipListRefresh: true });
		}
	}

	private async createStickyFromToolbar(): Promise<void> {
		const created = await this.plugin.stickies.addStickyWindow(undefined, undefined, {
			deferListRefresh: true,
			skipActiveWorkspace: true
		});
		if (!created) return;
		try {
			await this.assignCreatedStickyToFilterWorkspaces(created);
			this.listPageIndex = 0;
			this.plugin.refreshStickyListIfOpen({ tree: 'counts' });
		} finally {
			window.setTimeout(() => this.plugin.muteStickyListModifyPaths.delete(created.path), 400);
		}
	}

	private registerListItemsDelegatedEvents(): void {
		if (this.listItemsDelegatedEvents || !this.listItemsEl) return;
		this.listItemsDelegatedEvents = true;

		this.registerDomEvent(this.listItemsEl, 'dragstart', (evt: DragEvent) => {
			const hit = evt.target;
			if (!(hit instanceof Element)) return;
			const dragHandleEl = hit.closest('.csn-list-card-drag-handle');
			if (!dragHandleEl || !this.listItemsEl?.contains(dragHandleEl)) return;
			const card = dragHandleEl.closest('.csn-list-card');
			if (!card) return;
			const path = (card as HTMLElement).dataset.csnNotePath;
			if (!path) return;
			const normPath = normalizePath(path);
			const selected =
				this.selectedListNotePaths.size > 0 && this.selectedListNotePaths.has(normPath)
					? [...this.selectedListNotePaths]
					: [normPath];

			const items: Array<{ file: TFile; color: StickyColorId }> = [];
			for (const p of selected) {
				const abs = this.app.vault.getAbstractFileByPath(p);
				if (!(abs instanceof TFile)) continue;
				const el = this.listItemsEl?.querySelector(`.csn-list-card[data-csn-note-path="${CSS.escape(p)}"]`);
				const rawColor =
					el?.instanceOf(HTMLElement) ? (el.dataset.csnListColor as StickyColorId | undefined) : undefined;
				items.push({ file: abs, color: rawColor ?? 'default' });
			}
			if (items.length === 0) return;
			const sourcePath = this.app.workspace.getActiveFile()?.path ?? '';
			const md = this.app.fileManager.generateMarkdownLink(items[0]!.file, sourcePath);
			const dt = evt.dataTransfer;
			if (!dt) return;
			dt.setData('text/plain', md);
			dt.effectAllowed = 'copy';
			if (this.plugin.settings.canvasLinkShowDragHint) {
				this.showCanvasDragBehaviorHint(items.length, evt);
			}
			this.beginCanvasDropSessionForFiles(items);
		});

		this.registerDomEvent(this.listItemsEl, 'dragend', () => {
			this.hideCanvasDragBehaviorHint();
		});

		this.registerDomEvent(this.listItemsEl, 'click', (evt: MouseEvent) => {
			const hit = evt.target;
			if (!(hit instanceof Element)) return;
			const pinBtn = hit.closest('.csn-list-card-pin-btn');
			if (pinBtn && this.listItemsEl?.contains(pinBtn)) {
				const card = pinBtn.closest('.csn-list-card');
				if (!card) return;
				const path = (card as HTMLElement).dataset.csnNotePath;
				if (!path) return;
				evt.preventDefault();
				evt.stopPropagation();
				void this.togglePinForPath(path);
				return;
			}
			const btn = hit.closest('.csn-list-card-menu-btn');
			if (!btn || !this.listItemsEl?.contains(btn)) return;
			const card = btn.closest('.csn-list-card');
			if (!card) return;
			const path = (card as HTMLElement).dataset.csnNotePath;
			if (!path) return;
			const f = this.app.vault.getAbstractFileByPath(path);
			if (!(f instanceof TFile)) return;
			evt.preventDefault();
			evt.stopPropagation();
			void this.showListCardMoreMenu(evt, path, card as HTMLElement);
		});

		this.registerDomEvent(this.listItemsEl, 'contextmenu', (evt: MouseEvent) => {
			const hit = evt.target;
			if (!(hit instanceof Element)) return;
			if (this.isListCardHeadMenuHitExcluded(hit)) return;
			const head = hit.closest('.csn-list-card-head');
			if (!head || !this.listItemsEl?.contains(head)) return;
			const card = head.closest('.csn-list-card');
			if (!card) return;
			const path = (card as HTMLElement).dataset.csnNotePath;
			if (!path) return;
			const f = this.app.vault.getAbstractFileByPath(path);
			if (!(f instanceof TFile)) return;
			evt.preventDefault();
			evt.stopPropagation();
			this.ensureListSelectionForContextMenu(path);
			void this.showListCardMoreMenu(evt, path, card as HTMLElement);
		});

		this.registerDomEvent(this.listItemsEl, 'mousedown', (evt: MouseEvent) => {
			if (evt.button !== 0) return;
			const hit = evt.target;
			if (!(hit instanceof Element)) return;
			// 这些交互不参与多选（避免影响 pin/menu/归档复选框/拖拽手柄）
			if (
				hit.closest('.csn-list-card-pin-btn') ||
				hit.closest('.csn-list-card-menu-btn') ||
				hit.closest('.csn-list-card-archive-wrap') ||
				hit.closest('.csn-list-card-drag-handle') ||
				hit.closest('.csn-list-card-body--inline-editor')
			) {
				return;
			}
			const card = hit.closest('.csn-list-card');
			if (!card || !this.listItemsEl?.contains(card)) {
				// 点击空白处清空选择
				if (this.selectedListNotePaths.size > 0) {
					this.selectedListNotePaths.clear();
					this.lastSelectedListNotePath = null;
					this.syncListCardSelectionChrome();
				}
				return;
			}
			const rawPath = (card as HTMLElement).dataset.csnNotePath;
			if (!rawPath) return;
			const path = normalizePath(rawPath);

			const ctrl = evt.ctrlKey || evt.metaKey;
			const shift = evt.shiftKey;
			const order = this.getRenderedListCardPathsInOrder();

			if (shift && this.lastSelectedListNotePath) {
				const a = order.indexOf(this.lastSelectedListNotePath);
				const b = order.indexOf(path);
				if (a !== -1 && b !== -1) {
					const [s, e] = a <= b ? [a, b] : [b, a];
					this.selectedListNotePaths.clear();
					for (let i = s; i <= e; i++) this.selectedListNotePaths.add(order[i]!);
				} else {
					this.selectedListNotePaths.clear();
					this.selectedListNotePaths.add(path);
				}
			} else if (ctrl) {
				if (this.selectedListNotePaths.has(path)) this.selectedListNotePaths.delete(path);
				else this.selectedListNotePaths.add(path);
				this.lastSelectedListNotePath = path;
			} else {
				this.selectedListNotePaths.clear();
				this.selectedListNotePaths.add(path);
				this.lastSelectedListNotePath = path;
			}
			this.syncListCardSelectionChrome();
		});

		this.registerDomEvent(this.listItemsEl, 'change', (evt: Event) => {
			const t = evt.target;
			if (!(t instanceof HTMLInputElement) || !t.classList.contains('csn-list-card-archive-checkbox')) return;
			const card = t.closest('.csn-list-card');
			if (!card || !this.listItemsEl?.contains(card)) return;
			const path = (card as HTMLElement).dataset.csnNotePath;
			if (!path) return;
			const f = this.app.vault.getAbstractFileByPath(path);
			if (!(f instanceof TFile)) return;
			const wantArchived = t.checked;
			void this.plugin.stickies.setStickyArchivedForFile(f, wantArchived).then(() => {
				if (this.listShouldRerenderForArchiveState(wantArchived)) {
					void this.renderList();
				} else {
					this.syncArchiveChromeOnCard(card as HTMLElement, wantArchived);
				}
			});
		});

		this.registerDomEvent(this.listItemsEl, 'dblclick', (evt: MouseEvent) => {
			const hit = evt.target;
			if (!(hit instanceof Element)) return;
			if (
				hit.closest('.csn-list-card-pin-btn') ||
				hit.closest('.csn-list-card-menu-btn') ||
				hit.closest('.csn-list-card-archive-wrap') ||
				hit.closest('.csn-list-card-body--inline-editor') ||
				hit.closest('.csn-sticky-tag-toolbar')
			) {
				return;
			}
			const card = hit.closest('.csn-list-card');
			if (!card || !this.listItemsEl?.contains(card)) return;
			const path = (card as HTMLElement).dataset.csnNotePath;
			if (!path) return;
			const f = this.app.vault.getAbstractFileByPath(path);
			if (!(f instanceof TFile)) return;
			const body = hit.closest('.csn-list-card-body--rendered');
			if (body && this.listItemsEl?.contains(body)) {
				if (!isStickyCardInlineEditTarget(hit, this.listItemsEl)) {
					/* 正文里的链接/表单控件：保留原生交互，不触发浮动便笺 */
					return;
				}
				evt.preventDefault();
				evt.stopPropagation();
				void this.inlineEditor?.begin(card as HTMLElement, f, result => {
					this.handleInlineEditExit(card as HTMLElement, f, result);
				});
				return;
			}
			/* 非正文区（标题等）保留原行为：打开浮动便笺 */
			evt.preventDefault();
			evt.stopPropagation();
			void this.plugin.openStickyForFile(f);
		});
	}

	private handleInlineEditExit(
		card: HTMLElement,
		file: TFile,
		result: 'saved' | 'canceled'
	): void {
		if (!this.listItemsEl) return;
		if (this.pendingListRenderWhileInlineEdit) {
			this.pendingListRenderWhileInlineEdit = false;
			void this.renderList();
			return;
		}
		if (result !== 'saved' || !card.isConnected) return;
		const previewEl = card.querySelector<HTMLElement>('.csn-list-card-body--rendered');
		if (!previewEl) return;
		this.ensureCardTagToolbar(card);
		void this.renderCardPreview(previewEl, file)
			.then(() => {
				if (card.isConnected) card.dataset.csnEmbedMtime = String(file.stat.mtime);
			})
			.catch(err => {
				console.error('[colorful-sticky-notes] refresh card preview after inline edit failed', err);
			});
	}

	private beginCanvasDropSessionForFiles(items: Array<{ file: TFile; color: StickyColorId }>): void {
		const CANVAS_COLOR_BY_STICKY: Record<StickyColorId, string | null> = {
			default: null,
			yellow: '#f5e6a3',
			pink: '#f5c2d6',
			mint: '#a8e6cf',
			blue: '#a8d4f0',
			lavender: '#d4c4f5',
			gray: '#d8d8d8'
		};
		type CanvasNodeLike = {
			color?: string;
			onResizeDblclick?: (event: MouseEvent, position: 'top' | 'bottom' | 'left' | 'right') => void;
		};
		type CanvasSelectionLike = {
			clear: () => void;
			add: (node: CanvasNodeLike) => void;
		};
		type CanvasViewLike = {
			containerEl?: HTMLElement;
			file?: TFile;
			canvas?: {
				posFromEvt: (evt: DragEvent) => unknown;
				createTextNode?: (arg: {
					text: string;
					pos: unknown;
					save: boolean;
					size?: { width: number; height: number };
					focus?: boolean;
				}) => CanvasNodeLike;
				createFileNode: (arg: {
					file: TFile;
					pos: unknown;
					save: boolean;
					size?: { width: number; height: number };
					focus?: boolean;
				}) => CanvasNodeLike;
				requestSave?: () => Promise<void>;
				requestFrame?: () => Promise<void>;
				selection?: CanvasSelectionLike;
				zoomToSelection?: () => void;
			};
		};
		const maybeApplyCanvasNodeColor = (node: { color?: string } | null | undefined, stickyColor: StickyColorId): void => {
			const canvasColor = this.plugin.settings.canvasLinkMatchColor ? CANVAS_COLOR_BY_STICKY[stickyColor] : null;
			if (!node || !canvasColor) return;
			node.color = canvasColor;
		};
		const autoFitHeightForNodes = async (
			v: CanvasViewLike,
			nodes: Array<{ onResizeDblclick?: (e: MouseEvent, pos: 'top' | 'bottom' | 'left' | 'right') => void }>
		): Promise<void> => {
			if (!this.plugin.settings.canvasLinkAutoFitHeight) return;
			if (nodes.length > 1) return;
			const fitTargets = nodes.filter(n => typeof n.onResizeDblclick === 'function');
			if (fitTargets.length === 0) return;
			// 批量导入时避免并发触发双击自适应：先等待画布稳定，再逐个触发并打帧。
			for (let fr = 0; fr < 2; fr++) {
				await new Promise<void>(r => window.requestAnimationFrame(() => r()));
			}
			for (const n of fitTargets) {
				n.onResizeDblclick?.(new MouseEvent('dblclick'), 'bottom');
				await v.canvas?.requestFrame?.();
			}
			await v.canvas?.requestSave?.();
		};
		const offsetPos = (pos: unknown, dx: number, dy: number): unknown => {
			if (!pos || typeof pos !== 'object') return pos;
			const anyPos = pos as { x?: unknown; y?: unknown };
			if (typeof anyPos.x === 'number' && typeof anyPos.y === 'number') {
				return { x: anyPos.x + dx, y: anyPos.y + dy };
			}
			return pos;
		};
		const getCanvasViewFromDropEvent = (evt: DragEvent): CanvasViewLike | null => {
			const target = evt.target;
			if (!(target instanceof Node)) return null;
			for (const leaf of this.app.workspace.getLeavesOfType('canvas')) {
				const v = leaf.view as CanvasViewLike;
				if (v.containerEl?.instanceOf(HTMLElement) && v.containerEl.contains(target)) return v;
			}
			return null;
		};
		const cleanup = (): void => {
			window.removeEventListener('drop', onDropCapture, true);
			window.removeEventListener('dragend', onDragEndCapture, true);
			window.removeEventListener('dragover', onDragOverCapture, true);
		};
		const onDragOverCapture = (evt: DragEvent): void => {
			if (!this.plugin.settings.canvasLinkShowDragHint) return;
			this.updateCanvasDragBehaviorHintPos(evt.clientX, evt.clientY);
			this.updateCanvasDragBehaviorHintState(evt.ctrlKey || evt.metaKey, evt.shiftKey);
		};
		const onDropCapture = (evt: DragEvent): void => {
			const v = getCanvasViewFromDropEvent(evt);
			if (!v?.canvas) return;
			evt.preventDefault();
			evt.stopPropagation();
			const pos = v.canvas.posFromEvt(evt);
			const size = {
				width: this.plugin.settings.canvasLinkNodeWidth,
				height: this.plugin.settings.canvasLinkNodeHeight
			};

			// 默认：文件引用（Canvas file 节点）
			// Ctrl / Cmd（macOS ⌘）：内容嵌入（Canvas text 节点）
			// Shift（且未按 Ctrl/Cmd）：内容嵌入并删除原文件（移入回收站）
			void (async () => {
				const ctrlOrCmd = evt.ctrlKey || evt.metaKey;
				const isDeleteOriginal = evt.shiftKey && !ctrlOrCmd;
				const isEmbed = ctrlOrCmd && !evt.shiftKey;
				const isFileRef = !isDeleteOriginal && !isEmbed;

				const createdNodes: Array<{ onResizeDblclick?: (e: MouseEvent, p: 'top' | 'bottom' | 'left' | 'right') => void }> = [];
				const gap = Math.max(0, Math.min(500, Math.round(this.plugin.settings.canvasLinkBatchGridGap)));
				const maxPerRow = Math.max(1, Math.min(50, Math.round(this.plugin.settings.canvasLinkBatchMaxPerRow)));
				const cellW = Math.max(1, Math.round(size.width)) + gap;
				const cellH = Math.max(1, Math.round(size.height)) + gap;
				for (let i = 0; i < items.length; i++) {
					const it = items[i]!;
					const col = i % maxPerRow;
					const row = Math.floor(i / maxPerRow);
					const p2 = offsetPos(pos, col * cellW, row * cellH);
					let node:
						| { color?: string; onResizeDblclick?: (e: MouseEvent, p: 'top' | 'bottom' | 'left' | 'right') => void }
						| undefined;

					if (isFileRef) {
						node = v.canvas?.createFileNode({
							file: it.file,
							pos: p2,
							size,
							focus: false,
							save: true
						});
					} else {
						const text = await this.app.vault.cachedRead(it.file);
						node = v.canvas?.createTextNode?.({
							text,
							pos: p2,
							size,
							focus: false,
							save: true
						});
					}

					maybeApplyCanvasNodeColor(node, it.color);
					if (node) createdNodes.push(node);
				}

				// 导入后将本次新建节点设为选中状态（Canvas 会高亮 selection）
				try {
					v.canvas?.selection?.clear();
					for (const n of createdNodes) {
						v.canvas?.selection?.add(n);
					}
					await v.canvas?.requestFrame?.();
				} catch {
					// ignore
				}

				void v.canvas?.requestSave?.();
				await autoFitHeightForNodes(v, createdNodes);

				if (
					this.plugin.settings.canvasLinkZoomToSelection &&
					createdNodes.length > 0 &&
					v.canvas?.zoomToSelection
				) {
					/* 等待布局与 autofit（双帧）后再 zoom，避免取景框先于节点尺寸更新 */
					for (let fr = 0; fr < 3; fr++) {
						await new Promise<void>(r => window.requestAnimationFrame(() => r()));
					}
					try {
						await v.canvas.requestFrame?.();
						v.canvas.zoomToSelection();
						await v.canvas.requestFrame?.();
					} catch {
						// ignore
					}
				}

				if (isDeleteOriginal) {
					for (const it of items) {
						await this.app.fileManager.trashFile(it.file);
					}
				}
			})().catch(() => undefined).finally(() => {
				cleanup();
			});
			return;
			cleanup();
		};
		const onDragEndCapture = (): void => {
			cleanup();
		};
		window.addEventListener('dragover', onDragOverCapture, true);
		window.addEventListener('drop', onDropCapture, true);
		window.addEventListener('dragend', onDragEndCapture, true);
	}

	private getRenderedListCardPathsInOrder(): string[] {
		const container = this.listItemsEl;
		if (!container) return [];
		const out: string[] = [];
		for (const el of Array.from(container.children)) {
			if (!el?.instanceOf(HTMLElement) || !el.hasClass('csn-list-card')) continue;
			const p = el.dataset.csnNotePath;
			if (p) out.push(normalizePath(p));
		}
		return out;
	}

	private syncListCardSelectionChrome(): void {
		const container = this.listItemsEl;
		if (!container) return;
		for (const el of Array.from(container.children)) {
			if (!el?.instanceOf(HTMLElement) || !el.hasClass('csn-list-card')) continue;
			const p = el.dataset.csnNotePath;
			if (!p) continue;
			el.toggleClass('is-selected', this.selectedListNotePaths.has(normalizePath(p)));
		}
	}

	private isListCardHeadMenuHitExcluded(hit: Element): boolean {
		return !!(
			hit.closest('.csn-list-card-pin-btn') ||
			hit.closest('.csn-list-card-menu-btn') ||
			hit.closest('.csn-list-card-archive-wrap') ||
			hit.closest('.csn-list-card-drag-handle')
		);
	}

	private getListCardElForPath(path: string): HTMLElement | null {
		const norm = normalizePath(path);
		const el = this.listItemsEl?.querySelector(
			`.csn-list-card[data-csn-note-path="${CSS.escape(norm)}"]`
		);
		return el?.instanceOf(HTMLElement) ? el : null;
	}

	private titleWithBatchCount(base: string, n: number): string {
		return n > 1 ? `${base} (${n})` : base;
	}

	private resolveListMenuTargetFiles(anchorPath: string): TFile[] {
		const norm = normalizePath(anchorPath);
		const paths =
			this.selectedListNotePaths.size > 0 && this.selectedListNotePaths.has(norm)
				? [...this.selectedListNotePaths]
				: [norm];
		const files: TFile[] = [];
		for (const p of paths) {
			const abs = this.app.vault.getAbstractFileByPath(p);
			if (abs instanceof TFile) files.push(abs);
		}
		return files;
	}

	private getListCardColorFromDom(file: TFile): StickyColorId | null {
		const card = this.getListCardElForPath(file.path);
		if (!card) return null;
		const raw = card.dataset.csnListColor;
		return raw && raw.length > 0 ? (raw as StickyColorId) : null;
	}

	private getListCardArchivedFromDom(file: TFile): boolean | null {
		const card = this.getListCardElForPath(file.path);
		if (!card) return null;
		return card.dataset.csnArchived === 'true';
	}

	private ensureListSelectionForContextMenu(anchorPath: string): void {
		const norm = normalizePath(anchorPath);
		if (!this.selectedListNotePaths.has(norm)) {
			this.selectedListNotePaths.clear();
			this.selectedListNotePaths.add(norm);
			this.lastSelectedListNotePath = norm;
			this.syncListCardSelectionChrome();
		}
	}

	private async trashListMenuTargetFiles(files: TFile[]): Promise<void> {
		for (const f of files) {
			this.selectedListNotePaths.delete(normalizePath(f.path));
			await this.plugin.stickies.trashStickyNoteFile(f);
		}
	}

	private async showListCardMoreMenu(
		evt: MouseEvent,
		anchorPath: string,
		anchorCard: HTMLElement
	): Promise<void> {
		const files = this.resolveListMenuTargetFiles(anchorPath);
		if (files.length === 0) return;
		const n = files.length;
		const isBatch = n > 1;
		const openPaths = this.plugin.stickies.getOpenStickyNotePaths();

		const colors = files.map(f => this.getListCardColorFromDom(f));
		const allSameColor = colors.length > 0 && colors.every(c => c === colors[0]) && colors[0] !== null;
		const sharedColor = allSameColor ? colors[0]! : null;

		const archiveStates: boolean[] = [];
		for (const f of files) {
			if (files.length === 1) {
				archiveStates.push(anchorCard.dataset.csnArchived === 'true');
			} else {
				const fromDom = this.getListCardArchivedFromDom(f);
				archiveStates.push(
					fromDom !== null ? fromDom : await resolveStickyArchivedForFile(this.app, f)
				);
			}
		}
		const archivedCount = archiveStates.filter(Boolean).length;
		const allArchived = archivedCount === n;
		const allUnarchived = archivedCount === 0;
		const anyFloatOpen = files.some(f => openPaths.has(f.path));

		const menu = new Menu();
		menu.addItem(item => {
			item.setTitle(this.titleWithBatchCount(t('CHANGE_BG'), n)).setIcon('palette');
			const sub = item.setSubmenu();
			for (const c of SHEET_COLOR_ORDER) {
				const selected = sharedColor !== null && c.id === sharedColor;
				sub.addItem(si => {
					si.setTitle(buildStickyBgSubmenuTitle(c.id, t(c.labelKey), selected));
					si.setIcon(null);
					queueMicrotask(() => {
						si.dom?.classList.add('csn-list-bg-menu-item', `csn-list-bg-menu-item--${c.id}`);
						if (selected) si.dom?.classList.add('csn-list-bg-menu-item--selected');
					});
					si.onClick(() => {
						void (async () => {
							for (const f of files) {
								await this.plugin.stickies.setStickyBackgroundColorForFile(f, c.id);
								this.getListCardElForPath(f.path)?.setAttr('data-csn-list-color', c.id);
							}
						})();
					});
				});
			}
		});
		menu.addItem(item => {
			item
				.setTitle(this.titleWithBatchCount(t('OPEN_STICKY_FLOAT'), n))
				.setIcon('square-pen')
				.onClick(() => {
					void (async () => {
						for (const f of files) await this.plugin.stickies.openStickyForFile(f);
					})();
				});
		});
		if (!isBatch) {
			menu.addItem(item => {
				item
					.setTitle(t('OPEN_NOTE'))
					.setIcon('file-text')
					.onClick(() => {
						void this.app.workspace.getLeaf('tab').openFile(files[0]!);
					});
			});
		}
		menu.addItem(item => {
			item
				.setTitle(this.titleWithBatchCount(t('CLOSE_STICKY_FLOAT'), n))
				.setIcon('x')
				.setDisabled(!anyFloatOpen)
				.onClick(() => {
					if (!anyFloatOpen) return;
					void (async () => {
						for (const f of files) {
							if (this.plugin.stickies.getOpenStickyNotePaths().has(f.path)) {
								await this.plugin.stickies.closeStickyWindowForFile(f);
							}
						}
					})();
				});
		});
		const activeWs = this.plugin.stickies.activeWorkspace();
		this.appendListCardWorkspaceTransferMenus(menu, files, activeWs ?? null, n);
		menu.addSeparator();

		const applyArchive = (targets: TFile[], next: boolean) => {
			void (async () => {
				let needRerender = false;
				for (const f of targets) {
					await this.plugin.stickies.setStickyArchivedForFile(f, next);
					if (this.listShouldRerenderForArchiveState(next)) needRerender = true;
				}
				if (needRerender) {
					void this.renderList();
				} else {
					for (const f of targets) {
						const cardEl = this.getListCardElForPath(f.path);
						if (cardEl) this.syncArchiveChromeOnCard(cardEl, next);
					}
				}
			})();
		};

		if (allArchived) {
			menu.addItem(item => {
				item
					.setTitle(this.titleWithBatchCount(t('LIST_UNARCHIVE_CARD'), n))
					.setIcon('archive-restore')
					.onClick(() => applyArchive(files, false));
			});
		} else if (allUnarchived) {
			menu.addItem(item => {
				item
					.setTitle(this.titleWithBatchCount(t('LIST_ARCHIVE_CARD'), n))
					.setIcon('archive')
					.onClick(() => applyArchive(files, true));
			});
		} else {
			const unarchivedFiles = files.filter((_, i) => !archiveStates[i]);
			const archivedFiles = files.filter((_, i) => archiveStates[i]);
			menu.addItem(item => {
				item
					.setTitle(
						this.titleWithBatchCount(
							t('LIST_BATCH_ARCHIVE_UNARCHIVED'),
							unarchivedFiles.length
						)
					)
					.setIcon('archive')
					.onClick(() => applyArchive(unarchivedFiles, true));
			});
			menu.addItem(item => {
				item
					.setTitle(
						this.titleWithBatchCount(
							t('LIST_BATCH_UNARCHIVE_ARCHIVED'),
							archivedFiles.length
						)
					)
					.setIcon('archive-restore')
					.onClick(() => applyArchive(archivedFiles, false));
			});
		}

		menu.addSeparator();
		menu.addItem(item => {
			item
				.setTitle(this.titleWithBatchCount(t('DELETE_NOTE'), n))
				.setIcon('trash-2')
				.onClick(() => {
					if (isBatch) {
						new ListBatchDeleteConfirmModal(this.app, {
							count: n,
							onConfirm: () => {
								void this.trashListMenuTargetFiles(files);
							}
						}).open();
					} else {
						void this.plugin.stickies.trashStickyNoteFile(files[0]!);
					}
				});
		});
		menu.showAtMouseEvent(evt);
	}

	private appendListCardWorkspaceTransferMenus(
		menu: Menu,
		files: TFile[],
		_activeWs: { id: string; name: string } | null,
		batchCount: number
	): void {
		const file = this.plugin.stickies.workspaces;
		if (file.workspaces.length === 0) return;

		const addGroups = buildWorkspaceMenuGroups(
			file,
			() => true,
			ws => ({
				id: ws.id,
				name: ws.name,
				alreadyIn: files.every(f => this.plugin.stickies.isStickyInWorkspace(f, ws.id))
			})
		);
		if (addGroups.some(g => g.workspaces.length > 0)) {
			menu.addItem(item => {
				item
					.setTitle(this.titleWithBatchCount(t('LIST_ADD_TO_WORKSPACE'), batchCount))
					.setIcon('folder-plus');
				appendGroupedWorkspacePicker(item.setSubmenu(), addGroups, wsId => {
					void this.plugin.stickies.addFilesToWorkspace(wsId, files);
				});
			});
		}

		const removeGroups = buildWorkspaceMenuGroups(
			file,
			ws => files.some(f => this.plugin.stickies.isStickyInWorkspace(f, ws.id)),
			ws => ({ id: ws.id, name: ws.name })
		);
		if (removeGroups.some(g => g.workspaces.length > 0)) {
			menu.addItem(item => {
				item
					.setTitle(this.titleWithBatchCount(t('REMOVE_FROM_WORKSPACE'), batchCount))
					.setIcon('folder-minus');
				appendGroupedWorkspacePicker(item.setSubmenu(), removeGroups, wsId => {
					const targets = files.filter(f => this.plugin.stickies.isStickyInWorkspace(f, wsId));
					void this.plugin.stickies.removeFilesFromWorkspace(wsId, targets);
				});
			});
		}

		const moveGroups = buildWorkspaceMenuGroups(
			file,
			ws => files.some(f => !this.plugin.stickies.isStickyInWorkspace(f, ws.id)),
			ws => ({ id: ws.id, name: ws.name })
		);
		if (moveGroups.some(g => g.workspaces.length > 0)) {
			menu.addItem(item => {
				item
					.setTitle(this.titleWithBatchCount(t('LIST_MOVE_TO_WORKSPACE'), batchCount))
					.setIcon('folder-input');
				appendGroupedWorkspacePicker(item.setSubmenu(), moveGroups, wsId => {
					void this.plugin.stickies.moveFilesToWorkspace(wsId, files);
				});
			});
		}
	}

	private stickyFolderRoot(): string {
		return normalizePath(this.plugin.settings.stickyFolder || 'StickyNotes');
	}

	private pathUnderStickyFolder(path: string): boolean {
		const root = this.stickyFolderRoot();
		const p = normalizePath(path);
		return p === root || p.startsWith(`${root}/`);
	}

	private cancelListRefreshDebouncers(): void {
		this.debouncedListStructureRefresh?.cancel();
		this.debouncedListContentRefresh?.cancel();
	}

	/** 取消防抖中的列表刷新（不重绘）。新建便笺时先调用，再延迟 `flushListRedraw`，避免与 `vault.create` 触发的结构防抖叠在 `openFile` 同一时段执行。 */
	cancelPendingListRefresh(): void {
		this.cancelListRefreshDebouncers();
	}

	private registerVaultListRefresh(): void {
		this.debouncedListStructureRefresh = debounce(() => {
			this.listPageIndex = 0;
			void this.renderList();
		}, 80, false);

		this.debouncedListContentRefresh = debounce(() => {
			void this.renderList();
		}, 280, false);

		this.register(() => {
			this.cancelListRefreshDebouncers();
		});

		this.registerEvent(
			this.app.vault.on('create', (f: TAbstractFile) => {
				if (this.plugin.muteStickyListModifyPaths.has(f.path)) return;
				if (!this.pathUnderStickyFolder(f.path)) return;
				/* 与 delete/rename 一致走结构防抖；插件新建末尾会 `flushListRedraw` 取消防抖并立刻重绘，避免双次整表渲染 */
				this.debouncedListStructureRefresh?.();
			})
		);
		this.registerEvent(
			this.app.vault.on('delete', (f: TAbstractFile) => {
				if (this.plugin.muteStickyListModifyPaths.has(f.path)) return;
				if (this.pathUnderStickyFolder(f.path)) this.debouncedListStructureRefresh?.();
			})
		);
		this.registerEvent(
			this.app.vault.on('rename', (f: TAbstractFile, oldPath: string) => {
				if (
					this.plugin.muteStickyListModifyPaths.has(f.path) ||
					this.plugin.muteStickyListModifyPaths.has(oldPath)
				) {
					return;
				}
				if (this.pathUnderStickyFolder(f.path) || this.pathUnderStickyFolder(oldPath)) {
					this.debouncedListStructureRefresh?.();
				}
			})
		);
		this.registerEvent(
			this.app.vault.on('modify', (f: TAbstractFile) => {
				if (f instanceof TFile && f.extension === 'md' && this.pathUnderStickyFolder(f.path)) {
					if (this.plugin.muteStickyListModifyPaths.has(f.path)) return;
					this.debouncedListContentRefresh?.();
				}
			})
		);
		this.registerEvent(
			this.app.metadataCache.on('changed', file => {
				if (!(file instanceof TFile) || file.extension !== 'md') return;
				if (!this.pathUnderStickyFolder(file.path)) return;
				if (this.plugin.muteStickyListModifyPaths.has(file.path)) return;
				this.debouncedListContentRefresh?.();
			})
		);
	}

	async onOpen(): Promise<void> {
		this.inlineEditor?.destroy();
		this.inlineEditor = new InlineStickyCardEditor({
			app: this.app,
			plugin: this.plugin,
			getMarkdownEditorClass: () => this.plugin.markdownEditorClass
		});
		this.pendingListRenderWhileInlineEdit = false;
		const root = this.contentEl;
		root.empty();
		root.addClass('csn-list-view');

		const toolRegion = root.createDiv({ cls: 'csn-list-tool-region' });
		this.listToolRegionEl = toolRegion;

		const searchWrap = toolRegion.createDiv({ cls: 'csn-list-search' });
		const searchInner = searchWrap.createDiv({ cls: 'csn-list-search-inner' });
		this.searchInnerEl = searchInner;
		this.searchInput = searchInner.createEl('input', {
			type: 'text',
			cls: 'csn-list-search-input',
			attr: {
				placeholder: t('SEARCH_PLACEHOLDER'),
				spellcheck: 'false',
				'aria-label': t('SEARCH_ARIA'),
				role: 'searchbox',
				autocomplete: 'off'
			}
		});
		this.searchClearBtn = searchInner.createEl('button', {
			type: 'button',
			cls: 'csn-list-search-clear csn-list-search-clear--hidden',
			attr: { 'aria-label': t('CLEAR_SEARCH_ARIA') }
		});
		setIcon(this.searchClearBtn, 'x');
		this.registerDomEvent(this.searchClearBtn, 'click', (e: MouseEvent) => {
			e.preventDefault();
			e.stopPropagation();
			if (this.searchInput) {
				this.searchInput.value = '';
				this.searchInput.focus();
			}
			this.syncSearchClearVisibility();
			this.listPageIndex = 0;
			void this.renderList();
		});

		const toolbar = toolRegion.createDiv({ cls: 'csn-list-toolbar' });

		const toolbarLeft = toolbar.createDiv({ cls: 'csn-list-toolbar-left' });

		const workspaceGroup = toolbarLeft.createDiv({ cls: 'csn-list-toolbar-dropdown-group' });
		this.workspaceFilterDropdownBtn = workspaceGroup.createEl('button', {
			type: 'button',
			cls: 'clickable-icon csn-list-toolbar-icon-btn',
			attr: { 'aria-haspopup': 'menu' }
		});
		this.registerDomEvent(this.workspaceFilterDropdownBtn, 'click', (evt: MouseEvent) => {
			evt.preventDefault();
			this.openWorkspaceFilterMenu(evt);
		});

		const floatGroup = toolbarLeft.createDiv({ cls: 'csn-list-toolbar-dropdown-group' });
		this.floatFilterDropdownBtn = floatGroup.createEl('button', {
			type: 'button',
			cls: 'clickable-icon csn-list-toolbar-icon-btn',
			attr: { 'aria-haspopup': 'menu' }
		});
		this.registerDomEvent(this.floatFilterDropdownBtn, 'click', (evt: MouseEvent) => {
			evt.preventDefault();
			this.openFloatFilterMenu(evt);
		});

		const archiveGroup = toolbarLeft.createDiv({ cls: 'csn-list-toolbar-dropdown-group' });
		this.archiveFilterDropdownBtn = archiveGroup.createEl('button', {
			type: 'button',
			cls: 'clickable-icon csn-list-toolbar-icon-btn',
			attr: { 'aria-haspopup': 'menu' }
		});
		this.registerDomEvent(this.archiveFilterDropdownBtn, 'click', (evt: MouseEvent) => {
			evt.preventDefault();
			this.openArchiveFilterMenu(evt);
		});

		this.colorFilterWrapEl = toolbarLeft.createDiv({ cls: 'csn-list-toolbar-color-wrap' });
		this.colorFilterPaletteBtn = this.colorFilterWrapEl.createEl('button', {
			type: 'button',
			cls: 'clickable-icon csn-list-toolbar-icon-btn csn-list-color-palette-btn',
			attr: {
				'aria-haspopup': 'true',
				'aria-expanded': 'false',
				'aria-controls': this.colorFilterStripDomId
			}
		});
		setIcon(this.colorFilterPaletteBtn, 'palette');
		this.registerDomEvent(this.colorFilterPaletteBtn, 'click', (evt: MouseEvent) => {
			evt.preventDefault();
			evt.stopPropagation();
			this.toggleColorFilterStrip();
		});

		const colorStrip = this.colorFilterWrapEl.createDiv({
			cls: 'csn-list-color-filter-strip',
			attr: { id: this.colorFilterStripDomId, role: 'group' }
		});
		colorStrip.setAttr('aria-label', t('LIST_COLOR_FILTER_POPOVER_GROUP_ARIA'));
		const colorBtns = colorStrip.createDiv({
			cls: 'csn-list-color-filter-btns csn-list-color-filter-btns--compact'
		});
		this.colorFilterBtnById.clear();

		for (const c of SHEET_COLOR_ORDER) {
			const lab = t(c.labelKey);
			const sw = colorBtns.createEl('button', {
				type: 'button',
				cls: 'clickable-icon csn-list-color-filter-btn csn-list-color-filter-swatch',
				attr: {
					'aria-label': t('LIST_COLOR_SWATCH_FILTER_HINT', { label: lab }),
					'data-csn-list-color': c.id
				}
			});
			this.colorFilterBtnById.set(c.id, sw);
			this.registerDomEvent(sw, 'click', (e: MouseEvent) => {
				e.stopPropagation();
				void this.toggleListColorFilter(c.id, e.ctrlKey || e.metaKey);
			});
		}

		const toolbarActions = toolbar.createDiv({ cls: 'csn-list-toolbar-actions' });

		const newStickyBtn = toolbarActions.createEl('button', {
			type: 'button',
			cls: 'clickable-icon csn-list-toolbar-icon-btn',
			attr: { 'aria-label': t('NEW_STICKY_ARIA') }
		});
		setIcon(newStickyBtn, 'plus');
		this.registerDomEvent(newStickyBtn, 'click', () => {
			void this.createStickyFromToolbar();
		});

		this.listBulkEditBtn = toolbarActions.createEl('button', {
			type: 'button',
			cls: 'clickable-icon csn-list-toolbar-icon-btn csn-list-bulk-edit-btn',
			attr: {
				'aria-label': t('LIST_EDIT_CARDS_TOGGLE_ARIA'),
				'aria-pressed': 'false'
			}
		});
		setIcon(this.listBulkEditBtn, 'square-check');
		this.registerDomEvent(this.listBulkEditBtn, 'click', () => {
			this.listArchiveCheckboxEditMode = !this.listArchiveCheckboxEditMode;
			this.syncListArchiveCheckboxEditUI();
		});

		this.sortDropdownBtn = toolbarActions.createEl('button', {
			type: 'button',
			cls: 'clickable-icon csn-list-toolbar-icon-btn',
			attr: { 'aria-haspopup': 'menu' }
		});
		this.registerDomEvent(this.sortDropdownBtn, 'click', (evt: MouseEvent) => {
			evt.preventDefault();
			this.openSortDropdownMenu(evt);
		});

		this.listCardOverflowClipBtn = toolbarActions.createEl('button', {
			type: 'button',
			cls: 'clickable-icon csn-list-toolbar-icon-btn csn-list-card-overflow-clip-btn',
			attr: {
				'aria-label': t('SETTINGS_LIST_CARD_OVERFLOW_NAME'),
				'aria-pressed': this.plugin.settings.noteListCardOverflowHidden ? 'true' : 'false'
			}
		});
		setIcon(this.listCardOverflowClipBtn, 'crop');
		this.registerDomEvent(this.listCardOverflowClipBtn, 'click', async () => {
			this.plugin.settings.noteListCardOverflowHidden = !this.plugin.settings.noteListCardOverflowHidden;
			await this.plugin.saveSettings();
			this.plugin.syncNoteListGridMetricsToOpenViews();
		});

		const tagToolbarOn = this.plugin.settings.noteListStickyTagToolbarEnabled !== false;
		this.stickyTagToolbarToggleBtn = toolbarActions.createEl('button', {
			type: 'button',
			cls: 'clickable-icon csn-list-toolbar-icon-btn csn-sticky-tag-toolbar-toggle-btn',
			attr: {
				'aria-label': t('LIST_TAG_TOOLBAR_TOGGLE_ARIA'),
				'aria-pressed': tagToolbarOn ? 'true' : 'false'
			}
		});
		setIcon(this.stickyTagToolbarToggleBtn, 'tags');
		this.stickyTagToolbarToggleBtn.toggleClass('is-active', tagToolbarOn);
		this.registerDomEvent(this.stickyTagToolbarToggleBtn, 'click', async () => {
			this.plugin.settings.noteListStickyTagToolbarEnabled =
				!(this.plugin.settings.noteListStickyTagToolbarEnabled !== false);
			await this.plugin.saveSettings();
			this.plugin.syncListStickyTagToolbarToOpenViews();
		});

		this.listItemsEl = root.createDiv({ cls: 'csn-list-items' });
		this.registerListItemsDelegatedEvents();
		this.syncListGridMetricsFromSettings();

		this.paginationEl = root.createDiv({ cls: 'csn-list-pagination' });
		this.paginationRowEl = this.paginationEl.createDiv({ cls: 'csn-list-pagination-row' });
		this.paginationPrevBtn = this.paginationRowEl.createEl('button', {
			type: 'button',
			text: t('PREV_PAGE'),
			cls: 'csn-list-pagination-btn csn-list-pagination-btn--nav'
		});
		this.paginationPagesEl = this.paginationRowEl.createDiv({ cls: 'csn-list-pagination-pages' });
		this.paginationNextBtn = this.paginationRowEl.createEl('button', {
			type: 'button',
			text: t('NEXT_PAGE'),
			cls: 'csn-list-pagination-btn csn-list-pagination-btn--nav'
		});
		this.paginationMetaEl = this.paginationEl.createDiv({ cls: 'csn-list-pagination-meta' });
		this.registerDomEvent(this.paginationPrevBtn, 'click', () => {
			if (this.listPageIndex <= 0) return;
			this.listPageIndex -= 1;
			void this.renderList();
		});
		this.registerDomEvent(this.paginationNextBtn, 'click', () => {
			this.listPageIndex += 1;
			void this.renderList();
		});
		this.registerDomEvent(this.paginationEl, 'click', (evt: MouseEvent) => {
			const hit = evt.target;
			if (!(hit instanceof Element)) return;
			const btn = hit.closest('button[data-csn-list-page]');
			if (!btn || !this.paginationEl?.contains(btn)) return;
			const raw = (btn as HTMLButtonElement).dataset.csnListPage;
			const p0 = raw !== undefined ? parseInt(raw, 10) : NaN;
			if (!Number.isFinite(p0) || p0 < 0) return;
			evt.preventDefault();
			this.listPageIndex = p0;
			void this.renderList();
		});

		const render = debounce(
			() => {
				this.listPageIndex = 0;
				void this.renderList();
			},
			120,
			true
		);

		this.registerDomEvent(this.searchInput, 'input', () => {
			this.syncSearchClearVisibility();
			render();
		});
		this.registerVaultListRefresh();
		this.syncToolbarDropdownHints();
		this.syncColorFilterPaletteAria();
		this.syncColorFilterToolbarActive();
		this.syncListArchiveCheckboxEditUI();
		this.syncSearchClearVisibility();
		void this.renderList();
	}

	private syncSearchClearVisibility(): void {
		const has = ((this.searchInput?.value ?? '').length > 0);
		this.searchInnerEl?.toggleClass('csn-list-search-inner--has-clear', has);
		this.searchClearBtn?.toggleClass('csn-list-search-clear--hidden', !has);
		this.searchClearBtn?.setAttr('aria-hidden', has ? 'false' : 'true');
		this.searchClearBtn?.setAttr('tabindex', has ? '0' : '-1');
	}

	/** 下拉按钮：主图标与无障碍说明随当前筛选/排序同步。 */
	private syncToolbarDropdownHints(): void {
		const sortSpec =
			NOTE_LIST_SORT_SPECS.find(s => s.mode === this.plugin.settings.noteListSort) ??
			NOTE_LIST_SORT_SPECS[0]!;
		if (this.sortDropdownBtn) {
			this.sortDropdownBtn.empty();
			setIcon(this.sortDropdownBtn, sortSpec.toolbarIcon ?? NOTE_LIST_SORT_TOOLBAR_ICON);
			const sortTitle = t(sortSpec.titleKey);
			this.sortDropdownBtn.setAttr('aria-label', t('LIST_TOOLBAR_SORT_PREFIX', { title: sortTitle }));
		}

		const archiveSpec =
			NOTE_LIST_ARCHIVE_SPECS.find(s => s.mode === this.plugin.settings.noteListArchiveFilter) ??
			NOTE_LIST_ARCHIVE_SPECS[0]!;
		if (this.archiveFilterDropdownBtn) {
			this.archiveFilterDropdownBtn.empty();
			setIcon(this.archiveFilterDropdownBtn, archiveSpec.icon);
			const archiveTitle = t(archiveSpec.titleKey);
			this.archiveFilterDropdownBtn.setAttr(
				'aria-label',
				t('LIST_TOOLBAR_ARCHIVE_PREFIX', { title: archiveTitle })
			);
		}

		const floatSpec =
			NOTE_LIST_FLOAT_OPEN_SPECS.find(
				s => s.mode === this.plugin.settings.noteListFloatOpenFilter
			) ?? NOTE_LIST_FLOAT_OPEN_SPECS[0]!;
		if (this.floatFilterDropdownBtn) {
			this.floatFilterDropdownBtn.empty();
			setIcon(this.floatFilterDropdownBtn, floatSpec.icon);
			const floatTitle = t(floatSpec.titleKey);
			this.floatFilterDropdownBtn.setAttr(
				'aria-label',
				t('LIST_TOOLBAR_WINDOW_PREFIX', { title: floatTitle })
			);
		}

		const wfId = this.plugin.settings.noteListWorkspaceFilterId;
		const titleNone = t('LIST_WORKSPACE_FILTER_TOOLBAR_TITLE_NONE');
		let wfTitle = titleNone;
		if (wfId === NOTE_LIST_WORKSPACE_FILTER_ACTIVE_ID) {
			wfTitle = t('LIST_WORKSPACE_FILTER_TOOLBAR_TITLE_ACTIVE');
		} else if (wfId === NOTE_LIST_WORKSPACE_FILTER_UNCATEGORIZED_ID) {
			wfTitle = t('LIST_WORKSPACE_FILTER_TOOLBAR_TITLE_UNCATEGORIZED');
		} else if (wfId === NOTE_LIST_WORKSPACE_FILTER_UNGROUPED_ID) {
			wfTitle = t('LIST_WORKSPACE_FILTER_TOOLBAR_TITLE_UNGROUPED');
		} else if (wfId === NOTE_LIST_WORKSPACE_FILTER_UNTAGGED_ID) {
			wfTitle = t('LIST_WORKSPACE_FILTER_TOOLBAR_TITLE_UNTAGGED');
		} else if (wfId) {
			const ws = this.plugin.stickies.workspaces.workspaces.find(w => w.id === wfId);
			wfTitle = ws?.name ?? titleNone;
		}
		if (this.workspaceFilterDropdownBtn) {
			this.workspaceFilterDropdownBtn.empty();
			setIcon(this.workspaceFilterDropdownBtn, 'layers');
			this.workspaceFilterDropdownBtn.setAttr(
				'aria-label',
				t('LIST_TOOLBAR_WORKSPACE_PREFIX', { title: wfTitle })
			);
			this.workspaceFilterDropdownBtn.toggleClass('is-active', wfId !== null);
		}
	}

	private openSortDropdownMenu(evt: MouseEvent): void {
		const menu = new Menu();
		const cur = this.plugin.settings.noteListSort;
		for (const spec of NOTE_LIST_SORT_SPECS) {
			menu.addItem(item => {
				item
					.setTitle(t(spec.titleKey))
					.setIcon(spec.menuIcon)
					.setChecked(spec.mode === cur)
					.onClick(() => {
						void this.setListSort(spec.mode);
					});
			});
		}
		menu.showAtMouseEvent(evt);
	}

	private openFloatFilterMenu(evt: MouseEvent): void {
		const menu = new Menu();
		const cur = this.plugin.settings.noteListFloatOpenFilter;
		for (const spec of NOTE_LIST_FLOAT_OPEN_SPECS) {
			menu.addItem(item => {
				item
					.setTitle(t(spec.titleKey))
					.setIcon(spec.icon)
					.setChecked(spec.mode === cur)
					.onClick(() => {
						void this.setListFloatOpenFilter(spec.mode);
					});
			});
		}
		menu.showAtMouseEvent(evt);
	}

	private openWorkspaceFilterMenu(evt: MouseEvent): void {
		const menu = new Menu();
		const cur = this.plugin.settings.noteListWorkspaceFilterId;

		let stickyFiles: TFile[] = [];
		let stickyMdPathSet = new Set<string>();
		const folder = normalizePath(this.plugin.settings.stickyFolder || 'StickyNotes');
		const folderAbs = this.app.vault.getAbstractFileByPath(folder);
		if (folderAbs instanceof TFolder) {
			stickyFiles = collectMarkdownUnderFolder(folderAbs);
			stickyMdPathSet = new Set(stickyFiles.map(f => normalizePath(f.path)));
		}

		const titleWithCount = (label: string, count: number) => `${label} (${count})`;
		const mgr = this.plugin.stickies;
		const wsFile = mgr.workspaces;

		menu.addItem(item => {
			item
				.setTitle(titleWithCount(t('LIST_WORKSPACE_FILTER_TOOLBAR_TITLE_NONE'), stickyMdPathSet.size))
				.setIcon('layout-grid')
				.setChecked(cur === null)
				.onClick(() => {
					void this.setListWorkspaceFilterId(null);
				});
		});
		const activeWs = mgr.activeWorkspace();
		const activeCount = activeWs
			? countWorkspaceStickyPathsInFolder(mgr.getWorkspaceMemberPathSet(activeWs), stickyMdPathSet)
			: 0;
		menu.addItem(item => {
			item
				.setTitle(titleWithCount(t('LIST_WORKSPACE_FILTER_TOOLBAR_TITLE_ACTIVE'), activeCount))
				.setIcon('locate')
				.setChecked(cur === NOTE_LIST_WORKSPACE_FILTER_ACTIVE_ID)
				.onClick(() => {
					void this.setListWorkspaceFilterId(NOTE_LIST_WORKSPACE_FILTER_ACTIVE_ID);
				});
		});
		const categorizedPaths = mgr.getAllAssignedWorkspaceMemberPathSet();
		const uncategorizedCount = countUncategorizedStickyPathsInFolder(stickyMdPathSet, categorizedPaths);
		menu.addItem(item => {
			item
				.setTitle(
					titleWithCount(t('LIST_WORKSPACE_FILTER_TOOLBAR_TITLE_UNCATEGORIZED'), uncategorizedCount)
				)
				.setIcon('layers')
				.setChecked(cur === NOTE_LIST_WORKSPACE_FILTER_UNCATEGORIZED_ID)
				.onClick(() => {
					void this.setListWorkspaceFilterId(NOTE_LIST_WORKSPACE_FILTER_UNCATEGORIZED_ID);
				});
		});

		const ungroupedPaths = new Set<string>();
		for (const ws of wsFile.workspaces) {
			if (resolveWorkspaceTabGroupId(ws, wsFile.tabGroups) !== WS_TAB_GROUP_UNGROUPED_ID) continue;
			for (const p of mgr.getWorkspaceMemberPathSet(ws)) ungroupedPaths.add(p);
		}
		const ungroupedCount = countUngroupedStickyPathsInFolder(ungroupedPaths, stickyMdPathSet);
		menu.addItem(item => {
			item
				.setTitle(titleWithCount(t('LIST_WORKSPACE_FILTER_TOOLBAR_TITLE_UNGROUPED'), ungroupedCount))
				.setIcon('folder-x')
				.setChecked(cur === NOTE_LIST_WORKSPACE_FILTER_UNGROUPED_ID)
				.onClick(() => {
					void this.setListWorkspaceFilterId(NOTE_LIST_WORKSPACE_FILTER_UNGROUPED_ID);
				});
		});

		const untaggedCount = countUntaggedStickyPathsInFolder(this.app, stickyFiles);
		menu.addItem(item => {
			item
				.setTitle(titleWithCount(t('LIST_WORKSPACE_FILTER_TOOLBAR_TITLE_UNTAGGED'), untaggedCount))
				.setIcon('tag')
				.setChecked(cur === NOTE_LIST_WORKSPACE_FILTER_UNTAGGED_ID)
				.onClick(() => {
					void this.setListWorkspaceFilterId(NOTE_LIST_WORKSPACE_FILTER_UNTAGGED_ID);
				});
		});

		const sections = buildWorkspaceMenuGroups(
			wsFile,
			() => true,
			ws => ({
				id: ws.id,
				name: titleWithCount(
					ws.name,
					countWorkspaceStickyPathsInFolder(mgr.getWorkspaceMemberPathSet(ws), stickyMdPathSet)
				),
				selected: cur === ws.id
			})
		);
		if (sections.some(s => s.workspaces.length > 0)) {
			menu.addSeparator();
			appendGroupedWorkspacePicker(menu, sections, wsId => {
				void this.setListWorkspaceFilterId(wsId);
			});
		}
		menu.showAtMouseEvent(evt);
	}

	private async setListWorkspaceFilterId(id: string | null): Promise<void> {
		const next = id?.trim() || null;
		if (this.plugin.settings.noteListWorkspaceFilterId === next) return;
		this.plugin.settings.noteListWorkspaceFilterId = next;
		await this.plugin.saveSettings();
		this.syncToolbarDropdownHints();
		this.listPageIndex = 0;
		void this.renderList();
	}

	private syncSortToolbarActive(): void {
		this.syncToolbarDropdownHints();
	}

	private async setListSort(sort: NoteListSort): Promise<void> {
		if (this.plugin.settings.noteListSort === sort) return;
		this.plugin.settings.noteListSort = sort;
		await this.plugin.saveSettings();
		this.syncSortToolbarActive();
		this.listPageIndex = 0;
		void this.renderList();
	}

	private syncFloatOpenToolbarActive(): void {
		this.syncToolbarDropdownHints();
	}

	private async setListFloatOpenFilter(mode: NoteListFloatOpenFilter): Promise<void> {
		if (this.plugin.settings.noteListFloatOpenFilter === mode) return;
		this.plugin.settings.noteListFloatOpenFilter = mode;
		await this.plugin.saveSettings();
		this.syncFloatOpenToolbarActive();
		this.listPageIndex = 0;
		void this.renderList();
	}

	private syncArchiveToolbarActive(): void {
		this.syncToolbarDropdownHints();
	}

	private async setListArchiveFilter(mode: NoteListArchiveFilter): Promise<void> {
		if (this.plugin.settings.noteListArchiveFilter === mode) return;
		this.plugin.settings.noteListArchiveFilter = mode;
		await this.plugin.saveSettings();
		this.syncArchiveToolbarActive();
		this.listPageIndex = 0;
		void this.renderList();
	}

	private openArchiveFilterMenu(evt: MouseEvent): void {
		const menu = new Menu();
		const cur = this.plugin.settings.noteListArchiveFilter;
		for (const spec of NOTE_LIST_ARCHIVE_SPECS) {
			menu.addItem(item => {
				item
					.setTitle(t(spec.titleKey))
					.setIcon(spec.icon)
					.setChecked(spec.mode === cur)
					.onClick(() => {
						void this.setListArchiveFilter(spec.mode);
					});
			});
		}
		menu.showAtMouseEvent(evt);
	}

	private syncColorFilterPaletteAria(): void {
		if (!this.colorFilterPaletteBtn) return;
		const n = this.plugin.settings.noteListColorFilters.length;
		const title =
			n === 0 ? t('LIST_COLOR_FILTER_SUMMARY_ALL') : t('LIST_COLOR_FILTER_SUMMARY_SOME', { n });
		this.colorFilterPaletteBtn.setAttr('aria-label', title);
		this.colorFilterWrapEl?.toggleClass('has-color-filter', n > 0);
	}

	/** 展开后常驻，仅再次点击调色板按钮或关闭视图时收起（不响应点击外部）。 */
	private openColorFilterStrip(): void {
		if (!this.colorFilterWrapEl || !this.colorFilterPaletteBtn) return;
		this.colorFilterWrapEl.addClass('is-expanded');
		this.colorFilterPaletteBtn.setAttr('aria-expanded', 'true');
	}

	private closeColorFilterStrip(): void {
		this.colorFilterWrapEl?.removeClass('is-expanded');
		this.colorFilterPaletteBtn?.setAttr('aria-expanded', 'false');
	}

	private toggleColorFilterStrip(): void {
		if (this.colorFilterWrapEl?.hasClass('is-expanded')) this.closeColorFilterStrip();
		else this.openColorFilterStrip();
	}

	private syncColorFilterToolbarActive(): void {
		const sel = new Set(this.plugin.settings.noteListColorFilters);
		for (const [id, btn] of this.colorFilterBtnById) {
			btn.toggleClass('is-active', sel.has(id));
		}
		this.syncColorFilterPaletteAria();
	}

	/** 切换颜色筛选：默认单选；Ctrl/Cmd+点击多选切换。均未选中时显示全部便笺。 */
	private async toggleListColorFilter(color: StickyColorId, multi = false): Promise<void> {
		let arr = [...this.plugin.settings.noteListColorFilters];
		if (multi) {
			const i = arr.indexOf(color);
			if (i >= 0) arr.splice(i, 1);
			else arr.push(color);
		} else if (arr.length === 1 && arr[0] === color) {
			arr = [];
		} else {
			arr = [color];
		}
		this.plugin.settings.noteListColorFilters = arr;
		await this.plugin.saveSettings();
		this.syncColorFilterToolbarActive();
		this.listPageIndex = 0;
		void this.renderList();
	}

	private async renderCardPreview(previewEl: HTMLElement, f: TFile): Promise<void> {
		previewEl.empty();
		const md = listPreviewEmbedMarkdown(f);
		const host = this.ensureMarkdownHostForPath(f.path);
		await MarkdownRenderer.render(this.app, md, previewEl, f.path, host);
	}

	private updateListCardChrome(
		card: HTMLElement,
		f: TFile,
		color: StickyColorId | null,
		pinnedSet: ReadonlySet<string>,
		archived: boolean
	): void {
		card.setAttr('data-csn-note-path', f.path);
		if (color == null) card.removeAttribute('data-csn-list-color');
		else card.setAttr('data-csn-list-color', color);
		const zoom = clampViewContentZoom(this.plugin.settings.noteListViewContentZoom);
		card.style.setProperty('--csn-sticky-view-content-zoom', String(zoom));
		const titleEl = card.querySelector('.csn-list-card-title');
		if (titleEl) titleEl.setText(f.basename);
		this.syncPinButton(card, f.path, pinnedSet);
		this.syncArchiveChromeOnCard(card, archived);
	}

	private async createListCardElement(
		f: TFile,
		color: StickyColorId | null,
		pinnedSet: ReadonlySet<string>,
		archived: boolean
	): Promise<HTMLElement> {
		const cardAttr: Record<string, string> = {
			'data-csn-note-path': f.path,
			'data-csn-archived': archived ? 'true' : 'false',
			title: t('CARD_DOUBLE_CLICK_HINT')
		};
		if (color != null) cardAttr['data-csn-list-color'] = color;
		const card = this.contentEl.createDiv({
			cls: 'csn-list-card',
			attr: cardAttr
		});
		card.remove();
		const zoom = clampViewContentZoom(this.plugin.settings.noteListViewContentZoom);
		card.style.setProperty('--csn-sticky-view-content-zoom', String(zoom));
		const head = card.createDiv({ cls: 'csn-list-card-head' });
		const headLeft = head.createDiv({ cls: 'csn-list-card-head-left' });
		const archiveWrap = headLeft.createEl('label', {
			cls: `csn-list-card-archive-wrap${archived ? ' is-archived' : ''}`,
			attr: { 'aria-hidden': 'false' }
		});
		const archiveCb = archiveWrap.createEl('input', {
			type: 'checkbox',
			cls: 'csn-list-card-archive-checkbox',
			attr: {
				'aria-label': archived
					? t('LIST_CARD_ARCHIVE_CBOX_ARIA_CHECKED')
					: t('LIST_CARD_ARCHIVE_CBOX_ARIA_UNCHECKED')
			}
		});
		archiveCb.checked = archived;
		headLeft.createDiv(
			{
				cls: 'csn-list-card-drag-handle',
				attr: {
					draggable: 'true',
					'aria-label': t('LIST_CARD_TITLE_DRAG_ARIA'),
					title: t('LIST_CARD_TITLE_DRAG_TITLE')
				}
			},
			(el: HTMLDivElement) => setIcon(el, 'grip-vertical')
		);
		headLeft.createDiv({
			cls: 'csn-list-card-title',
			text: f.basename,
			attr: { title: f.basename }
		});
		const headRight = head.createDiv({ cls: 'csn-list-card-head-right' });
		const isPinned = pinnedSet.has(normalizePath(f.path));
		headRight.createEl(
			'button',
			{
				type: 'button',
				cls: `clickable-icon csn-list-card-pin-btn${isPinned ? ' is-active' : ''}`,
				attr: {
					'aria-label': isPinned ? t('UNPIN_ARIA') : t('PIN_ARIA'),
					'aria-pressed': isPinned ? 'true' : 'false'
				}
			},
			(btn: HTMLButtonElement) => setIcon(btn, 'pin')
		);
		headRight.createEl(
			'button',
			{
				type: 'button',
				cls: 'clickable-icon csn-list-card-menu-btn',
				attr: { 'aria-label': t('MORE_ACTIONS_ARIA'), 'aria-haspopup': 'true' }
			},
			(btn: HTMLButtonElement) => setIcon(btn, 'more-horizontal')
		);
		const main = card.createDiv({ cls: 'csn-list-card-main' });
		const previewEl = main.createDiv({
			cls: 'csn-list-card-body csn-list-card-body--rendered csn-list-card-body--embed markdown-rendered'
		});
		await this.renderCardPreview(previewEl, f);
		card.dataset.csnEmbedMtime = String(f.stat.mtime);
		this.syncPinButton(card, f.path, pinnedSet);
		this.ensureCardTagToolbar(card);
		return card;
	}

	private async maybeRefreshCardPreview(card: HTMLElement, f: TFile): Promise<void> {
		const cur = card.dataset.csnEmbedMtime ?? '';
		const next = String(f.stat.mtime);
		if (cur !== next) {
			const previewEl = card.querySelector('.csn-list-card-body.csn-list-card-body--rendered');
			if (previewEl?.instanceOf(HTMLElement)) {
				await this.renderCardPreview(previewEl, f);
				card.dataset.csnEmbedMtime = next;
			}
		}
		this.ensureCardTagToolbar(card);
	}

	/**
	 * 筛选切换：旧卡片保持可见，新页准备好后一次性替换，避免清空后闪烁。
	 */
	private async syncListPageSwapReady(
		container: HTMLElement,
		pageFiles: TFile[],
		pinnedSet: ReadonlySet<string>
	): Promise<void> {
		const wantedSet = new Set(pageFiles.map(x => x.path));
		const existing = new Map<string, HTMLElement>();
		for (const el of Array.from(container.children)) {
			if (!el?.instanceOf(HTMLElement) || !el.hasClass('csn-list-card')) continue;
			const p = el.dataset.csnNotePath;
			if (p) existing.set(p, el);
		}

		const nextCards = await mapPool(pageFiles, 6, async f => {
			const prev = existing.get(f.path);
			if (prev) {
				const color = await resolveStickyBgColorForFile(this.app, f);
				const archived = await resolveStickyArchivedForFile(this.app, f);
				this.updateListCardChrome(prev, f, color, pinnedSet, archived);
				await this.maybeRefreshCardPreview(prev, f);
				return prev;
			}
			const color = await resolveStickyBgColorForFile(this.app, f);
			const archived = await resolveStickyArchivedForFile(this.app, f);
			return this.createListCardElement(f, color, pinnedSet, archived);
		});

		const frag = createFragment();
		for (const card of nextCards) frag.appendChild(card);
		for (const el of Array.from(container.children)) {
			if (!el?.instanceOf(HTMLElement)) {
				el.remove();
				continue;
			}
			if (el.hasClass('csn-list-card')) {
				const p = el.dataset.csnNotePath;
				if (p && !wantedSet.has(p)) this.disposeMarkdownHostForPath(p);
			}
			el.remove();
		}
		container.appendChild(frag);
	}

	private async syncListPageIncremental(
		container: HTMLElement,
		pageFiles: TFile[],
		pinnedSet: ReadonlySet<string>
	): Promise<void> {
		const wantedSet = new Set(pageFiles.map(x => x.path));
		const existing = new Map<string, HTMLElement>();
		for (const el of Array.from(container.children)) {
			if (!el?.instanceOf(HTMLElement) || !el.hasClass('csn-list-card')) continue;
			const p = el.dataset.csnNotePath;
			if (!p) continue;
			if (!wantedSet.has(p)) {
				this.disposeMarkdownHostForPath(p);
				el.remove();
			} else {
				existing.set(p, el);
			}
		}
		const cards = await mapPool(pageFiles, 6, async f => {
			const prev = existing.get(f.path);
			if (prev) {
				const colorRaw = prev.dataset.csnListColor;
				const color =
					colorRaw && colorRaw.length > 0
						? (colorRaw as StickyColorId)
						: await resolveStickyBgColorForFile(this.app, f);
				const archivedAttr = prev.dataset.csnArchived;
				const archived =
					archivedAttr === 'true'
						? true
						: archivedAttr === 'false'
							? false
							: await resolveStickyArchivedForFile(this.app, f);
				this.updateListCardChrome(prev, f, color, pinnedSet, archived);
				await this.maybeRefreshCardPreview(prev, f);
				return prev;
			}
			const color = await resolveStickyBgColorForFile(this.app, f);
			const archived = await resolveStickyArchivedForFile(this.app, f);
			return this.createListCardElement(f, color, pinnedSet, archived);
		});
		for (let i = 0; i < cards.length; i++) {
			const card = cards[i]!;
			const at = container.children[i] ?? null;
			if (card !== at) container.insertBefore(card, at);
		}
	}

	private async syncListPageContentOnly(
		container: HTMLElement,
		pageFiles: TFile[],
		pinnedSet: ReadonlySet<string>
	): Promise<void> {
		const byPath = new Map<string, HTMLElement>();
		for (const el of Array.from(container.children)) {
			if (!el?.instanceOf(HTMLElement) || !el.hasClass('csn-list-card')) continue;
			const p = el.dataset.csnNotePath;
			if (p) byPath.set(p, el);
		}
		if (byPath.size !== pageFiles.length) {
			await this.syncListPageSwapReady(container, pageFiles, pinnedSet);
			return;
		}
		for (const f of pageFiles) {
			const card = byPath.get(f.path);
			if (!card) {
				await this.syncListPageSwapReady(container, pageFiles, pinnedSet);
				return;
			}
			const color = await resolveStickyBgColorForFile(this.app, f);
			const archived = await resolveStickyArchivedForFile(this.app, f);
			this.updateListCardChrome(card, f, color, pinnedSet, archived);
			await this.maybeRefreshCardPreview(card, f);
		}
	}

	async renderList(): Promise<void> {
		const run = this.listRenderChain
			.catch(() => undefined)
			.then(() => this.renderListImpl());
		this.listRenderChain = run;
		await run;
	}

	private async renderListImpl(): Promise<void> {
		const container = this.listItemsEl;
		if (!container || !this.paginationEl || !this.paginationMetaEl) return;

		/* 内联编辑期间冻结重绘，避免保存触发的刷新销毁输入中的编辑器 */
		if (this.inlineEditor?.isEditing()) {
			this.pendingListRenderWhileInlineEdit = true;
			return;
		}

		const query = (this.searchInput?.value ?? '').trim();

		try {
			const folder = normalizePath(this.plugin.settings.stickyFolder || 'StickyNotes');
			const folderAbs = this.app.vault.getAbstractFileByPath(folder);
			if (!folderAbs) {
				this.disposeAllListCardMarkdownHosts();
				this.lastListFilterKey = '';
				this.lastListStructureKey = '';
				this.lastRenderedPageIndex = null;
				container.empty();
				container.createDiv({ text: `文件夹不存在：${folder}`, cls: 'csn-list-empty' });
				this.paginationPagesEl?.empty();
				this.paginationMetaEl?.setText('');
				this.paginationEl.hide();
				this.listToolRegionEl?.hide();
				return;
			}
			if (!(folderAbs instanceof TFolder)) {
				this.disposeAllListCardMarkdownHosts();
				this.lastListFilterKey = '';
				this.lastListStructureKey = '';
				this.lastRenderedPageIndex = null;
				container.empty();
				container.createDiv({ text: `便笺目录不是文件夹：${folder}`, cls: 'csn-list-empty' });
				this.paginationPagesEl?.empty();
				this.paginationMetaEl?.setText('');
				this.paginationEl.hide();
				this.listToolRegionEl?.hide();
				return;
			}

			this.listToolRegionEl?.show();

			const keywords = query
				.split(/\s+/)
				.filter(Boolean)
				.map(k => k.toLowerCase());

			let files = collectMarkdownUnderFolder(folderAbs);
			const wsFilterId = this.plugin.settings.noteListWorkspaceFilterId;
			if (wsFilterId === NOTE_LIST_WORKSPACE_FILTER_UNCATEGORIZED_ID) {
				const categorized = this.plugin.stickies.getAllAssignedWorkspaceMemberPathSet();
				files = files.filter(f => !categorized.has(normalizePath(f.path)));
			} else if (wsFilterId === NOTE_LIST_WORKSPACE_FILTER_UNGROUPED_ID) {
				const mgr = this.plugin.stickies;
				const wsFile = mgr.workspaces;
				const paths = new Set<string>();
				for (const ws of wsFile.workspaces) {
					if (resolveWorkspaceTabGroupId(ws, wsFile.tabGroups) !== WS_TAB_GROUP_UNGROUPED_ID) {
						continue;
					}
					for (const p of mgr.getWorkspaceMemberPathSet(ws)) paths.add(p);
				}
				files = files.filter(f => paths.has(normalizePath(f.path)));
			} else if (wsFilterId === NOTE_LIST_WORKSPACE_FILTER_UNTAGGED_ID) {
				files = files.filter(f => getStickyTagsForFile(this.app, f).length === 0);
			} else if (wsFilterId) {
				const ws = this.resolveListWorkspaceFilterWorkspace(wsFilterId);
				if (ws) {
					const inWs = this.plugin.stickies.getWorkspaceMemberPathSet(ws);
					files = files.filter(f => inWs.has(normalizePath(f.path)));
				} else {
					files = [];
				}
			}
			let filtered =
				keywords.length === 0 ? files : await filterStickyFilesByKeywords(this.app, files, keywords);
			filtered = await filterStickyFilesByColors(this.app, filtered, this.plugin.settings.noteListColorFilters);

			const archiveMode = this.plugin.settings.noteListArchiveFilter;
			filtered = await filterStickyFilesByArchiveFilter(this.app, filtered, archiveMode);

			const floatMode = this.plugin.settings.noteListFloatOpenFilter;
			if (floatMode !== 'all') {
				const rawOpen = this.plugin.stickies.getOpenStickyNotePaths();
				const openNorm = new Set([...rawOpen].map(p => normalizePath(p)));
				if (floatMode === 'open') {
					filtered = filtered.filter(f => openNorm.has(normalizePath(f.path)));
				} else {
					filtered = filtered.filter(f => !openNorm.has(normalizePath(f.path)));
				}
			}

			const pinnedNorm = this.plugin.settings.noteListPinnedPaths.map(p => normalizePath(p));
			const pinnedSet = new Set(pinnedNorm);

			const prio = this.plugin.listPrioritizeStickyPath;
			const sortMode = this.plugin.settings.noteListSort;
			filtered.sort((a, b) => {
				const ra = pinnedSortRank(a.path, pinnedNorm);
				const rb = pinnedSortRank(b.path, pinnedNorm);
				if (ra !== rb) return ra - rb;
				if (prio) {
					if (a.path === prio && b.path !== prio) return -1;
					if (b.path === prio && a.path !== prio) return 1;
				}
				return compareStickyListFiles(a, b, sortMode);
			});

			if (filtered.length === 0) {
				this.disposeAllListCardMarkdownHosts();
				this.lastListFilterKey = '';
				this.lastListStructureKey = '';
				this.lastRenderedPageIndex = null;
				container.empty();
				container.createDiv({ text: t('LIST_EMPTY'), cls: 'csn-list-empty' });
				this.paginationPagesEl?.empty();
				this.paginationMetaEl?.setText('');
				this.paginationEl.hide();
				return;
			}

			const pageSize = Math.max(4, Math.min(48, Math.round(this.plugin.settings.noteListPageSize)));
			const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
			if (this.listPageIndex >= totalPages) this.listPageIndex = totalPages - 1;
			if (this.listPageIndex < 0) this.listPageIndex = 0;

			const start = this.listPageIndex * pageSize;
			const pageFiles = filtered.slice(start, start + pageSize);

			const activeWsId = this.plugin.stickies.workspaces.activeWorkspaceId;
			const filterKey = this.buildListFilterKey(
				sortMode,
				query,
				this.plugin.settings.noteListColorFilters,
				floatMode,
				archiveMode,
				wsFilterId,
				activeWsId,
				pageSize
			);
			const structureKey = this.buildListStructureKey(
				sortMode,
				query,
				this.plugin.settings.noteListColorFilters,
				floatMode,
				archiveMode,
				wsFilterId,
				activeWsId,
				pageSize,
				prio,
				filtered,
				pinnedNorm
			);

			const filterChanged = filterKey !== this.lastListFilterKey;
			const structureChanged = structureKey !== this.lastListStructureKey;
			const paginationOnly =
				!structureChanged &&
				this.lastRenderedPageIndex !== null &&
				this.lastRenderedPageIndex !== this.listPageIndex;
			const samePageContentTouch =
				!structureChanged &&
				this.lastRenderedPageIndex !== null &&
				this.lastRenderedPageIndex === this.listPageIndex;
			const membershipOnlyChanged = structureChanged && !filterChanged;

			this.lastListFilterKey = filterKey;
			this.lastListStructureKey = structureKey;

			if (filterChanged) {
				await this.syncListPageSwapReady(container, pageFiles, pinnedSet);
			} else if (membershipOnlyChanged || paginationOnly) {
				await this.syncListPageIncremental(container, pageFiles, pinnedSet);
			} else if (samePageContentTouch) {
				await this.syncListPageContentOnly(container, pageFiles, pinnedSet);
			} else {
				await this.syncListPageSwapReady(container, pageFiles, pinnedSet);
			}
			this.syncListCardSelectionChrome();

			const pageIndexChanged =
				this.lastRenderedPageIndex !== null && this.lastRenderedPageIndex !== this.listPageIndex;
			this.lastRenderedPageIndex = this.listPageIndex;

			this.paginationEl?.show();
			this.paginationMetaEl?.setText(
				t('LIST_PAGINATION_META', { pageCount: pageFiles.length, totalCount: filtered.length })
			);

			if (totalPages <= 1) {
				this.paginationPagesEl?.empty();
				this.paginationRowEl?.hide();
			} else {
				this.paginationRowEl?.show();
				this.paginationPrevBtn!.disabled = this.listPageIndex <= 0;
				this.paginationNextBtn!.disabled = this.listPageIndex >= totalPages - 1;

				const pagesWrap = this.paginationPagesEl;
				if (pagesWrap) {
					pagesWrap.empty();
					const entries = buildPaginationEntries(totalPages, this.listPageIndex);
					const cur1 = this.listPageIndex + 1;
					for (const ent of entries) {
						if (ent === 'gap') {
							pagesWrap.createSpan({
								cls: 'csn-list-pagination-ellipsis',
								text: '…',
								attr: { 'aria-hidden': 'true' }
							});
							continue;
						}
						const isActive = ent === cur1;
						const btn = pagesWrap.createEl('button', {
							type: 'button',
							cls: `csn-list-pagination-page${isActive ? ' is-active' : ''}`,
							text: String(ent),
							attr: {
								'data-csn-list-page': String(ent - 1),
								'aria-label': t('LIST_PAGINATION_PAGE_ARIA', { page: ent }),
								...(isActive ? { 'aria-current': 'page' as const } : {})
							}
						});
						if (isActive) btn.disabled = true;
					}
				}
			}

			/* 仅筛选变更或翻页时回顶；成员增减保持滚动位置 */
			if (filterChanged || pageIndexChanged) {
				container.scrollTop = 0;
			}
		} finally {
			if (this.plugin.listPrioritizeStickyPath) {
				this.plugin.listPrioritizeStickyPath = null;
			}
		}
	}

	async onClose(): Promise<void> {
		const inlineEditor = this.inlineEditor;
		if (inlineEditor) {
			await inlineEditor.close(true);
			inlineEditor.destroy();
		}
		this.inlineEditor = null;
		this.pendingListRenderWhileInlineEdit = false;
		this.hideCanvasDragBehaviorHint();
		this.closeColorFilterStrip();
		this.listToolRegionEl = null;
		this.floatFilterDropdownBtn = null;
		this.archiveFilterDropdownBtn = null;
		this.sortDropdownBtn = null;
		this.colorFilterWrapEl = null;
		this.colorFilterPaletteBtn = null;
		this.listBulkEditBtn = null;
		this.listCardOverflowClipBtn = null;
		this.stickyTagToolbarToggleBtn = null;
		this.cancelListRefreshDebouncers();
		this.debouncedListStructureRefresh = null;
		this.debouncedListContentRefresh = null;
		this.disposeAllListCardMarkdownHosts();
		this.listItemsDelegatedEvents = false;
		this.lastListFilterKey = '';
		this.lastListStructureKey = '';
		this.lastRenderedPageIndex = null;
		this.listItemsEl = null;
		this.searchInput = null;
		this.searchInnerEl = null;
		this.searchClearBtn = null;
		this.paginationEl = null;
		this.paginationRowEl = null;
		this.paginationPagesEl = null;
		this.paginationPrevBtn = null;
		this.paginationNextBtn = null;
		this.paginationMetaEl = null;
		this.colorFilterBtnById.clear();
		this.contentEl.empty();
	}
}
