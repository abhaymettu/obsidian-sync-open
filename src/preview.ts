import { ItemView, MarkdownRenderer, parseYaml, setIcon, type App, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import { cover, textTop } from "./anchor";
import type { Latest } from "./fastpull";
import { IdleGate, PROP_ICON, blankBefore, mapBlocks, norm, propertyRows, sourceBlocks, splitFrontmatter, type Capture, type PropRow } from "./swap";

export const PREVIEW_VIEW = "sync-open-preview";

export interface PreviewState {
	latest: Latest;
	subpath: string;
	/** Whether this device has an older copy of the note. */
	stale: boolean;
}

/** The vault display settings that move text on the page. Private API, so every read has a default. */
interface Look {
	inlineTitle: boolean;
	readable: boolean;
	properties: "visible" | "hidden" | "source";
	foldHeadings: boolean;
	foldLists: boolean;
	indentGuides: boolean;
	/** New tabs open in the editor (Live Preview), not Reading view. */
	editing: boolean;
}

function look(app: App): Look {
	const get = (k: string): unknown => {
		try {
			return (app.vault as unknown as { getConfig?: (k: string) => unknown }).getConfig?.(k);
		} catch {
			return undefined;
		}
	};
	const on = (k: string) => get(k) !== false;
	const p = get("propertiesInDocument");
	return {
		inlineTitle: on("showInlineTitle"),
		readable: on("readableLineLength"),
		properties: p === "hidden" || p === "source" ? p : "visible",
		foldHeadings: on("foldHeading"),
		foldLists: on("foldIndent"),
		indentGuides: on("showIndentGuide"),
		editing: get("defaultViewMode") !== "preview",
	};
}

/** The type the vault assigned to a property, if any. Private API. */
function assignedType(app: App): (key: string) => string | null {
	return (key) => {
		try {
			const m = (app as unknown as { metadataTypeManager?: { getAssignedWidget?: (k: string) => unknown } }).metadataTypeManager;
			const t = m?.getAssignedWidget?.(key);
			return typeof t === "string" ? t : null;
		} catch {
			return null;
		}
	};
}

interface Block {
	el: HTMLElement;
	key: string;
	line: number | null;
}

/**
 * A read-only copy of a note from the fast-pull server, shown until sync delivers the note.
 * Nothing is written to the vault; the leaf switches to the real note once it is there.
 * Workspace state keeps only the path, never the text.
 *
 * It is built from Obsidian's own Reading view classes, with the inline title and Properties,
 * so the note lands in the same place when it replaces the copy.
 */
export class PreviewView extends ItemView {
	private state: PreviewState | null = null;
	private scroller: HTMLElement | null = null;
	private blocks: Block[] = [];
	/** Where the view sat after opening at the link's heading; moving from it is the person's scroll. */
	private openedAt = 0;
	/** The preview found the link's heading and opened at it. */
	private atSubpath = false;
	private lastTop = 0;
	onOpenLocal: ((path: string) => void) | null = null;
	/** Whether the copy is being touched or scrolled. */
	gate = new IdleGate({
		now: () => performance.now(),
		setTimeout: (fn, ms) => window.setTimeout(fn, ms),
		clearTimeout: (id) => window.clearTimeout(id),
	});

	constructor(leaf: WorkspaceLeaf) {
		super(leaf);
	}

	getViewType(): string {
		return PREVIEW_VIEW;
	}

	getDisplayText(): string {
		return this.basename() || "Sync Open";
	}

	getIcon(): string {
		return "refresh-cw";
	}

	get path(): string | null {
		return this.state?.latest.path ?? null;
	}

	private basename(): string {
		const p = this.state?.latest.path ?? "";
		return p.slice(p.lastIndexOf("/") + 1).replace(/\.md$/i, "");
	}

	getState(): Record<string, unknown> {
		return { path: this.state?.latest.path ?? null };
	}

	async onOpen(): Promise<void> {
		// A lift can land outside the copy; listen where it lands, in the copy's own window. Removed with the view.
		// Not activeWindow: that is whichever window had focus, and a lift in this one would go unheard until the cap.
		const win = this.containerEl.win;
		const lift = (e: TouchEvent) => e.touches.length === 0 && this.gate.up("touch");
		this.registerDomEvent(win, "touchend", lift, { passive: true });
		this.registerDomEvent(win, "touchcancel", lift, { passive: true });
		const up = (e: PointerEvent) => this.gate.up(`p${e.pointerId}`);
		this.registerDomEvent(win, "pointerup", up);
		this.registerDomEvent(win, "pointercancel", up);
		await super.onOpen();
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		// A restored workspace has the path only. The copy is gone, so the leaf shows the note itself.
		const path = (state as { path?: unknown } | null)?.path;
		if (!this.state && typeof path === "string") this.onOpenLocal?.(path);
		await super.setState(state, result);
	}

	async show(state: PreviewState): Promise<void> {
		this.state = state;
		// The leaf drew its tab and header before the copy arrived, as "Sync Open": name them for the note,
		// as a file view does on load. Private API.
		(this as unknown as { titleEl?: HTMLElement }).titleEl?.setText(this.getDisplayText());
		(this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
		const lk = look(this.app);
		const root = this.contentEl;
		root.empty();
		root.addClass("sync-open-preview");
		const reading = root.createDiv({ cls: "markdown-reading-view" });
		const cls = ["markdown-preview-view", "markdown-rendered", "sync-open-preview-body"];
		if (lk.readable) cls.push("is-readable-line-width");
		if (lk.foldHeadings) cls.push("allow-fold-headings");
		if (lk.foldLists) cls.push("allow-fold-lists");
		if (lk.indentGuides) cls.push("show-indentation-guide");
		if (lk.properties === "visible") cls.push("show-properties");
		// The note opens in Live Preview: space blocks as it does (a line per blank line, no margins).
		if (lk.editing) cls.push("sync-open-as-editor");
		const scroller = reading.createDiv({ cls });
		const sizer = scroller.createDiv({ cls: "markdown-preview-sizer markdown-preview-section" });
		const header = sizer.createDiv({ cls: "mod-header mod-ui" });
		if (lk.inlineTitle) header.createDiv({ cls: "inline-title", text: this.basename() });

		const fm = splitFrontmatter(state.latest.content);
		if (fm.yaml !== null && lk.properties === "visible") {
			let data: unknown = null;
			try {
				data = parseYaml(fm.yaml);
			} catch {
				data = null;
			}
			const rows = propertyRows(data, assignedType(this.app));
			if (rows.length) this.properties(header, rows);
		} else if (fm.yaml !== null && lk.properties === "source") {
			const pre = sizer.createDiv({ cls: "el-pre mod-frontmatter mod-ui" });
			await MarkdownRenderer.render(this.app, "```yaml\n" + fm.yaml + "\n```", pre, state.latest.path, this);
		}

		// Rendered off-page, then wrapped one block per div as Reading view does, so every block knows its source line.
		const tmp = createDiv();
		await MarkdownRenderer.render(this.app, fm.body, tmp, state.latest.path, this);
		const blocks: Block[] = [];
		for (const el of Array.from(tmp.children)) {
			const wrap = sizer.createDiv({ cls: `el-${el.tagName.toLowerCase()}` });
			wrap.appendChild(el);
			blocks.push({ el: wrap, key: norm(el.textContent ?? ""), line: null });
		}
		const lines = mapBlocks(
			blocks.map((b) => b.key),
			sourceBlocks(fm.body),
		);
		const gaps = blankBefore(fm.body, lines);
		blocks.forEach((b, i) => {
			const l = lines[i];
			b.line = l === null || l === undefined ? null : l + fm.bodyLine;
			if (!lk.editing) return;
			if (gaps[i]) b.el.addClass(`sync-open-gap-${gaps[i]}`);
			else if (i > 0 && /^H[1-6]$/.test(blocks[i - 1].el.firstElementChild?.tagName ?? "")) b.el.addClass("sync-open-after-heading");
		});
		this.blocks = blocks;
		this.scroller = scroller;

		// A floating pill, not a bar: it takes no room, so nothing moves when the note replaces the copy.
		const pill = root.createDiv({ cls: "sync-open-pill" });
		pill.createSpan({ text: state.stale ? "Newer copy · syncing…" : "Latest copy · syncing…" });
		if (state.stale) {
			const btn = pill.createEl("button", { text: "Open this device's copy", cls: "mod-muted" });
			btn.addEventListener("click", () => this.onOpenLocal?.(state.latest.path));
		}

		this.atSubpath = this.scrollTo(sizer, state.subpath);
		this.openedAt = this.lastTop = scroller.scrollTop;
		this.listen(scroller);
	}

	/** A still copy of Obsidian's Properties block, with its classes, so it takes the same room. */
	private properties(parent: HTMLElement, rows: PropRow[]): void {
		const box = parent.createDiv({ cls: "metadata-container", attr: { "data-property-count": String(rows.length) } });
		const head = box.createDiv({ cls: "metadata-properties-heading" });
		setIcon(head.createDiv({ cls: "collapse-indicator collapse-icon" }), "right-triangle");
		head.createDiv({ cls: "metadata-properties-title", text: "Properties" });
		const content = box.createDiv({ cls: "metadata-content" });
		const list = content.createDiv({ cls: "metadata-properties" });
		for (const r of rows) {
			const row = list.createDiv({ cls: "metadata-property", attr: { "data-property-key": r.key } });
			const key = row.createDiv({ cls: "metadata-property-key" });
			setIcon(key.createSpan({ cls: "metadata-property-icon" }), PROP_ICON[r.type]);
			key.createEl("input", { cls: "metadata-property-key-input", attr: { type: "text", value: r.key, readonly: "", tabindex: "-1" } });
			const val = row.createDiv({ cls: "metadata-property-value", attr: { "data-property-type": r.type } });
			this.value(val, r);
		}
		const add = content.createDiv({ cls: "metadata-add-button text-icon-button", attr: { "aria-hidden": "true" } });
		setIcon(add.createSpan({ cls: "text-button-icon" }), "lucide-plus");
		add.createSpan({ cls: "text-button-label", text: "Add property" });
	}

	private value(val: HTMLElement, r: PropRow): void {
		const ro = { readonly: "", tabindex: "-1" };
		switch (r.type) {
			case "multitext":
			case "tags":
			case "aliases": {
				const box = val.createDiv({ cls: "multi-select-container" });
				for (const v of r.values) {
					const pill = box.createDiv({ cls: "multi-select-pill" });
					pill.createDiv({ cls: "multi-select-pill-content" }).createSpan({ text: v });
					setIcon(pill.createDiv({ cls: "multi-select-pill-remove-button" }), "lucide-x");
				}
				box.createDiv({ cls: "multi-select-input" });
				return;
			}
			case "checkbox":
				val.createEl("input", { cls: "metadata-input-checkbox", attr: { type: "checkbox", disabled: "", ...(r.values[0] === "true" ? { checked: "" } : {}) } });
				return;
			case "number":
				val.createEl("input", { cls: "metadata-input metadata-input-number", attr: { type: "number", value: r.values[0] ?? "", ...ro } });
				return;
			case "date":
			case "datetime":
				val.createEl("input", { cls: `metadata-input metadata-input-text mod-${r.type}`, attr: { type: r.type === "date" ? "date" : "datetime-local", value: r.values[0] ?? "", ...ro } });
				return;
			default:
				val.createDiv({ cls: "metadata-input-longtext", text: r.values.join(", ") });
		}
	}

	/** Feeds touches, presses and scrolls on the copy to the gate. The scroller goes with the next show, and its listeners with it. */
	private listen(scroller: HTMLElement): void {
		scroller.addEventListener(
			"scroll",
			() => {
				// The jump to the link's heading is not the person scrolling.
				if (scroller.scrollTop === this.lastTop) return;
				this.lastTop = scroller.scrollTop;
				this.gate.scrolled();
			},
			{ passive: true },
		);
		scroller.addEventListener("wheel", () => this.gate.scrolled(), { passive: true });
		scroller.addEventListener("touchstart", () => this.gate.down("touch"), { passive: true });
		scroller.addEventListener("pointerdown", (e) => e.pointerType !== "touch" && this.gate.down(`p${e.pointerId}`));
	}

	/** Where the person is reading: the topmost visible block with a source line, and its text's height. */
	capture(): Capture | null {
		const sc = this.scroller;
		if (!sc || !sc.isConnected) return null;
		const box = sc.getBoundingClientRect();
		// The block nearest a third of the way down, where the eye reads: the note may space blocks a
		// little differently, and this keeps what drift there is small at both edges.
		const eye = box.top + box.height / 3;
		let best: { b: Block; y: number } | null = null;
		for (const b of this.blocks) {
			if (b.line === null || b.key.length < 3) continue;
			const r = b.el.getBoundingClientRect();
			if (r.bottom <= box.top + 1 || r.top >= box.bottom) continue;
			const y = textTop(b.el);
			if (y < box.top) continue;
			if (!best || Math.abs(y - eye) < Math.abs(best.y - eye)) best = { b, y };
		}
		if (!best) return null;
		return { line: best.b.line, key: best.b.key, offset: best.y - box.top, scrolled: Math.abs(sc.scrollTop - this.openedAt) > 1, atSubpath: this.atSubpath };
	}

	/** Lays a still copy of this view over its leaf for the swap; returns what lifts it, or null off screen. */
	cover(): (() => void) | null {
		const leafEl = (this.leaf as { containerEl?: HTMLElement }).containerEl;
		const viewEl = this.containerEl as HTMLElement | undefined;
		if (!leafEl?.isConnected || !viewEl?.isConnected) return null;
		return cover(leafEl, viewEl);
	}

	/** Opens at the link's heading, matched as `norm` reads it (links drop some punctuation). True if found. */
	private scrollTo(body: HTMLElement, subpath: string): boolean {
		if (!subpath.startsWith("#") || subpath.startsWith("#^")) return false;
		const want = norm(subpath.slice(1).split("#").pop() ?? "");
		if (!want) return false;
		const h = Array.from(body.querySelectorAll("h1, h2, h3, h4, h5, h6")).find((el) => norm(el.textContent ?? "") === want);
		h?.scrollIntoView({ block: "start" });
		return !!h;
	}
}
