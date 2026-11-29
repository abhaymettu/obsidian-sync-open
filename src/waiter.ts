import { formatSeconds, labelOf, mayMatch, type PaneMode, type Request, type Target } from "./target";

/** A notice the waiter can take down. */
export interface NoticeHandle {
	hide(): void;
}

export interface Timers {
	setTimeout(fn: () => void, ms: number): number;
	clearTimeout(id: number): void;
	setInterval(fn: () => void, ms: number): number;
	clearInterval(id: number): void;
}

/** What the waiter needs from the app. src/host.ts implements it with the Obsidian API. */
export interface Host<F> {
	/** The file the link names, if it is in the vault now. */
	resolve(target: Target): F | null;
	/** Call back with a path when a file appears or moves, or null when the vault may have changed in bulk. Returns the unsubscribe. */
	watch(changed: (path: string | null) => void): () => void;
	/** Whether the file's headings and blocks are indexed. */
	indexed(file: F): boolean;
	/** Call back once the file has been indexed. Returns the unsubscribe. */
	watchIndex(file: F, done: () => void): () => void;
	open(file: F, subpath: string, pane: PaneMode): Promise<void>;
	/** Move the view to the subpath, if the file just opened is still the one on screen. */
	reveal(file: F, subpath: string): void;
	create(target: Target): Promise<F>;
	/** Show a notice. Duration 0 keeps it up until hidden. `onClick` runs when it is clicked. */
	notify(message: string, duration: number, onClick?: () => void): NoticeHandle;
	timers: Timers;
}

export type Outcome = "opened" | "arrived" | "created" | "timeout" | "cancelled" | "superseded" | "failed";

/** The steps of one link, for the timing command. */
export type Step = "waiting" | "found" | "indexed" | "opened" | "revealed";

export interface WaiterOptions {
	/** Backstop re-check while waiting, for sync tools that write without a vault event. Ramps up to it from RAMP_MS. */
	recheckMs: number;
	/** How long, from arrival, to wait for a new file's headings before giving up on the jump to its #subpath. */
	indexWaitMs: number;
	/** How long to hold the open for the headings before opening at the top and jumping once they are indexed. */
	indexGraceMs?: number;
	showWaiting: boolean;
	onStep?: (step: Step) => void;
}

/** First re-checks come fast: the cost is one map lookup each, and a missed event then costs 150 ms, not 1 s. */
export const RAMP_MS: readonly number[] = [150, 300, 500];
export const INDEX_GRACE_MS = 250;

interface Pending {
	label: string;
	disposers: (() => void)[];
	notice: NoticeHandle | null;
	settle: (o: Outcome) => void;
	found: boolean;
}

/** Opens one link at a time, waiting for its file to arrive if it is not in the vault yet. */
export class Waiter<F> {
	private pending: Pending | null = null;

	constructor(
		private host: Host<F>,
		private options: WaiterOptions,
	) {}

	get waiting(): boolean {
		return this.pending !== null;
	}

	get waitingFor(): string | null {
		return this.pending?.label ?? null;
	}

	setOptions(options: Partial<WaiterOptions>): void {
		this.options = { ...this.options, ...options };
	}

	/** Open the link's file now, or once it arrives. A newer request replaces an older one. */
	request(req: Request): Promise<Outcome> {
		this.stop("superseded");
		const { host } = this;
		const label = labelOf(req.target);
		const now = host.resolve(req.target);
		return new Promise<Outcome>((resolve) => {
			const p: Pending = { label, disposers: [], notice: null, settle: resolve, found: false };
			this.pending = p;
			if (now) {
				p.found = true;
				void this.finish(p, now, req, "opened");
				return;
			}
			const check = () => {
				if (this.pending !== p || p.found) return;
				const f = host.resolve(req.target);
				if (f) void this.finish(p, f, req, "arrived");
			};
			p.disposers.push(host.watch((path) => (path === null || mayMatch(req.target.linkpath, path)) && check()));
			let tick = 0;
			let next = 0;
			const schedule = () => {
				next = host.timers.setTimeout(() => {
					check();
					if (this.pending === p && !p.found) schedule();
				}, RAMP_MS[tick++] ?? this.options.recheckMs);
			};
			schedule();
			p.disposers.push(() => host.timers.clearTimeout(next));
			const to = host.timers.setTimeout(() => void this.expire(p, req), req.timeoutMs);
			p.disposers.push(() => host.timers.clearTimeout(to));
			this.options.onStep?.("waiting");
			if (this.options.showWaiting) p.notice = host.notify(`Waiting for sync: ${label}`, 0, () => {
				// Only this wait's notice ends this wait: a fading notice from an older one does nothing.
				if (this.pending === p) this.stop("cancelled");
			});
		});
	}

