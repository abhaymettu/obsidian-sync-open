import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Waiter, type Outcome } from "../src/waiter";
import { FakeHost, req } from "./fake-host";

let host: FakeHost;
let w: Waiter<{ path: string }>;
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
	vi.useFakeTimers();
	host = new FakeHost();
	w = new Waiter(host, { recheckMs: 1000, indexWaitMs: 3000, showWaiting: true });
});
afterEach(() => {
	vi.useRealTimers();
});

/** Nothing left behind: no vault or index listeners, no timers, no notice still up. */
function expectClean() {
	expect(host.listeners()).toBe(0);
	expect(vi.getTimerCount()).toBe(0);
	expect(host.visibleNotices()).toEqual([]);
	expect(w.waiting).toBe(false);
}

describe("note already on the device", () => {
	it("opens at once, with no notice and no wait", async () => {
		host.files.add("Daily/Brief.md");
		host.indexedPaths.add("Daily/Brief.md");
		const out = await w.request(req("Daily/Brief"));
		expect(out).toBe("opened");
		expect(host.opened).toEqual([{ path: "Daily/Brief.md", subpath: "", pane: "current", indexed: true }]);
		expect(host.notices).toEqual([]);
		expectClean();
	});

	it("takes the path with or without .md", async () => {
		host.files.add("A/Note.md");
		expect(await w.request(req("A/Note.md"))).toBe("opened");
		expect(await w.request(req("A/Note"))).toBe("opened");
		expect(host.opened.map((o) => o.path)).toEqual(["A/Note.md", "A/Note.md"]);
	});

	it("keeps a #heading and a #^block subpath", async () => {
		host.files.add("N.md");
		host.indexedPaths.add("N.md");
		await w.request(req("N#Plan"));
		await w.request(req("N#^ab12"));
		expect(host.opened.map((o) => o.subpath)).toEqual(["#Plan", "#^ab12"]);
	});
});

