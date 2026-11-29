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

	it("keeps at most 16 steps", () => {
		const tl = new Timeline(() => 1);
		tl.start();
		for (let i = 0; i < 40; i++) tl.mark("sync status");
		expect(tl.text().split("\n").filter((l) => l.startsWith("sync status"))).toHaveLength(15);
	});
});
