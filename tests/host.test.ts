import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { Events, Platform } from "./obsidian-stub";
import { ObsidianHost, paneArg } from "../src/host";
import { PREVIEW_VIEW, PreviewView } from "../src/preview";
import { parseTarget } from "../src/target";

const stubEvents = (o: unknown) => o as Events;

function fakeApp(opts: { files?: string[]; sync?: unknown; linkDest?: string | null } = {}) {
	const vault = Object.assign(new Events(), {
		files: new Set(opts.files ?? []),
		getFileByPath(p: string) {
			return this.files.has(p) ? { path: p } : null;
		},
	});
	const metadataCache = Object.assign(new Events(), {
		getFirstLinkpathDest: (lp: string) => (opts.linkDest ? { path: opts.linkDest, lp } : null),
		getFileCache: () => null,
	});
	const internalPlugins = opts.sync === undefined ? undefined : { getEnabledPluginById: (id: string) => (id === "sync" ? opts.sync : null) };
	return { app: { vault, metadataCache, internalPlugins } as unknown as App, vault, metadataCache };
}

describe("ObsidianHost.resolve", () => {
	it("prefers the exact path, then path.md, then link resolution", () => {
		const { app } = fakeApp({ files: ["A/N.md"], linkDest: "Elsewhere/N.md" });
		const h = new ObsidianHost(app);
		expect(h.resolve(parseTarget("A/N"))?.path).toBe("A/N.md");
		expect(h.resolve(parseTarget("N"))?.path).toBe("Elsewhere/N.md");
		expect(new ObsidianHost(fakeApp().app).resolve(parseTarget("N"))).toBe(null);
	});
});

describe("ObsidianHost.watch", () => {
	it("hears create, rename and a finished index pass, and removes every ref", () => {
		const sync = new Events();
		const { app, vault, metadataCache } = fakeApp({ sync });
		const heard: (string | null)[] = [];
		const off = new ObsidianHost(app).watch((p) => heard.push(p));
		expect(stubEvents(vault).refs.size).toBe(2);
		expect(stubEvents(metadataCache).refs.size).toBe(1);
		expect(sync.refs.size).toBe(1);
		vault.trigger("create", { path: "A.md" });
		vault.trigger("rename", { path: "B.md" }, "tmp");
		metadataCache.trigger("resolved");
		sync.trigger("status-change");
		expect(heard).toEqual(["A.md", "B.md", null, null]);
		off();
		off();
		expect(stubEvents(vault).refs.size + stubEvents(metadataCache).refs.size + sync.refs.size).toBe(0);
	});

	it("works without Obsidian Sync, and with a Sync object of an unknown shape", () => {
		for (const sync of [undefined, null, {}, { on: 1 }, { on: () => ({}) }]) {
			const { app, vault } = fakeApp({ sync });
			const off = new ObsidianHost(app).watch(() => undefined);
			expect(stubEvents(vault).refs.size).toBe(2);
			off();
			expect(stubEvents(vault).refs.size).toBe(0);
		}
		const throwing = { vault: new Events(), metadataCache: new Events(), get internalPlugins(): never { throw new Error("private API moved"); } };
		const off = new ObsidianHost(throwing as unknown as App).watch(() => undefined);
		off();
		expect(throwing.vault.refs.size).toBe(0);
	});
});

describe("ObsidianHost.watchIndex", () => {
	it("calls back for its own file only and unsubscribes", () => {
		const { app, metadataCache } = fakeApp();
		let n = 0;
		const off = new ObsidianHost(app).watchIndex({ path: "A.md" } as never, () => n++);
		metadataCache.trigger("changed", { path: "B.md" });
		metadataCache.trigger("changed", { path: "A.md" });
		expect(n).toBe(1);
		off();
		expect(stubEvents(metadataCache).refs.size).toBe(0);
	});
});

describe("paneArg", () => {
	it("maps panes, with no windows on mobile", () => {
		expect(paneArg("current")).toBe(false);
		expect(paneArg("tab")).toBe("tab");
		expect(paneArg("window")).toBe("window");
		Platform.isMobile = true;
		expect(paneArg("window")).toBe("tab");
		Platform.isMobile = false;
	});
});

