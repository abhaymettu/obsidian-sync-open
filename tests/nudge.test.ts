import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NUDGE_MIN_GAP_MS, SyncNudger } from "../src/nudge";

/** A reconnect backoff with the behaviour observed in Obsidian Sync: success() sets the next try to now; ready means past it. */
class Backoff {
	count = 0;
	nextTs = Date.now();
	success(): void {
		this.count = 0;
		this.nextTs = Date.now();
	}
	fail(): void {
		this.count++;
		this.nextTs = Date.now() + 5000 * 2 ** (this.count - 1);
	}
	isReady(): boolean {
		return Date.now() > this.nextTs;
	}
}

const appWith = (sync: unknown) => ({ internalPlugins: { getEnabledPluginById: (id: string) => (id === "sync" ? sync : null) } });

describe("SyncNudger", () => {
	let t = 0;
	const now = () => t;
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
		t = 10_000;
	});
	afterEach(() => vi.useRealTimers());

	it.each([
		["no internalPlugins", {}],
		["Sync off", appWith(null)],
		["Sync without requestSync", appWith({ backoff: new Backoff() })],
		["a throwing lookup", { internalPlugins: { getEnabledPluginById: () => { throw new Error("x"); } } }],
	])("does nothing with %s", (_name, app) => {
		expect(new SyncNudger(app, now).nudge()).toBe("no sync");
	});

	it("clears a backoff that holds a reconnect back, so the requested sync can connect at once", () => {
		const backoff = new Backoff();
		backoff.fail();
		backoff.fail();
		backoff.fail();
		let readyWhenAsked: boolean | null = null;
		const sync = { backoff, requestSync: () => (readyWhenAsked = backoff.isReady()) };
		expect(new SyncNudger(appWith(sync), now).nudge()).toBe("nudged");
		// In the same millisecond: success() alone would leave isReady() false.
		expect(readyWhenAsked).toBe(true);
		expect(backoff.count).toBe(0);
	});

	it("leaves a ready backoff alone and still asks for a sync", () => {
		const backoff = new Backoff();
		vi.setSystemTime(1_000_100);
		const success = vi.spyOn(backoff, "success");
		const requestSync = vi.fn();
		expect(new SyncNudger(appWith({ backoff, requestSync }), now).nudge()).toBe("nudged");
		expect(success).not.toHaveBeenCalled();
		expect(requestSync).toHaveBeenCalledOnce();
	});

	it("asks at most once per gap", () => {
		const requestSync = vi.fn();
		const n = new SyncNudger(appWith({ requestSync }), now);
		expect(n.nudge()).toBe("nudged");
		t += NUDGE_MIN_GAP_MS - 1;
		expect(n.nudge()).toBe("throttled");
		t += 1;
		expect(n.nudge()).toBe("nudged");
		expect(requestSync).toHaveBeenCalledTimes(2);
	});

	it("survives a requestSync that throws or rejects, and a backoff of another shape", async () => {
		expect(new SyncNudger(appWith({ requestSync: () => { throw new Error("x"); } }), now).nudge()).toBe("no sync");
		const rejecting = { backoff: { success: 1 }, requestSync: () => Promise.reject(new Error("offline")) };
		expect(new SyncNudger(appWith(rejecting), now).nudge()).toBe("nudged");
		await vi.advanceTimersByTimeAsync(0);
	});
});