describe("note not synced yet", () => {
	it("waits, then opens it the moment a create event brings it", async () => {
		const p = w.request(req("Daily/Brief"));
		expect(host.visibleNotices()).toEqual(["Waiting for sync: Brief"]);
		expect(host.opened).toEqual([]);
		await vi.advanceTimersByTimeAsync(2500);
		expect(host.opened).toEqual([]);
		host.arrive("Daily/Brief.md");
		expect(await p).toBe("arrived");
		expect(host.opened.map((o) => o.path)).toEqual(["Daily/Brief.md"]);
		expectClean();
	});

	it("opens it when a sync tool renames a temp file into place", async () => {
		const p = w.request(req("Daily/Brief"));
		host.arrive("Daily/.Brief.md.tmp-81", { indexed: false });
		await flush();
		expect(host.opened).toEqual([]);
		host.rename("Daily/.Brief.md.tmp-81", "Daily/Brief.md");
		expect(await p).toBe("arrived");
		expect(host.opened.map((o) => o.path)).toEqual(["Daily/Brief.md"]);
		expectClean();
	});

	it("ignores unrelated files arriving during the wait", async () => {
		const p = w.request(req("Daily/Brief"));
		const resolve = vi.spyOn(host, "resolve");
		host.arrive("Other/Thing.md");
		host.arrive("Daily/Briefing.md");
		expect(resolve).not.toHaveBeenCalled();
		host.arrive("Daily/Brief.md");
		expect(await p).toBe("arrived");
	});

	it("re-checks fast at first: a file with no vault event opens within 150 ms", async () => {
		const p = w.request(req("Brief"));
		host.files.add("Daily/Brief.md");
		host.indexedPaths.add("Daily/Brief.md");
		await vi.advanceTimersByTimeAsync(150);
		expect(host.opened.map((o) => o.path)).toEqual(["Daily/Brief.md"]);
		expect(await p).toBe("arrived");
		expectClean();
	});

	it("re-checks at 50, 150, 300, 550, 950 and 1550 ms, then once a second", async () => {
		const spy = vi.spyOn(host, "resolve");
		const p = w.request(req("Brief"));
		const at = async (ms: number) => {
			await vi.advanceTimersByTimeAsync(ms);
			return spy.mock.calls.length;
		};
		expect(await at(0)).toBe(1);
		expect(await at(50)).toBe(2);
		expect(await at(100)).toBe(3);
		expect(await at(150)).toBe(4);
		expect(await at(250)).toBe(5);
		expect(await at(400)).toBe(6);
		expect(await at(599)).toBe(6);
		expect(await at(1)).toBe(7);
		expect(await at(999)).toBe(7);
		expect(await at(1)).toBe(8);
		w.stop();
		expect(await p).toBe("cancelled");
		expectClean();
	});

	it("finds a file that came without a vault event, on the once-a-second re-check", async () => {
		const p = w.request(req("Brief"));
		host.files.add("Daily/Brief.md");
		host.indexedPaths.add("Daily/Brief.md");
		await vi.advanceTimersByTimeAsync(1000);
		expect(await p).toBe("arrived");
		expect(host.opened.map((o) => o.path)).toEqual(["Daily/Brief.md"]);
		expectClean();
	});

	it("waits briefly for a new file's headings, then opens straight at #heading", async () => {
		const p = w.request(req("Daily/Brief#Today"));
		host.arrive("Daily/Brief.md", { indexed: false });
		await vi.advanceTimersByTimeAsync(100);
		expect(host.opened).toEqual([]);
		host.index("Daily/Brief.md");
		expect(await p).toBe("arrived");
		expect(host.opened).toEqual([{ path: "Daily/Brief.md", subpath: "#Today", pane: "current", indexed: true }]);
		expect(host.revealed).toEqual([]);
		expectClean();
	});

	it("opens the note after the grace if indexing is slow, then jumps to #heading once indexed", async () => {
		const p = w.request(req("Daily/Brief#Today"));
		host.arrive("Daily/Brief.md", { indexed: false });
		await vi.advanceTimersByTimeAsync(250);
		expect(host.opened).toEqual([{ path: "Daily/Brief.md", subpath: "#Today", pane: "current", indexed: false }]);
		expect(host.visibleNotices()).toEqual([]);
		await vi.advanceTimersByTimeAsync(900);
		host.index("Daily/Brief.md");
		expect(await p).toBe("arrived");
		expect(host.revealed).toEqual([{ path: "Daily/Brief.md", subpath: "#Today" }]);
		expectClean();
	});

	it("jumps to #heading when indexing finishes while the note is opening", async () => {
		const p = w.request(req("Daily/Brief#Today"));
		host.arrive("Daily/Brief.md", { indexed: false });
		host.onOpen = (f) => host.index(f.path);
		await vi.advanceTimersByTimeAsync(250);
		expect(await p).toBe("arrived");
		expect(host.revealed).toEqual([{ path: "Daily/Brief.md", subpath: "#Today" }]);
		expectClean();
	});

	it("an existing note that is not indexed yet opens within the grace, not after 3 s", async () => {
		host.files.add("Daily/Brief.md");
		const p = w.request(req("Daily/Brief#Today"));
		await vi.advanceTimersByTimeAsync(250);
		expect(host.opened.map((o) => o.path)).toEqual(["Daily/Brief.md"]);
		await vi.advanceTimersByTimeAsync(2750);
		expect(await p).toBe("opened");
		expect(host.revealed).toEqual([]);
		expectClean();
	});

	it("a newer link during the jump wait drops the jump", async () => {
		const p = w.request(req("Daily/Brief#Today"));
		host.arrive("Daily/Brief.md", { indexed: false });
		await vi.advanceTimersByTimeAsync(250);
		host.files.add("Other.md");
		host.indexedPaths.add("Other.md");
		const q = w.request(req("Other"));
		expect(await p).toBe("superseded");
		expect(await q).toBe("opened");
		host.index("Daily/Brief.md");
		expect(host.revealed).toEqual([]);
		expectClean();
	});

	it("does not wait for indexing when there is no subpath", async () => {
		const p = w.request(req("Daily/Brief"));
		host.arrive("Daily/Brief.md", { indexed: false });
		expect(await p).toBe("arrived");
	});
});

describe("timeout", () => {
	it("gives one clear notice and removes every listener and timer", async () => {
		const p = w.request(req("Daily/Brief", { timeoutMs: 5000 }));
		await vi.advanceTimersByTimeAsync(5000);
		expect(await p).toBe("timeout");
		expect(host.opened).toEqual([]);
		expect(host.created).toEqual([]);
		expect(host.notices.map((n) => n.message)).toEqual(["Waiting for sync: Brief", "Still not synced after 5 s: Brief"]);
		expectClean();
	});

	it("says a sub-second wait in tenths", async () => {
		const p = w.request(req("Daily/Brief", { timeoutMs: 300 }));
		await vi.advanceTimersByTimeAsync(300);
		expect(await p).toBe("timeout");
		expect(host.notices[host.notices.length - 1]?.message).toBe("Still not synced after 0.3 s: Brief");
		expectClean();
		host.arrive("Daily/Brief.md");
		await flush();
		expect(host.opened).toEqual([]);
	});

	it("creates the note only when the link asks and only after the wait", async () => {
		const p = w.request(req("Inbox/New", { timeoutMs: 5000, create: true }));
		await vi.advanceTimersByTimeAsync(4999);
		expect(host.created).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(await p).toBe("created");
		expect(host.created).toEqual(["Inbox/New.md"]);
		expect(host.opened.map((o) => o.path)).toEqual(["Inbox/New.md"]);
		expectClean();
	});

	it("never creates a note by default", async () => {
		const p = w.request(req("Inbox/New", { timeoutMs: 1000 }));
		await vi.advanceTimersByTimeAsync(1000);
		await p;
		expect(host.created).toEqual([]);
	});
});

