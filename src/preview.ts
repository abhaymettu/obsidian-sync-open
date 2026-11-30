import { ItemView, MarkdownRenderer, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import type { Latest } from "./fastpull";

export const PREVIEW_VIEW = "sync-open-preview";

export interface PreviewState {
	latest: Latest;
	subpath: string;
	/** Whether this device has an older copy of the note. */
	stale: boolean;
}

/**
 * A read-only copy of a note from the fast-pull server, shown until sync delivers the note.
 * Nothing is written to the vault; the leaf switches to the real note once it is there.
 * Workspace state keeps only the path, never the text.
 */
export class PreviewView extends ItemView {
	private state: PreviewState | null = null;
	onOpenLocal: ((path: string) => void) | null = null;

	constructor(leaf: WorkspaceLeaf) {
		super(leaf);
	}

	getViewType(): string {
		return PREVIEW_VIEW;
	}

	getDisplayText(): string {
		const p = this.state?.latest.path ?? "";
		return p.slice(p.lastIndexOf("/") + 1).replace(/\.md$/i, "") || "Sync Open";
	}

	getIcon(): string {
		return "refresh-cw";
	}

	get path(): string | null {
		return this.state?.latest.path ?? null;
	}

	getState(): Record<string, unknown> {
		return { path: this.state?.latest.path ?? null };
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		// A restored workspace has the path only. The copy is gone, so the leaf shows the note itself.
		const path = (state as { path?: unknown } | null)?.path;
		if (!this.state && typeof path === "string") this.onOpenLocal?.(path);
		await super.setState(state, result);
	}

	async show(state: PreviewState): Promise<void> {
		this.state = state;
		const root = this.contentEl;
		root.empty();
		root.addClass("sync-open-preview");
		const bar = root.createDiv({ cls: "sync-open-preview-bar" });
		bar.createSpan({ text: state.stale ? "Newer copy · syncing…" : "Latest copy · syncing…" });
		if (state.stale) {
			const btn = bar.createEl("button", { text: "Open this device's copy", cls: "mod-muted" });
			btn.addEventListener("click", () => this.onOpenLocal?.(state.latest.path));
		}
		const body = root.createDiv({ cls: "markdown-preview-view markdown-rendered sync-open-preview-body" });
		await MarkdownRenderer.render(this.app, state.latest.content, body, state.latest.path, this);
		this.scrollTo(body, state.subpath);
	}

	private scrollTo(body: HTMLElement, subpath: string): void {
		if (!subpath.startsWith("#") || subpath.startsWith("#^")) return;
		const want = subpath.slice(1).trim().toLowerCase();
		const h = Array.from(body.querySelectorAll("h1, h2, h3, h4, h5, h6")).find((el) => (el.textContent ?? "").trim().toLowerCase() === want);
		h?.scrollIntoView({ block: "start" });
	}
}
