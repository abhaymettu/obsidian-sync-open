/**
 * Ask Obsidian Sync to reconnect and sync now. Pure: takes the app object, imports nothing.
 *
 * After its socket drops (an iPhone suspends the app; a laptop sleeps), Sync waits out an
 * exponential backoff (2.5 to 5 s, then 5 to 10 s, 10 to 20 s, up to 5 min) and then the next
 * periodic sync, before it reconnects: 10 to 30 s measured. A link that is waiting for a note, or
 * the app coming back to the foreground, is a person looking at the screen, so the backoff is
 * cleared and one sync requested. Private API: every step is feature-detected, any surprise is a
 * no-op, and nothing here changes what Sync downloads or uploads, only when it next tries.
 */

interface Backoff {
	success(): void;
	isReady?(): boolean;
	nextTs?: number;
}

interface SyncLike {
	backoff?: Backoff;
	requestSync?: () => unknown;
}

export type NudgeResult = "nudged" | "throttled" | "no sync";

export const NUDGE_MIN_GAP_MS = 2000;

function syncInstance(app: unknown): SyncLike | null {
	try {
		const ip = (app as { internalPlugins?: { getEnabledPluginById?: (id: string) => unknown } }).internalPlugins;
		const inst = ip?.getEnabledPluginById?.("sync");
		return typeof inst === "object" && inst !== null ? (inst) : null;
	} catch {
		return null;
	}
}

export class SyncNudger {
	private last = -Infinity;

	constructor(
		private app: unknown,
		private now: () => number,
	) {}

	nudge(): NudgeResult {
		const sync = syncInstance(this.app);
		if (!sync || typeof sync.requestSync !== "function") return "no sync";
		const t = this.now();
		if (t - this.last < NUDGE_MIN_GAP_MS) return "throttled";
		this.last = t;
		try {
			const b = sync.backoff;
			// Only clear a backoff that is holding a reconnect back; a connected Sync has nothing to clear.
			if (b && typeof b.success === "function" && (typeof b.isReady !== "function" || !b.isReady())) {
				b.success();
				// success() sets the next try to now, and isReady() wants now to be past it: in the same
				// millisecond the request below would still be told to wait.
				if (typeof b.nextTs === "number") b.nextTs = Math.min(b.nextTs, Date.now() - 1);
			}
		} catch {
			// a changed backoff shape: skip it, still ask for a sync
		}
		try {
			const r = sync.requestSync();
			if (r instanceof Promise) r.catch(() => undefined);
		} catch {
			return "no sync";
		}
		return "nudged";
	}
}
