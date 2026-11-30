import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Latest } from "../src/fastpull";
import { Waiter, type Step } from "../src/waiter";
import { FastFakeHost, req } from "./fake-host";

let host: FastFakeHost;
let w: Waiter<{ path: string }>;
let steps: [Step, number][];
const flush = () => vi.advanceTimersByTimeAsync(0);
const NEW: Latest = { path: "Daily/Brief.md", mtimeMs: 2000, sha256: "new", content: "# Brief\n\n## Today\n" };

beforeEach(() => {
	vi.useFakeTimers();
	host = new FastFakeHost();
	steps = [];
	w = new Waiter(host, { recheckMs: 1000, indexWaitMs: 3000, showWaiting: true, onStep: (s) => steps.push([s, Date.now()]) });
});
afterEach(() => vi.useRealTimers());

function expectClean() {
	expect(host.listeners()).toBe(0);
	expect(vi.getTimerCount()).toBe(0);
	expect(host.visibleNotices()).toEqual([]);
	expect(w.waiting).toBe(false);
}
const at = (s: Step) => steps.find(([x]) => x === s)?.[1];

describe("a note not synced yet, with fast-pull", () => {
	it("shows the server's copy in 120 ms, then the real note when sync lands, and writes nothing", async () => {
		host.server = { result: NEW, afterMs: 120 };
		const t0 = Date.now();
		const p = w.request(req("Daily/Brief#Today"));
		expect(host.nudges).toBe(1);
		await vi.advanceTimersByTimeAsync(120);
		expect(host.previews).toEqual([{ path: "Daily/Brief.md", subpath: "#Today", stale: false }]);
		expect(at("preview")! - t0).toBe(120);
		// the copy is on screen, so the waiting notice is down; the wait goes on
		expect(host.visibleNotices()).toEqual([]);
		expect(w.waiting).toBe(true);
		await vi.advanceTimersByTimeAsync(12_000);
		host.arrive("Daily/Brief.md");
		expect(await p).toBe("arrived");
		expect(host.opened).toEqual([{ path: "Daily/Brief.md", subpath: "#Today", pane: "current", indexed: true }]);
		expect(host.created).toEqual([]);
		expectClean();
	});

	it("shows no copy when sync wins the race", async () => {
		host.server = { result: NEW, afterMs: 300 };
		const p = w.request(req("Daily/Brief"));
		await vi.advanceTimersByTimeAsync(100);
		host.arrive("Daily/Brief.md");
		expect(await p).toBe("arrived");
		// The fetch still in flight is dropped with the wait: no timer of it outlives the wait.
		expectClean();
		await vi.advanceTimersByTimeAsync(300);
		expect(host.previews).toEqual([]);
	});

	it.each([[null], ["same" as const]])("waits as before when the server answers %j", async (result) => {
		host.server = { result, afterMs: 50 };
		const p = w.request(req("Daily/Brief"));
		await vi.advanceTimersByTimeAsync(50);
		expect(host.previews).toEqual([]);
		expect(host.visibleNotices()).toEqual(["Waiting for sync: Brief"]);
		host.arrive("Daily/Brief.md");
		expect(await p).toBe("arrived");
		expectClean();
	});

	it("never creates an empty note over a copy the server has, even with create=true", async () => {
		host.server = { result: NEW, afterMs: 50 };
		const p = w.request(req("Daily/Brief", { create: true, timeoutMs: 5000 }));
		await vi.advanceTimersByTimeAsync(5000);
		expect(await p).toBe("timeout");
		expect(host.created).toEqual([]);
		expect(host.notices[host.notices.length - 1]?.message).toBe("Still not synced after 5 s: Brief (showing the server's copy)");
		expectClean();
	});

	it("drops a late copy for a wait a newer link replaced", async () => {
		host.server = { result: NEW, afterMs: 200 };
		void w.request(req("Daily/Brief"));
		await vi.advanceTimersByTimeAsync(100);
		host.server = { result: null, afterMs: 10 };
		const p2 = w.request(req("Other"));
		await vi.advanceTimersByTimeAsync(200);
		expect(host.previews).toEqual([]);
		w.stop();
		expect(await p2).toBe("cancelled");
		await flush();
		expectClean();
	});
});