describe("ObsidianHost.open", () => {
	it("opens the resolved file itself, never by link text (which can create an empty note)", async () => {
		const calls: unknown[] = [];
		const leaf = { openFile: (f: unknown, s: unknown) => (calls.push(["openFile", f, s]), Promise.resolve()) };
		const workspace = {
			getLeaf: (p: unknown) => (calls.push(["getLeaf", p]), leaf),
			openLinkText: () => Promise.reject(new Error("openLinkText creates a note when its link index lags")),
		};
		const app = { workspace } as unknown as App;
		const file = { path: "Daily/Second.md" };
		await new ObsidianHost(app).open(file as never, "", "current");
		await new ObsidianHost(app).open(file as never, "#Today", "tab");
		expect(calls).toEqual([
			["getLeaf", false],
			["openFile", file, { active: true }],
			["getLeaf", "tab"],
			["openFile", file, { active: true, eState: { subpath: "#Today" } }],
		]);
	});
});

describe("ObsidianHost.reveal", () => {
	it("jumps in the leaf it opened, and only while that leaf still shows the file", async () => {
		const states: unknown[] = [];
		const leaf = {
			view: { file: null as unknown },
			openFile(f: unknown) {
				this.view.file = f;
				return Promise.resolve();
			},
			setEphemeralState: (s: unknown) => states.push(s),
		};
		const app = { workspace: { getLeaf: () => leaf } } as unknown as App;
		const host = new ObsidianHost(app);
		const file = { path: "Daily/Brief.md" };
		host.reveal(file as never, "#Today");
		expect(states).toEqual([]);
		await host.open(file as never, "#Today", "current");
		host.reveal(file as never, "#Today");
		expect(states).toEqual([{ subpath: "#Today" }]);
		leaf.view.file = { path: "Other.md" };
		host.reveal(file as never, "#Today");
		expect(states).toEqual([{ subpath: "#Today" }]);
	});
});

describe("ObsidianHost sync timing", () => {
	it("reports each Sync status change while a wait listens", () => {
		const sync = new Events();
		const { app } = fakeApp({ sync });
		let n = 0;
		const off = new ObsidianHost(app, () => n++).watch(() => undefined);
		sync.trigger("status-change");
		sync.trigger("status-change");
		off();
		sync.trigger("status-change");
		expect(n).toBe(2);
	});
});

describe("ObsidianHost.preview", () => {
	/** A leaf that does what Obsidian's setViewState does: makes the view, then hands it the state. */
	function previewApp() {
		const opened: string[] = [];
		const shown: string[] = [];
		const leaf = {
			view: null as PreviewView | null,
			async setViewState(vs: { type: string; state?: unknown }) {
				const view = new PreviewView(leaf as never);
				view.onOpenLocal = (p) => opened.push(p);
				view.show = (st) => {
					shown.push(st.latest.path);
					return Promise.resolve();
				};
				leaf.view = view;
				await view.setState(vs.state ?? {}, { history: false });
			},
		};
		const { app } = fakeApp();
		(app as unknown as { workspace: unknown }).workspace = { getLeaf: () => leaf };
		return { app, opened, shown, leaf };
	}
	const latest = { path: "Daily/Brief.md", content: "# Brief\n", sha256: "a".repeat(64), mtimeMs: 2 };

	it("shows the server copy and does not take the restore path", async () => {
		const { app, opened, shown } = previewApp();
		await new ObsidianHost(app).preview(latest, "", "current", false);
		expect(shown).toEqual(["Daily/Brief.md"]);
		expect(opened).toEqual([]);
	});

	it("knows which leaf shows the copy the wait is on, so a restored preview elsewhere leaves the wait alone", async () => {
		const { app, leaf } = previewApp();
		const host = new ObsidianHost(app);
		expect(host.showsPreview(leaf as never)).toBe(false);
		await host.preview(latest, "", "current", false);
		expect(host.showsPreview(leaf as never)).toBe(true);
		expect(host.showsPreview({} as never)).toBe(false);
	});

	it("a restored preview, which has only the path, opens the note itself", async () => {
		const { opened, leaf } = previewApp();
		await leaf.setViewState({ type: PREVIEW_VIEW, state: { path: "Daily/Brief.md" } });
		expect(opened).toEqual(["Daily/Brief.md"]);
	});
});