describe("one wait at a time", () => {
	it("a newer link replaces the earlier wait", async () => {
		const first = w.request(req("A"));
		const second = w.request(req("B"));
		expect(await first).toBe("superseded");
		expect(host.visibleNotices()).toEqual(["Waiting for sync: B"]);
		host.arrive("A.md");
		await flush();
		expect(host.opened).toEqual([]);
		host.arrive("B.md");
		expect(await second).toBe("arrived");
		expect(host.opened.map((o) => o.path)).toEqual(["B.md"]);
		expectClean();
	});

	it("a click on the earlier wait's fading notice does not cancel the newer wait", async () => {
		const first = w.request(req("A"));
		const oldNotice = host.notices[0];
		const second = w.request(req("B"));
		expect(await first).toBe("superseded");
		oldNotice.click?.();
		expect(w.waiting).toBe(true);
		host.arrive("B.md");
		expect(await second).toBe("arrived");
		expectClean();
	});

	it("a newer link that resolves at once still ends the earlier wait", async () => {
		host.files.add("B.md");
		const first = w.request(req("A"));
		expect(await w.request(req("B"))).toBe("opened");
		expect(await first).toBe("superseded");
		expectClean();
	});

	it("a newer link during the heading wait drops the older open", async () => {
		const first = w.request(req("A#H"));
		host.arrive("A.md", { indexed: false });
		await flush();
		host.files.add("B.md");
		await w.request(req("B"));
		expect(await first).toBe("superseded");
		host.index("A.md");
		await flush();
		expect(host.opened.map((o) => o.path)).toEqual(["B.md"]);
		expectClean();
	});
});

describe("cancel", () => {
	it("clicking the waiting notice stops the wait", async () => {
		const p = w.request(req("A"));
		host.notices[0].click?.();
		expect(await p).toBe("cancelled");
		expectClean();
		host.arrive("A.md");
		await flush();
		expect(host.opened).toEqual([]);
	});

	it("stop() ends it, and is a no-op when nothing waits", async () => {
		const p = w.request(req("A"));
		expect(w.waitingFor).toBe("A");
		expect(w.stop()).toBe(true);
		expect(await p).toBe("cancelled");
		expect(w.stop()).toBe(false);
		expectClean();
	});

	it("the homepage or last note opening during a cold start does not cancel the wait", async () => {
		// On a cold start Obsidian (or a homepage plugin) opens its own note while the link waits.
		// The waiter does not watch file-open or leaf changes, so that cannot end the wait.
		const p = w.request(req("Daily/Brief"));
		host.files.add("Home.md");
		await host.open({ path: "Home.md" }, "", "current");
		await vi.advanceTimersByTimeAsync(3000);
		expect(w.waiting).toBe(true);
		host.arrive("Daily/Brief.md");
		expect(await p).toBe("arrived");
		expect(host.opened.map((o) => o.path)).toEqual(["Home.md", "Daily/Brief.md"]);
	});
});

describe("options", () => {
	it("reports each step of a link for the timing command", async () => {
		const steps: string[] = [];
		w.setOptions({ onStep: (s) => steps.push(s) });
		const p = w.request(req("Daily/Brief#Today"));
		host.arrive("Daily/Brief.md", { indexed: false });
		await vi.advanceTimersByTimeAsync(250);
		host.index("Daily/Brief.md");
		expect(await p).toBe("arrived");
		expect(steps).toEqual(["waiting", "found", "opened", "indexed", "revealed"]);
	});

	it("no waiting notice when turned off; the timeout notice still shows", async () => {
		w.setOptions({ showWaiting: false });
		const p = w.request(req("A", { timeoutMs: 2000 }));
		expect(host.notices).toEqual([]);
		await vi.advanceTimersByTimeAsync(2000);
		expect(await p).toBe("timeout");
		expect(host.notices.map((n) => n.message)).toEqual(["Still not synced after 2 s: A"]);
	});

	it("passes the pane through", async () => {
		host.files.add("A.md");
		await w.request(req("A", { pane: "split" }));
		expect(host.opened[0].pane).toBe("split");
	});

	it("an open that throws ends the wait with one notice", async () => {
		host.files.add("A.md");
		host.open = () => Promise.reject(new Error("no leaf"));
		const out: Outcome = await w.request(req("A"));
		expect(out).toBe("failed");
		expect(host.notices.map((n) => n.message)).toEqual(["Could not open A: no leaf"]);
		expectClean();
	});
});
