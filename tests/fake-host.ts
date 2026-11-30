import type { FetchResult, Latest } from "../src/fastpull";
import { parseTarget, type PaneMode, type Request, type Target } from "../src/target";
import type { Host, NoticeHandle } from "../src/waiter";

export interface FakeFile {
	path: string;
}

/** An in-memory vault and workspace that records what the waiter does. */
export class FakeHost implements Host<FakeFile> {
	files = new Set<string>();
	indexedPaths = new Set<string>();
	watchers = new Set<(p: string | null) => void>();
	indexWatchers = new Map<string, Set<() => void>>();
	opened: { path: string; subpath: string; pane: PaneMode; indexed: boolean }[] = [];
	created: string[] = [];
	revealed: { path: string; subpath: string }[] = [];
	notices: { message: string; duration: number; hidden: boolean; click?: () => void }[] = [];
	timers = {
		setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number,
		clearTimeout: (id: number) => clearTimeout(id),
		setInterval: (fn: () => void, ms: number) => setInterval(fn, ms) as unknown as number,
		clearInterval: (id: number) => clearInterval(id),
	};

	resolve(t: Target): FakeFile | null {
		const want = t.linkpath.toLowerCase();
		for (const p of this.files) {
			const l = p.toLowerCase();
			if (l === want || l === `${want}.md`) return { path: p };
		}
		// Name-only links resolve by file name, as wikilinks do.
		if (!want.includes("/")) for (const p of this.files) if (p.toLowerCase().endsWith(`/${want}.md`)) return { path: p };
		return null;
	}
	watch(cb: (p: string | null) => void): () => void {
		this.watchers.add(cb);
		return () => this.watchers.delete(cb);
	}
	indexed(f: FakeFile): boolean {
		return this.indexedPaths.has(f.path);
	}
	watchIndex(f: FakeFile, done: () => void): () => void {
		const s = this.indexWatchers.get(f.path) ?? new Set();
		s.add(done);
		this.indexWatchers.set(f.path, s);
		return () => s.delete(done);
	}
	/** Runs inside open(), for things that happen while a note opens. */
	onOpen: ((f: FakeFile) => void) | null = null;
	open(f: FakeFile, subpath: string, pane: PaneMode): Promise<void> {
		this.opened.push({ path: f.path, subpath, pane, indexed: this.indexedPaths.has(f.path) });
		this.onOpen?.(f);
		return Promise.resolve();
	}
	reveal(f: FakeFile, subpath: string): void {
		this.revealed.push({ path: f.path, subpath });
	}
	create(t: Target): Promise<FakeFile> {
		const p = /\.md$/.test(t.linkpath) ? t.linkpath : `${t.linkpath}.md`;
		this.files.add(p);
		this.created.push(p);
		return Promise.resolve({ path: p });
	}
	notify(message: string, duration: number, click?: () => void): NoticeHandle {
		const n = { message, duration, hidden: false, click };
		this.notices.push(n);
		return { hide: () => (n.hidden = true) };
	}

	/** Sync delivers a file: it lands on disk and the vault fires create. */
	arrive(path: string, { indexed = true } = {}): void {
		this.files.add(path);
		if (indexed) this.indexedPaths.add(path);
		for (const w of [...this.watchers]) w(path);
	}
	/** A sync tool renames its temp file into place. */
	rename(from: string, to: string): void {
		this.files.delete(from);
		this.files.add(to);
		this.indexedPaths.add(to);
		for (const w of [...this.watchers]) w(to);
	}
	/** The metadata cache finishes indexing a file. */
	index(path: string): void {
		this.indexedPaths.add(path);
		for (const d of [...(this.indexWatchers.get(path) ?? [])]) d();
	}
	listeners(): number {
		let n = this.watchers.size;
		for (const s of this.indexWatchers.values()) n += s.size;
		return n;
	}
	visibleNotices(): string[] {
		return this.notices.filter((n) => !n.hidden && n.duration === 0).map((n) => n.message);
	}
}

export function req(file: string, extra: Partial<Request> = {}): Request {
	return { target: parseTarget(file), timeoutMs: 20000, pane: "current", create: false, ...extra };
}

/** A FakeHost with a fast-pull server, a sync tool to nudge, and file contents to fingerprint. */
export class FastFakeHost extends FakeHost {
	/** What the server answers, and after how long. */
	server: { result: FetchResult; afterMs: number } = { result: null, afterMs: 100 };
	asked: { linkpath: string; have?: string }[] = [];
	local = new Map<string, { sha256: string; mtimeMs: number }>();
	previews: { path: string; subpath: string; stale: boolean }[] = [];
	nudges = 0;
	modifyWatchers = new Map<string, Set<() => void>>();
	/** While set, the preview is being touched or scrolled: the swap waits for it to open. */
	idleGate: Promise<void> | null = null;
	idles = 0;

	idle(onEnd?: (drop: () => void) => void): Promise<void> {
		this.idles++;
		const gate = this.idleGate;
		if (!gate) return Promise.resolve();
		return new Promise((r) => {
			void gate.then(r);
			onEnd?.(r);
		});
	}
	nudge(): void {
		this.nudges++;
	}
	latest(t: { linkpath: string }, have?: string, onEnd?: (drop: () => void) => void): Promise<FetchResult> {
		this.asked.push({ linkpath: t.linkpath, have });
		const { result, afterMs } = this.server;
		return new Promise((r) => {
			const id = this.timers.setTimeout(() => r(result), afterMs);
			onEnd?.(() => {
				this.timers.clearTimeout(id);
				r(null);
			});
		});
	}
	/** While set, fingerprint reads what is on disk at the call and answers once the gate opens. */
	fpGate: Promise<void> | null = null;
	fingerprint(f: FakeFile): Promise<{ sha256: string; mtimeMs: number }> {
		const fp = this.local.get(f.path) ?? { sha256: "none", mtimeMs: 0 };
		const gate = this.fpGate;
		return gate ? gate.then(() => fp) : Promise.resolve(fp);
	}
	preview(latest: Latest, subpath: string, _pane: PaneMode, stale: boolean): Promise<void> {
		this.previews.push({ path: latest.path, subpath, stale });
		return Promise.resolve();
	}
	watchModify(f: FakeFile, changed: () => void): () => void {
		const s = this.modifyWatchers.get(f.path) ?? new Set();
		s.add(changed);
		this.modifyWatchers.set(f.path, s);
		return () => s.delete(changed);
	}
	/** Sync writes new content into a file already here. */
	modify(path: string, fp: { sha256: string; mtimeMs: number }): void {
		this.local.set(path, fp);
		for (const w of [...(this.modifyWatchers.get(path) ?? [])]) w();
	}
	listeners(): number {
		let n = super.listeners();
		for (const s of this.modifyWatchers.values()) n += s.size;
		return n;
	}
}