describe("ObsidianHost.open from a preview", () => {
	/** A leaf showing the server's copy, scrolled or not, that becomes the note on openFile. */
	function scrolledPreview(cap: { line: number | null; key: string; offset: number; scrolled: boolean; atSubpath: boolean } | null) {
		const calls: unknown[] = [];
		const restored: unknown[] = [];
		const leaf = {
			view: null as unknown,
			async setViewState() {
				const view = new PreviewView(leaf as never);
				view.show = () => Promise.resolve();
				view.capture = () => cap;
				(view as unknown as { state: unknown }).state = { latest: { path: "Daily/Brief.md" } };
				leaf.view = view;
				await view.setState({}, { history: false });
			},
			openFile(f: unknown, s: unknown) {
				calls.push(s);
				leaf.view = { file: f, restoreFrom: (c: unknown) => restored.push(c) };
				return Promise.resolve();
			},
		};
		const { app } = fakeApp();
		(app as unknown as { workspace: unknown }).workspace = { getLeaf: () => leaf };
		return { app, calls, restored };
	}
	const latest = { path: "Daily/Brief.md", content: "# Brief\n", sha256: "a".repeat(64), mtimeMs: 2 };
	const file = { path: "Daily/Brief.md" };

	it("opens the note where the person scrolled the copy to, not at the link's heading or the top", async () => {
		const cap = { line: 42, key: "measured", offset: 120, scrolled: true, atSubpath: false };
		const { app, calls } = scrolledPreview(cap);
		const host = new ObsidianHost(app, undefined, undefined, undefined, (_leaf, c) => restoredBy.push(c));
		const restoredBy: unknown[] = [];
		await host.preview(latest, "#Today", "current", false);
		await host.open(file as never, "#Today", "current");
		expect(calls).toEqual([{ active: true, eState: { scroll: 42 } }]);
		expect(restoredBy).toEqual([cap]);
	});

	it("opens at the link's heading when the copy was not scrolled, and lines it up where the copy showed it", async () => {
		const cap = { line: 3, key: "today", offset: 0, scrolled: false, atSubpath: true };
		const { app, calls } = scrolledPreview(cap);
		const restoredBy: unknown[] = [];
		const host = new ObsidianHost(app, undefined, undefined, undefined, (_leaf, c) => restoredBy.push(c));
		await host.preview(latest, "#Today", "current", false);
		await host.open(file as never, "#Today", "current");
		expect(calls).toEqual([{ active: true, eState: { scroll: 3 } }]);
		expect(restoredBy).toEqual([cap]);
	});

	it("waits on the copy's gate even when asked while the copy is still mounting, and can be dropped", async () => {
		const { app } = scrolledPreview(null);
		const host = new ObsidianHost(app);
		const leaf = (app as unknown as { workspace: { getLeaf: () => { view: PreviewView | null } } }).workspace.getLeaf();
		vi.stubGlobal("window", globalThis);
		const shown = host.preview(latest, "", "current", false);
		let idled = false;
		void host.idle().then(() => (idled = true));
		while (!leaf.view) await Promise.resolve();
		leaf.view.gate.down("touch");
		await shown;
		await new Promise((r) => setTimeout(r, 20));
		expect(idled).toBe(false);
		leaf.view.gate.up("touch");
		await new Promise((r) => setTimeout(r, 0));
		expect(idled).toBe(true);
		// dropped while it waits on the gate: it ends at once and leaves no timer
		leaf.view.gate.down("touch");
		let drop: () => void = () => undefined;
		let ended = false;
		void host.idle((d) => (drop = d)).then(() => (ended = true));
		await new Promise((r) => setTimeout(r, 0));
		expect(ended).toBe(false);
		drop();
		await new Promise((r) => setTimeout(r, 0));
		expect(ended).toBe(true);
		vi.unstubAllGlobals();
	});

	it("leaves an unscrolled copy with no heading at the top: the note opens at the top too", async () => {
		const { app, calls } = scrolledPreview({ line: 9, key: "intro", offset: 300, scrolled: false, atSubpath: false });
		const restoredBy: unknown[] = [];
		const host = new ObsidianHost(app, undefined, undefined, undefined, (_leaf, c) => restoredBy.push(c));
		await host.preview(latest, "", "current", false);
		await host.open(file as never, "", "current");
		expect(calls).toEqual([{ active: true }]);
		expect(restoredBy).toEqual([]);
	});

	it("does not jump to the heading again after a late index once the note is lined up with the copy", async () => {
		const cap = { line: 42, key: "measured", offset: 120, scrolled: true, atSubpath: false };
		const { app } = scrolledPreview(cap);
		const host = new ObsidianHost(app, undefined, undefined, undefined, () => undefined);
		await host.preview(latest, "#Today", "current", false);
		await host.open(file as never, "#Today", "current");
		const leaf = (app as unknown as { workspace: { getLeaf: () => { view: unknown } } }).workspace.getLeaf();
		const states: unknown[] = [];
		(leaf as unknown as { setEphemeralState: (s: unknown) => void }).setEphemeralState = (s) => states.push(s);
		host.reveal(file as never, "#Today");
		expect(states).toEqual([]);
	});

	it("leaves a heading the copy could not find to Obsidian, and lets the late-index jump run", async () => {
		const { app, calls } = scrolledPreview({ line: 0, key: "top", offset: 40, scrolled: false, atSubpath: false });
		const host = new ObsidianHost(app, undefined, undefined, undefined, () => 0);
		await host.preview(latest, "#^block", "current", false);
		await host.open(file as never, "#^block", "current");
		expect(calls).toEqual([{ active: true, eState: { subpath: "#^block" } }]);
		const leaf = (app as unknown as { workspace: { getLeaf: () => { view: unknown } } }).workspace.getLeaf();
		const states: unknown[] = [];
		(leaf as unknown as { setEphemeralState: (s: unknown) => void }).setEphemeralState = (s) => states.push(s);
		host.reveal(file as never, "#^block");
		expect(states).toEqual([{ subpath: "#^block" }]);
	});

	it("lets the late-index jump run when lining up failed", async () => {
		const { app } = scrolledPreview({ line: 42, key: "measured", offset: 120, scrolled: true, atSubpath: false });
		const host = new ObsidianHost(app, undefined, undefined, undefined, () => null);
		await host.preview(latest, "#Today", "current", false);
		await host.open(file as never, "#Today", "current");
		const leaf = (app as unknown as { workspace: { getLeaf: () => { view: unknown } } }).workspace.getLeaf();
		const states: unknown[] = [];
		(leaf as unknown as { setEphemeralState: (s: unknown) => void }).setEphemeralState = (s) => states.push(s);
		host.reveal(file as never, "#Today");
		expect(states).toEqual([{ subpath: "#Today" }]);
	});

	it("counts the note as opened once it is lined up, while the line-up keeps settling behind it", async () => {
		const { app } = scrolledPreview({ line: 42, key: "measured", offset: 120, scrolled: true, atSubpath: false });
		let settle: (e: number | null) => void = () => undefined;
		const host = new ObsidianHost(app, undefined, undefined, undefined, (_leaf, _cap, ready) => {
			ready();
			return new Promise<number | null>((r) => (settle = r));
		});
		await host.preview(latest, "#Today", "current", false);
		let opened = false;
		void host.open(file as never, "#Today", "current").then(() => (opened = true));
		await new Promise((r) => setTimeout(r, 20));
		expect(opened).toBe(true);
		const leaf = (app as unknown as { workspace: { getLeaf: () => { view: unknown } } }).workspace.getLeaf();
		const states: unknown[] = [];
		(leaf as unknown as { setEphemeralState: (s: unknown) => void }).setEphemeralState = (s) => states.push(s);
		host.reveal(file as never, "#Today");
		expect(states).toEqual([]);
		settle(0);
	});

	it("idles at once with no copy on screen, and waits on the copy's own gate when there is one", async () => {
		const { app } = scrolledPreview(null);
		const host = new ObsidianHost(app);
		await host.idle();
		await host.preview(latest, "", "current", false);
		const leaf = (app as unknown as { workspace: { getLeaf: () => { view: PreviewView } } }).workspace.getLeaf();
		let asked = 0;
		leaf.view.gate.whenIdle = () => (asked++, Promise.resolve());
		await host.idle();
		expect(asked).toBe(1);
	});
});
