import { Notice, Platform, normalizePath, type App, type EventRef, type PaneType, type TAbstractFile, type TFile, type WorkspaceLeaf } from "obsidian";
import { sha256Hex, type FastPull, type FetchResult, type Latest } from "./fastpull";
import { PREVIEW_VIEW, PreviewView } from "./preview";
import { candidatePaths, type PaneMode, type Target } from "./target";
import type { Host, NoticeHandle, Timers } from "./waiter";

interface Emitter {
	on(name: string, cb: (...args: unknown[]) => unknown): EventRef;
	offref(ref: EventRef): void;
}

/**
 * Obsidian Sync's status events, if the core Sync plugin is on. Private API: every step is
 * checked, and any surprise means no hook (the vault events and the re-check still work).
 */
function syncEmitter(app: App): Emitter | null {
	try {
		const ip = (app as unknown as { internalPlugins?: { getEnabledPluginById?: (id: string) => unknown } }).internalPlugins;
		const inst = ip?.getEnabledPluginById?.("sync") as Partial<Emitter> | null | undefined;
		return inst && typeof inst.on === "function" && typeof inst.offref === "function" ? (inst as Emitter) : null;
	} catch {
		return null;
	}
}

export class ObsidianHost implements Host<TFile> {
	timers: Timers = {
		setTimeout: (fn, ms) => window.setTimeout(fn, ms),
		clearTimeout: (id) => window.clearTimeout(id),
		setInterval: (fn, ms) => window.setInterval(fn, ms),
		clearInterval: (id) => window.clearInterval(id),
	};

	private leaf: WorkspaceLeaf | null = null;
	/** The leaf showing the server's copy, while one is. */
	private previewLeaf: WorkspaceLeaf | null = null;
	private previewing: Promise<void> = Promise.resolve();

	/**
	 * `onSync` hears each Obsidian Sync status change during a wait, for the timing command.
	 * `fastPull` gives the fast-pull client when one is set up; `onNudge` asks Sync to try now.
	 */
	constructor(
		private app: App,
		private onSync?: () => void,
		private fastPull: () => FastPull | null = () => null,
		private onNudge?: () => void,
	) {}

	nudge(): void {
		this.onNudge?.();
	}

	latest(target: Target, have?: string, onEnd?: (drop: () => void) => void): Promise<FetchResult> {
		const fp = this.fastPull();
		return fp ? fp.fetch(target.linkpath, have, onEnd) : Promise.resolve(null);
	}

	async fingerprint(file: TFile): Promise<{ sha256: string; mtimeMs: number }> {
		return { sha256: await sha256Hex(await this.app.vault.read(file)), mtimeMs: file.stat.mtime };
	}

	watchModify(file: TFile, changed: () => void): () => void {
		const { vault } = this.app;
		const ref = vault.on("modify", (f) => {
			if (f.path === file.path) changed();
		});
		return () => vault.offref(ref);
	}

	preview(latest: Latest, subpath: string, pane: PaneMode, stale: boolean): Promise<void> {
		const run = async () => {
			const leaf = stale && this.leaf ? this.leaf : this.app.workspace.getLeaf(paneArg(pane));
			// No path in the state: a path alone marks a restored preview, which opens the note itself.
			await leaf.setViewState({ type: PREVIEW_VIEW, active: true, state: {} });
			const view = leaf.view;
			if (!(view instanceof PreviewView)) return;
			this.previewLeaf = leaf;
			this.leaf = leaf;
			await view.show({ latest, subpath, stale });
		};
		this.previewing = this.previewing.then(run, run);
		return this.previewing;
	}

	resolve(target: Target): TFile | null {
		const { vault, metadataCache } = this.app;
		for (const p of candidatePaths(target.linkpath)) {
			const f = vault.getFileByPath(normalizePath(p));
			if (f) return f;
		}
		return metadataCache.getFirstLinkpathDest(target.linkpath, "");
	}

	watch(changed: (path: string | null) => void): () => void {
		const { vault, metadataCache } = this.app;
		const onFile = (f: TAbstractFile) => changed(f.path);
		const refs: [Emitter, EventRef][] = [
			[vault, vault.on("create", onFile)],
			[vault, vault.on("rename", onFile)],
			[metadataCache, metadataCache.on("resolved", () => changed(null))],
		] as [Emitter, EventRef][];
		const sync = syncEmitter(this.app);
		if (sync)
			refs.push([
				sync,
				sync.on("status-change", () => {
					this.onSync?.();
					changed(null);
				}),
			]);
		return () => {
			for (const [em, ref] of refs.splice(0)) em.offref(ref);
		};
	}

	indexed(file: TFile): boolean {
		return this.app.metadataCache.getFileCache(file) !== null;
	}

	watchIndex(file: TFile, done: () => void): () => void {
		const mc = this.app.metadataCache;
		const ref = mc.on("changed", (f) => {
			if (f.path === file.path) done();
		});
		return () => mc.offref(ref);
	}

	/**
	 * Opens the file already resolved. Not openLinkText: right after a sync tool writes a file,
	 * the link index can lag the vault, and openLinkText then creates an empty duplicate note.
	 */
	/** True while this leaf shows the server's copy for the current wait. */
	showsPreview(leaf: WorkspaceLeaf): boolean {
		return this.previewLeaf === leaf;
	}

	async open(file: TFile, subpath: string, pane: PaneMode): Promise<void> {
		// A preview still rendering finishes first, so the note always lands on top of it, never under.
		await this.previewing.catch(() => undefined);
		const pv = this.previewLeaf;
		this.previewLeaf = null;
		const onPreview = pv && pv.view instanceof PreviewView && normalizePath(pv.view.path ?? "") === file.path;
		const leaf = onPreview ? pv : this.app.workspace.getLeaf(paneArg(pane));
		this.leaf = leaf;
		await leaf.openFile(file, subpath ? { active: true, eState: { subpath } } : { active: true });
	}

	/** The jump after a late index: only if the leaf it opened in still shows that file. */
	reveal(file: TFile, subpath: string): void {
		const leaf = this.leaf;
		const shown = (leaf?.view as { file?: TFile | null } | undefined)?.file;
		if (leaf && shown?.path === file.path) leaf.setEphemeralState({ subpath });
	}

	async create(target: Target): Promise<TFile> {
		const { vault } = this.app;
		const path = normalizePath(candidatePaths(target.linkpath).slice(-1)[0]);
		const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
		if (dir && !vault.getAbstractFileByPath(dir)) await vault.createFolder(dir);
		return vault.create(path, "");
	}

	notify(message: string, duration: number, onClick?: () => void): NoticeHandle {
		const n = new Notice(message, duration);
		if (onClick) n.containerEl.addEventListener("click", onClick, { once: true });
		return { hide: () => n.hide() };
	}
}

/** Pane argument for openLinkText. Mobile has no windows, so "window" falls back to a tab there. */
export function paneArg(pane: PaneMode): PaneType | false {
	if (pane === "current") return false;
	if (pane === "window" && Platform.isMobile) return "tab";
	return pane;
}
