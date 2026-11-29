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
	open(f: FakeFile, subpath: string, pane: PaneMode): Promise<void> {
		this.opened.push({ path: f.path, subpath, pane, indexed: this.indexedPaths.has(f.path) });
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
