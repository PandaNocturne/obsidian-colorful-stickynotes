import { Notice, type App, type Plugin, type TFile } from 'obsidian';
import { t } from '../lang/helpers';
import {
	EmbeddedMarkdownEditorHost,
	type ObsidianMarkdownEditorCtor
} from './embedded-markdown-editor';
import { replaceStickyMarkdownBody, splitStickyMarkdown } from './sticky-markdown-body';

export type InlineStickyEditExit = 'saved' | 'canceled';

export interface InlineStickyCardEditorOptions {
	app: App;
	plugin: Plugin;
	getMarkdownEditorClass: () => ObsidianMarkdownEditorCtor | null;
}

interface ActiveInlineEdit {
	card: HTMLElement;
	file: TFile;
	hostEl: HTMLElement;
	editor: EmbeddedMarkdownEditorHost | null;
	fallbackInput: HTMLTextAreaElement | null;
	initialBody: string;
	currentBody: string;
	finishing: boolean;
	onExit?: (result: InlineStickyEditExit) => void;
}

/**
 * 判断双击是否落在卡片正文区，并排除链接与表单控件。
 * 仅正文区进入编辑；标题区仍由视图保留原「打开浮动便笺」行为。
 */
export function isStickyCardInlineEditTarget(
	target: EventTarget | null,
	root: HTMLElement
): HTMLElement | null {
	if (!(target instanceof Element)) return null;
	if (target.closest('a[href], button, input, textarea, select')) return null;
	const body = target.closest('.csn-list-card-body--rendered');
	if (!(body instanceof HTMLElement) || !root.contains(body)) return null;
	return body;
}

/**
 * 列表/仪表盘卡片的正文内联编辑器：只编辑 frontmatter 之后的正文，
 * Enter 提交、Shift+Enter 换行、Esc 取消；同一实例同时只编辑一张卡片。
 */
export class InlineStickyCardEditor {
	private active: ActiveInlineEdit | null = null;
	private finishingPromise: Promise<boolean> | null = null;
	private starting = false;
	private destroyed = false;

	constructor(private readonly opts: InlineStickyCardEditorOptions) {}

	isEditing(): boolean {
		return this.active !== null;
	}

	/** 读取文件并挂载编辑器。若已有卡片在编辑，会先提交它。 */
	async begin(
		card: HTMLElement,
		file: TFile,
		onExit?: (result: InlineStickyEditExit) => void
	): Promise<void> {
		if (this.destroyed || this.starting) return;
		this.starting = true;
		try {
			if (this.finishingPromise) await this.finishingPromise;
			if (this.active) {
				if (this.active.card === card && this.active.file.path === file.path) return;
				await this.commit();
				if (this.active) return;
			}
			await this.mount(card, file, onExit);
		} finally {
			this.starting = false;
		}
	}

	/** 关闭视图/卸载插件时使用；默认保存当前编辑，不触发视图回调。 */
	async close(save = true): Promise<void> {
		if (!this.active) return;
		this.active.onExit = undefined;
		if (save) await this.commit();
		else this.cancel();
	}

	/** 提交内容并退出编辑；保存失败时保留编辑器并提示。 */
	async commit(): Promise<boolean> {
		if (!this.active) return false;
		if (this.finishingPromise) return this.finishingPromise;
		const state = this.active;
		state.finishing = true;
		const task = this.performCommit(state);
		this.finishingPromise = task;
		try {
			return await task;
		} finally {
			if (this.finishingPromise === task) this.finishingPromise = null;
		}
	}

	/** 放弃本次输入并退出编辑。 */
	cancel(): void {
		const state = this.active;
		if (!state || state.finishing) return;
		state.finishing = true;
		this.finish(state, 'canceled');
	}

	/** 取消当前编辑并清理；不再允许再次进入编辑。 */
	destroy(): void {
		this.destroyed = true;
		const state = this.active;
		if (state) {
			state.finishing = true;
			this.finish(state, 'canceled');
		}
	}