describe("a note already here, with fast-pull", () => {
	beforeEach(() => {
		host.files.add("Daily/Brief.md");
		host.indexedPaths.add("Daily/Brief.md");
	});

	it("opens this device's copy at once and asks the server with its sha", async () => {
		host.local.set("Daily/Brief.md", { sha256: "new", mtimeMs: 2000 });
		host.server = { result: "same", afterMs: 90 };
		const p = w.request(req("Daily/Brief"));
		await flush();
		expect(host.opened.length).toBe(1);
		await vi.advanceTimersByTimeAsync(90);
		expect(await p).toBe("opened");
		expect(host.asked).toEqual([{ linkpath: "Daily/Brief", have: "new" }]);
		expect(host.previews).toEqual([]);
		expectClean();
	});

	it("shows the newer copy over a stale one, then the note once sync brings it up to date", async () => {
		host.local.set("Daily/Brief.md", { sha256: "old", mtimeMs: 1000 });
		host.server = { result: NEW, afterMs: 90 };
		const p = w.request(req("Daily/Brief#Today"));
		await vi.advanceTimersByTimeAsync(90);
		expect(host.previews).toEqual([{ path: "Daily/Brief.md", subpath: "#Today", stale: true }]);
		expect(host.nudges).toBe(1);
		expect(w.waiting).toBe(true);
		// an unrelated write (an older version, say) does not switch back
		host.modify("Daily/Brief.md", { sha256: "mid", mtimeMs: 1500 });
		await flush();
		expect(host.opened.length).toBe(1);
		host.modify("Daily/Brief.md", { sha256: "new", mtimeMs: 2000 });
		expect(await p).toBe("arrived");
		expect(host.opened.length).toBe(2);
		expect(host.created).toEqual([]);
		expectClean();
	});

	it("keeps this device's copy when it is the newer one", async () => {
		host.local.set("Daily/Brief.md", { sha256: "edited here", mtimeMs: 5000 });
		host.server = { result: NEW, afterMs: 90 };
		const p = w.request(req("Daily/Brief"));
		await vi.advanceTimersByTimeAsync(90);
		expect(await p).toBe("opened");
		expect(host.previews).toEqual([]);
		expectClean();
	});

	it("ends at the timeout with the newer copy still on screen", async () => {
		host.local.set("Daily/Brief.md", { sha256: "old", mtimeMs: 1000 });
		host.server = { result: NEW, afterMs: 90 };
		const p = w.request(req("Daily/Brief", { timeoutMs: 5000 }));
		await vi.advanceTimersByTimeAsync(5090);
		expect(await p).toBe("timeout");
		expect(host.opened.length).toBe(1);
		expectClean();
	});

	it("lets a newer link replace the wait for the stale note", async () => {
		host.local.set("Daily/Brief.md", { sha256: "old", mtimeMs: 1000 });
		host.server = { result: NEW, afterMs: 90 };
		const p = w.request(req("Daily/Brief"));
		await vi.advanceTimersByTimeAsync(90);
		host.server = { result: null, afterMs: 10 };
		const p2 = w.request(req("Other", { timeoutMs: 1000 }));
		expect(await p).toBe("superseded");
		await vi.advanceTimersByTimeAsync(1000);
		expect(await p2).toBe("timeout");
		expectClean();
	});

	it("asks the server nothing once the wait ends while this device's copy is being read", async () => {
		host.local.set("Daily/Brief.md", { sha256: "old", mtimeMs: 1000 });
		host.server = { result: NEW, afterMs: 90 };
		let open!: () => void;
		host.fpGate = new Promise((r) => (open = r));
		const p = w.request(req("Daily/Brief"));
		await flush();
		w.stop();
		open();
		await flush();
		expect(host.asked).toEqual([]);
		expect(await p).not.toBe("arrived");
		expectClean();
	});

	it("switches back when sync's write lands while an earlier write is still being read", async () => {
		host.local.set("Daily/Brief.md", { sha256: "old", mtimeMs: 1000 });
		host.server = { result: NEW, afterMs: 90 };
		const p = w.request(req("Daily/Brief"));
		await vi.advanceTimersByTimeAsync(90);
		expect(host.previews.length).toBe(1);
		let open!: () => void;
		host.fpGate = new Promise((r) => (open = r));
		host.modify("Daily/Brief.md", { sha256: "mid", mtimeMs: 1500 });
		host.modify("Daily/Brief.md", { sha256: "new", mtimeMs: 2000 });
		host.fpGate = null;
		open();
		await flush();
		expect(await p).toBe("arrived");
		expect(host.opened.length).toBe(2);
		expectClean();
	});

	it("opens this device's copy as before when the server is slow or down", async () => {
		host.local.set("Daily/Brief.md", { sha256: "old", mtimeMs: 1000 });
		host.server = { result: null, afterMs: 2500 };
		const p = w.request(req("Daily/Brief"));
		await flush();
		expect(host.opened.length).toBe(1);
		await vi.advanceTimersByTimeAsync(2500);
		expect(await p).toBe("opened");
		expect(host.previews).toEqual([]);
		expectClean();
	});
});

