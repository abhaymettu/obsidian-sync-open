import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDLE_CAP_MS, IDLE_MS, IdleGate, aligns, blankBefore, findBlock, mapBlocks, norm, openState, propertyRows, sourceBlocks, splitFrontmatter } from "../src/swap";

describe("splitFrontmatter", () => {
	it("splits YAML from the body and says on which line the body starts", () => {
		const fm = splitFrontmatter("---\ntitle: A\ntags: [x]\n---\n\n# A\n");
		expect(fm).toEqual({ yaml: "title: A\ntags: [x]", body: "\n# A\n", bodyLine: 4 });
	});

	it("handles CRLF and an empty block", () => {
		expect(splitFrontmatter("---\r\na: 1\r\n---\r\nbody")).toEqual({ yaml: "a: 1", body: "body", bodyLine: 3 });
		expect(splitFrontmatter("---\n---\nbody")).toEqual({ yaml: "", body: "body", bodyLine: 2 });
	});

	it("leaves a note with no frontmatter, or an unclosed one, as it is", () => {
		expect(splitFrontmatter("# A\n---\nb: 1\n---\n")).toEqual({ yaml: null, body: "# A\n---\nb: 1\n---\n", bodyLine: 0 });
		expect(splitFrontmatter("---\na: 1\nno end")).toEqual({ yaml: null, body: "---\na: 1\nno end", bodyLine: 0 });
		expect(splitFrontmatter(" ---\na: 1\n---\n").yaml).toBeNull();
	});
});

describe("propertyRows", () => {
	it("infers each property's type the way Obsidian shows it", () => {
		const rows = propertyRows({ title: "Bananas", date: "2026-11-30", at: "2026-11-30T14:51", tags: ["#fruit", "history"], related: ["[[Wiki/Leaf]]", "[[A|Alias]]"], done: true, n: 3, aliases: ["B"], empty: null });
		expect(rows).toEqual([
			{ key: "title", type: "text", values: ["Bananas"] },
			{ key: "date", type: "date", values: ["2026-11-30"] },
			{ key: "at", type: "datetime", values: ["2026-11-30T14:51"] },
			{ key: "tags", type: "tags", values: ["fruit", "history"] },
			{ key: "related", type: "multitext", values: ["Wiki/Leaf", "Alias"] },
			{ key: "done", type: "checkbox", values: ["true"] },
			{ key: "n", type: "number", values: ["3"] },
			{ key: "aliases", type: "aliases", values: ["B"] },
			{ key: "empty", type: "text", values: [] },
		]);
	});

	it("uses the vault's assigned type when there is one", () => {
		const rows = propertyRows({ when: "2026-11-30", count: "4" }, (k) => (k === "count" ? "number" : null));
		expect(rows.map((r) => r.type)).toEqual(["date", "number"]);
	});

	it("shows nothing for YAML that is not a mapping", () => {
		expect(propertyRows(null)).toEqual([]);
		expect(propertyRows(["a"])).toEqual([]);
		expect(propertyRows("text")).toEqual([]);
	});
});

describe("norm", () => {
	it("reads source lines and rendered text the same way", () => {
		expect(norm("## 1. Cause")).toBe(norm("1. Cause"));
		expect(norm("- [[#1. Cause|1. Cause]]\n- [[#2. What changed|2. What changed]]")).toBe(norm("\n1. Cause\n2. What changed\n"));
		expect(norm("> [!summary] Verdict\n> - The **10 to 30 s** wait")).toBe(norm("Verdict\n\nThe 10 to 30 s wait"));
		expect(norm("See [the docs](https://x.y) and `code`")).toBe("see the docs and code");
		expect(norm("- [ ] Task one")).toBe("task one");
		// a heading link with no alias shows the heading, without its #
		expect(norm("- [[#1. Cause]]\n- [[Note#Part]]")).toBe(norm("1. Cause\nNote > Part"));
	});
});

describe("sourceBlocks and mapBlocks", () => {
	const body = ["", "# Title", "", "First paragraph", "goes on.", "", "```js", "const a = 1;", "```", "", "- one", "- two", "", "## Next", "Text right under."].join("\n");

	it("finds where each block starts, outside code fences", () => {
		expect(sourceBlocks(body).map((b) => b.line)).toEqual([1, 3, 6, 10, 13, 14]);
		expect(sourceBlocks(body)[1]?.key).toBe("first paragraph goes on");
		expect(sourceBlocks(body)[2]?.key).toBe("const a 1");
	});

	it("maps rendered blocks to source lines in order, skipping ones it cannot read", () => {
		const els = ["Title", "First paragraph goes on.", "const a = 1;\n", "", "one\ntwo", "Next", "Text right under."].map(norm);
		expect(mapBlocks(els, sourceBlocks(body))).toEqual([1, 3, 6, null, 10, 13, 14]);
	});

	it("reads one-line $$ math as one block, not an open fence", () => {
		expect(sourceBlocks("$$x^2$$\n\nAfter the math").map((b) => b.line)).toEqual([0, 2]);
		expect(sourceBlocks("$$\nx^2\n$$\n\nAfter").map((b) => b.line)).toEqual([0, 4]);
	});

	it("does not match a later block out of order", () => {
		const blocks = sourceBlocks("# Alpha\n\n# Beta\n\n# Gamma");
		expect(mapBlocks([norm("Beta"), norm("Alpha"), norm("Gamma")], blocks)).toEqual([2, null, 4]);
	});
});