	private async mount(
		card: HTMLElement,
		file: TFile,
		onExit?: (result: InlineStickyEditExit) => void
	): Promise<void> {
		const source = await this.opts.app.vault.read(file);
		if (this.destroyed || this.active || !card.isConnected) return;

		const mainEl = card.querySelector<HTMLElement>('.csn-list-card-main');
		const previewEl = mainEl?.querySelector<HTMLElement>('.csn-list-card-body--rendered');
		if (!mainEl || !previewEl) return;

		const { body } = splitStickyMarkdown(source);
		const hostEl = mainEl.createDiv({
			cls: 'csn-list-card-body csn-list-card-body--inline-editor',
			/* 不要在此处加 aria-label：Obsidian 会把它显示成悬浮提示，挡住正在编辑的正文 */
			attr: { 'data-csn-inline-editor': 'true' }
		});
		const state: ActiveInlineEdit = {
			card,
			file,
			hostEl,
			editor: null,
			fallbackInput: null,
			initialBody: body,
			currentBody: body,
			finishing: false,
			onExit
		};
		this.active = state;
		card.addClass('is-inline-editing');
		hostEl.addEventListener('focusout', evt => this.handleFocusOut(state, evt));

		let editor: EmbeddedMarkdownEditorHost | null = null;
		try {
			const ctor = this.opts.getMarkdownEditorClass();
			if (!ctor) throw new Error('MarkdownEditor class is unavailable');
			editor = new EmbeddedMarkdownEditorHost({
				plugin: this.opts.plugin,
				app: this.opts.app,
				hostEl,
				MarkdownEditor: ctor,
				/* 仅编辑正文；不要绑定实际文件，避免编辑器内部把整篇（含 YAML）回写/清空 */
				getFile: () => null,
				initialValue: body,
				onChange: md => {
					if (this.active === state) state.currentBody = md;
				},
				onEscape: () => {
					this.cancel();
				},
				onSubmit: () => {
					void this.commit();
				}
			});
			editor.mount();
			state.editor = editor;
			editor.focusAtEnd();
		} catch (error) {
			console.error('[colorful-sticky-notes] mount inline markdown editor failed', error);
			editor?.destroy();
			state.editor = null;
			hostEl.empty();
			this.mountFallback(state);
		}
	}

	private mountFallback(state: ActiveInlineEdit): void {
		const input = state.hostEl.createEl('textarea', {
			cls: 'csn-list-card-inline-input',
			attr: { spellcheck: 'false' }
		});
		input.value = state.initialBody;
		state.fallbackInput = input;
		input.addEventListener('input', () => {
			if (this.active === state) state.currentBody = input.value;
		});
		input.addEventListener('keydown', evt => {
			if (evt.isComposing || evt.key === 'Process') return;
			if (evt.key === 'Escape') {
				evt.preventDefault();
				evt.stopPropagation();
				this.cancel();
				return;
			}
			if (evt.key === 'Enter' && !evt.shiftKey) {
				evt.preventDefault();
				evt.stopPropagation();
				void this.commit();
			}
		});
		input.focus();
		input.setSelectionRange(input.value.length, input.value.length);
	}

	private handleFocusOut(state: ActiveInlineEdit, evt: FocusEvent): void {
		if (this.active !== state || state.finishing) return;
		const next = evt.relatedTarget;
		if (next instanceof Node && state.hostEl.contains(next)) return;
		/* 让同一次点击/焦点切换先完成；若焦点仍在编辑器内则不提交 */
		window.setTimeout(() => {
			if (this.active !== state || state.finishing) return;
			const activeEl = document.activeElement;
			if (activeEl instanceof Node && state.hostEl.contains(activeEl)) return;
			void this.commit();
		}, 0);
	}

	private async performCommit(state: ActiveInlineEdit): Promise<boolean> {
		const nextBody = state.currentBody;
		try {
			if (nextBody !== state.initialBody) {
				await this.opts.app.vault.process(state.file, data =>
					replaceStickyMarkdownBody(data, nextBody)
				);
			}
			this.finish(state, 'saved');
			return true;
		} catch (error) {
			console.error('[colorful-sticky-notes] save inline sticky failed', error);
			new Notice(t('INLINE_EDITOR_SAVE_FAILED'));
			state.finishing = false;
			this.refocus(state);
			return false;
		}
	}

	private finish(state: ActiveInlineEdit, result: InlineStickyEditExit): void {
		if (this.active === state) this.active = null;
		state.finishing = true;
		state.editor?.destroy();
		state.editor = null;
		state.fallbackInput = null;
		state.hostEl.remove();
		state.card.removeClass('is-inline-editing');
		state.onExit?.(result);
	}

	private refocus(state: ActiveInlineEdit): void {
		if (state.editor) {
			state.editor.focusAtEnd();
			return;
		}
		state.fallbackInput?.focus();
	}
}