describe("the swap to the real note waits for the person to stop touching and scrolling", () => {
	it("holds the swap while the copy is being scrolled, then opens the note", async () => {
		host.server = { result: NEW, afterMs: 100 };
		const p = w.request(req("Daily/Brief"));
		await vi.advanceTimersByTimeAsync(100);
		let settle!: () => void;
		host.idleGate = new Promise((r) => (settle = r));
		host.arrive("Daily/Brief.md");
		await vi.advanceTimersByTimeAsync(2000);
		expect(host.opened).toEqual([]);
		expect(w.waiting).toBe(true);
		settle();
		expect(await p).toBe("arrived");
		expect(host.opened.length).toBe(1);
		expectClean();
	});

	it("does not wait when no copy is on screen", async () => {
		host.server = { result: null, afterMs: 50 };
		host.idleGate = new Promise(() => undefined);
		const p = w.request(req("Daily/Brief"));
		await vi.advanceTimersByTimeAsync(50);
		host.arrive("Daily/Brief.md");
		expect(await p).toBe("arrived");
		expect(host.idles).toBe(0);
		expectClean();
	});

	it("opens nothing for a wait a newer link replaced while it held the swap", async () => {
		host.server = { result: NEW, afterMs: 100 };
		const p = w.request(req("Daily/Brief"));
		await vi.advanceTimersByTimeAsync(100);
		host.idleGate = new Promise(() => undefined);
		host.arrive("Daily/Brief.md");
		await flush();
		host.server = { result: null, afterMs: 10 };
		const p2 = w.request(req("Other", { timeoutMs: 1000 }));
		expect(await p).toBe("superseded");
		await vi.advanceTimersByTimeAsync(1000);
		expect(await p2).toBe("timeout");
		expect(host.opened).toEqual([]);
		expectClean();
	});

	it("holds the switch back from a newer copy over a stale note the same way", async () => {
		host.files.add("Daily/Brief.md");
		host.indexedPaths.add("Daily/Brief.md");
		host.local.set("Daily/Brief.md", { sha256: "old", mtimeMs: 1000 });
		host.server = { result: NEW, afterMs: 90 };
		const p = w.request(req("Daily/Brief"));
		await vi.advanceTimersByTimeAsync(90);
		expect(host.previews.length).toBe(1);
		let settle!: () => void;
		host.idleGate = new Promise((r) => (settle = r));
		host.modify("Daily/Brief.md", { sha256: "new", mtimeMs: 2000 });
		await vi.advanceTimersByTimeAsync(1000);
		expect(host.opened.length).toBe(1);
		settle();
		expect(await p).toBe("arrived");
		expect(host.opened.length).toBe(2);
		expectClean();
	});
});