	/** Stop the current wait, if any. */
	stop(outcome: Outcome = "cancelled"): boolean {
		const p = this.pending;
		if (!p) return false;
		this.end(p, outcome);
		return true;
	}

	private end(p: Pending, outcome: Outcome): void {
		if (this.pending === p) this.pending = null;
		for (const d of p.disposers.splice(0)) d();
		p.notice?.hide();
		p.notice = null;
		p.settle(outcome);
	}

	private async finish(p: Pending, file: F, req: Request, outcome: Outcome): Promise<void> {
		p.found = true;
		this.options.onStep?.("found");
		for (const d of p.disposers.splice(0)) d();
		const { subpath } = req.target;
		// A new note's headings are indexed a moment after it lands. Hold the open briefly so it lands at
		// the heading in one move; past the grace, open now and jump once the headings are in.
		const grace = Math.min(this.options.indexGraceMs ?? INDEX_GRACE_MS, this.options.indexWaitMs);
		const late = subpath && !this.host.indexed(file) && !(await this.indexed(p, file, grace));
		if (this.pending !== p) return;
		try {
			await this.host.open(file, subpath, req.pane);
		} catch (e) {
			if (this.pending !== p) return;
			this.host.notify(`Could not open ${p.label}: ${e instanceof Error ? e.message : String(e)}`, 8000);
			this.end(p, "failed");
			return;
		}
		if (this.pending !== p) return;
		this.options.onStep?.("opened");
		if (late) {
			p.notice?.hide();
			p.notice = null;
			if (await this.indexed(p, file, this.options.indexWaitMs - grace)) {
				if (this.pending !== p) return;
				this.host.reveal(file, subpath);
				this.options.onStep?.("revealed");
			}
		}
		if (this.pending === p) this.end(p, outcome);
	}

	/** Resolves true once the file is indexed, false after `ms` or when the wait ends. */
	private indexed(p: Pending, file: F, ms: number): Promise<boolean> {
		const { host } = this;
		return new Promise((resolve) => {
			const done = (ok: boolean) => {
				off();
				host.timers.clearTimeout(to);
				p.disposers = p.disposers.filter((d) => d !== cancel);
				resolve(ok);
			};
			const cancel = () => done(false);
			const off = host.watchIndex(file, () => {
				this.options.onStep?.("indexed");
				done(true);
			});
			const to = host.timers.setTimeout(cancel, ms);
			p.disposers.push(cancel);
		});
	}

	private async expire(p: Pending, req: Request): Promise<void> {
		if (this.pending !== p || p.found) return;
		if (!req.create) {
			this.host.notify(`Still not synced after ${formatSeconds(req.timeoutMs)}: ${p.label}`, 8000);
			this.end(p, "timeout");
			return;
		}
		p.found = true;
		for (const d of p.disposers.splice(0)) d();
		let file: F;
		try {
			file = this.host.resolve(req.target) ?? (await this.host.create(req.target));
		} catch (e) {
			if (this.pending !== p) return;
			this.host.notify(`Could not create ${p.label}: ${e instanceof Error ? e.message : String(e)}`, 8000);
			this.end(p, "failed");
			return;
		}
		if (this.pending !== p) return;
		await this.finish(p, file, req, "created");
	}
}
