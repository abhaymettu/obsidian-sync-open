import { describe, expect, it } from "vitest";
import { Timeline } from "../src/timing";

describe("Timeline", () => {
	it("lists each step of the last link and the link-to-open time", () => {
		let t = 0;
		const tl = new Timeline(() => t);
		t = 800;
		tl.loaded();
		tl.mark("ignored before a link");
		expect(tl.empty).toBe(true);
		t = 1900;
		tl.start();
		t = 1910;
		tl.mark("layout ready");
		t = 6820.4;
		tl.mark("found");
		t = 6851;
		tl.mark("opened");
		expect(tl.text()).toBe(
			[
				"Sync Open timing, ms since Obsidian started",
				"plugin loaded  800",
				"link received  1900",
				"layout ready   1910",
				"found          6820",
				"opened         6851",
				"link to open: 4951 ms",
			].join("\n"),
		);
		t = 9000;
		tl.start();
		expect(tl.text()).not.toContain("opened");
	});

	it("keeps the first 12 Sync status changes and every other step", () => {
		let t = 0;
		const tl = new Timeline(() => t);
		tl.start();
		tl.mark("waiting");
		for (let i = 0; i < 40; i++) tl.mark("sync status");
		t = 9000;
		tl.mark("found");
		tl.mark("opened");
		const text = tl.text();
		expect(text.split("\n").filter((l) => l.startsWith("sync status"))).toHaveLength(12);
		expect(text).toContain("found");
		expect(text).toContain("link to open: 9000 ms");
	});
});
