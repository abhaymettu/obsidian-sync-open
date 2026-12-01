import { Notice, Platform, normalizePath, type App, type EventRef, type PaneType, type TAbstractFile, type TFile, type WorkspaceLeaf } from "obsidian";
import { sha256Hex, type FastPull, type FetchResult, type Latest } from "./fastpull";
import { painted, restoreScroll } from "./anchor";
import { PREVIEW_VIEW, PreviewView } from "./preview";
import { aligns, openState, type Capture } from "./swap";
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
	/** The last open lined the note up with the copy it replaced. */
	private aligned = false;

	/**
	 * `onSync` hears each Obsidian Sync status change during a wait, for the timing command.
	 * `fastPull` gives the fast-pull client when one is set up; `onNudge` asks Sync to try now.
	 */
	constructor(
		private app: App,
		private onSync?: () => void,
		private fastPull: () => FastPull | null = () => null,
		private onNudge?: () => void,
		/** Moves the note to where the person was reading the copy, once it has opened. */
		private restore: (leaf: WorkspaceLeaf, cap: Capture, ready: () => void) => unknown = (leaf, cap, ready) => restoreScroll(leaf.view, cap, ready),
	) {}

	/**
	 * Resolves once the copy on screen is not touched or scrolled. A copy still mounting finishes
	 * first, so a file that lands mid-mount still waits on its gate. `onEnd` gets the drop for both steps.
	 */
	idle(onEnd?: (drop: () => void) => void): Promise<void> {
		return new Promise((resolve) => {
			let dropped = false;
			let inner: (() => void) | null = null;
			onEnd?.(() => {
				dropped = true;
				inner?.();
				resolve();
			});
			void this.previewing
				.catch(() => undefined)
				.then(() => {
					if (dropped) return;
					const v = this.previewLeaf?.view;
					if (!(v instanceof PreviewView)) return resolve();
					void v.gate.whenIdle((d) => (inner = d)).then(resolve);
				});
		});
	}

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
		// Where the person is reading the copy: the note opens there, not back at the heading or the top.
		const cap = onPreview ? (pv.view as PreviewView).capture() : null;
		const eState = openState(subpath, cap);
		// The copy stays on screen, still, until the note under it is drawn and lined up: no empty frames.
		const lift = onPreview ? (pv.view as PreviewView).cover() : null;
		try {
			await leaf.openFile(file, eState ? { active: true, eState } : { active: true });
			// Line the note up with the copy: where the person scrolled, or the heading where the copy showed it.
			// An unscrolled copy with no heading sits at the top, as the note does.
			this.aligned = false;
			// The note counts as opened once it is lined up (or the line-up ends); the line-up keeps
			// settling behind it, so the timeline does not count that settling as opening.
			if (cap && aligns(cap)) {
				let shown: () => void = () => undefined;
				const lined = new Promise<null>((r) => (shown = () => r(null)));
				const run = Promise.resolve(
					this.restore(leaf, cap, () => {
						lift?.();
						shown();
					}),
				).catch(() => null);
				const out = await Promise.race([run.then((e) => ({ e })), lined]);
				this.aligned = out ? out.e !== null : true;
				// A failed line-up (null) leaves the late-index jump to the heading free to run.
				if (!out) void run.then((e) => e === null && (this.aligned = false));
			} else if (lift) await painted(leaf.view);
		} finally {
			lift?.();
		}
	}

	/**
	 * The jump after a late index: only if the leaf it opened in still shows that file, and not when
	 * the note was lined up with the copy on screen, which already shows the person where they are.
	 */
	reveal(file: TFile, subpath: string): void {
		if (this.aligned) return;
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