describe("findBlock", () => {
	// Live Preview: one element per line, so a list is several, and a heading can start with the same words.
	const lines = ["contents", "", "cause", "what changed", "measured", "", "cause", "", "when the sync socket drops"];
	const key = norm("1. Cause\n2. What changed\n3. Measured");

	it("reads on through the next lines until the whole key is covered", () => {
		// the heading "cause" sits nearer the expected height, but only the list reads on as the key does
		expect(findBlock(lines, key, [400, 300, 200, 175, 150, 100, 10, 5, 0])).toBe(2);
	});

	it("takes the nearest of equal matches, and none when nothing matches", () => {
		expect(findBlock(["alpha beta", "x", "alpha beta"], "alpha beta", [50, 0, 10])).toBe(2);
		expect(findBlock(["alpha", "beta"], "gamma", [0, 0])).toBe(-1);
	});
});

describe("blankBefore", () => {
	it("counts the blank lines above each block, as Live Preview shows them, capped", () => {
		const body = ["", "# Title", "Right under", "", "", "Two blank above", "", "", "", "", "", "", "", "Many"].join("\n");
		expect(blankBefore(body, [1, 2, 5, 13, null])).toEqual([1, 0, 2, 6, 0]);
	});
});

describe("openState", () => {
	const cap = { line: 42, key: "measured", offset: 120, scrolled: true, atSubpath: false };

	it("keeps where the person scrolled to, over the link's heading", () => {
		expect(openState("#Today", cap)).toEqual({ scroll: 42 });
		expect(openState("", cap)).toEqual({ scroll: 42 });
	});

	it("opens at the line the copy showed for the link's heading, so a late index cannot leave it at the top", () => {
		expect(openState("#Today", { ...cap, scrolled: false, atSubpath: true })).toEqual({ scroll: 42 });
	});

	it("leaves the heading to Obsidian when the copy could not find it, and the top to the top", () => {
		expect(openState("#^block", { ...cap, scrolled: false })).toEqual({ subpath: "#^block" });
		expect(openState("", { ...cap, scrolled: false })).toBeNull();
		expect(openState("#^block", null)).toEqual({ subpath: "#^block" });
		expect(openState("", null)).toBeNull();
	});

	it("falls back to the heading when the scrolled-to block has no source line", () => {
		expect(openState("#Today", { ...cap, line: null })).toEqual({ subpath: "#Today" });
	});
});

describe("aligns", () => {
	it("lines the note up only where the copy was scrolled or sat at the link's heading", () => {
		const cap = { line: 1, key: "x", offset: 0, scrolled: false, atSubpath: false };
		expect(aligns(null)).toBe(false);
		expect(aligns(cap)).toBe(false);
		expect(aligns({ ...cap, scrolled: true })).toBe(true);
		expect(aligns({ ...cap, atSubpath: true })).toBe(true);
	});
});

describe("IdleGate", () => {
	let gate: IdleGate;
	let done: string[];
	beforeEach(() => {
		vi.useFakeTimers();
		gate = new IdleGate({ now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms) as unknown as number, clearTimeout: (id) => clearTimeout(id) });
		done = [];
	});
	afterEach(() => vi.useRealTimers());
	const watch = (tag: string, onEnd?: (drop: () => void) => void) => void gate.whenIdle(onEnd).then(() => done.push(tag));
	const flush = () => vi.advanceTimersByTimeAsync(0);

	it("is idle at once when nobody touches or scrolls, with no timer left", async () => {
		watch("a");
		await flush();
		expect(done).toEqual(["a"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("waits for the finger to lift and the scroll to settle", async () => {
		gate.down("touch");
		watch("a");
		await vi.advanceTimersByTimeAsync(1000);
		expect(done).toEqual([]);
		gate.scrolled();
		gate.up("touch");
		// momentum after the lift: scroll events keep coming for a while
		await vi.advanceTimersByTimeAsync(200);
		gate.scrolled();
		await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
		expect(done).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toEqual(["a"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("waits out a scroll that just happened", async () => {
		gate.scrolled();
		await vi.advanceTimersByTimeAsync(100);
		watch("a");
		await vi.advanceTimersByTimeAsync(IDLE_MS - 101);
		expect(done).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toEqual(["a"]);
	});

	it("swaps right after a tap: a press with no scroll is not a gesture to wait out", async () => {
		gate.down("touch");
		watch("a");
		gate.up("touch");
		await flush();
		expect(done).toEqual(["a"]);
	});

	it("stops waiting at the cap, even with a finger still down", async () => {
		gate.down("touch");
		watch("a");
		await vi.advanceTimersByTimeAsync(IDLE_CAP_MS - 1);
		expect(done).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toEqual(["a"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("tracks each pointer: one lifted finger is not all of them", async () => {
		gate.down("touch");
		gate.down("p1");
		watch("a");
		gate.up("p1");
		await vi.advanceTimersByTimeAsync(IDLE_MS * 2);
		expect(done).toEqual([]);
		gate.up("touch");
		await flush();
		expect(done).toEqual(["a"]);
	});

	it("can be dropped, which ends the wait and clears its timers", async () => {
		let drop: () => void = () => undefined;
		gate.down("touch");
		watch("a", (d) => (drop = d));
		drop();
		await flush();
		expect(done).toEqual(["a"]);
		expect(vi.getTimerCount()).toBe(0);
		gate.up("touch");
		await flush();
		expect(done).toEqual(["a"]);
	});
});
