import { describe, expect, it } from "vitest";
import { buildUri, candidatePaths, formatSeconds, headingAt, headingSubpath, labelOf, mayMatch, parseParams, parseTarget } from "../src/target";

const D = { timeoutSeconds: 20, pane: "current" as const };

describe("parseTarget", () => {
	it("splits path and subpath, tidies slashes", () => {
		expect(parseTarget("/Daily//Brief#Plan")).toEqual({ linkpath: "Daily/Brief", subpath: "#Plan" });
		expect(parseTarget("Note#^ab12")).toEqual({ linkpath: "Note", subpath: "#^ab12" });
		expect(parseTarget("Note#")).toEqual({ linkpath: "Note", subpath: "" });
		expect(parseTarget("A\\B.md")).toEqual({ linkpath: "A/B.md", subpath: "" });
	});
});

describe("candidatePaths", () => {
	it("tries the path as written and with .md", () => {
		expect(candidatePaths("A/Note")).toEqual(["A/Note", "A/Note.md"]);
		expect(candidatePaths("A/v1.2 plan")).toEqual(["A/v1.2 plan", "A/v1.2 plan.md"]);
		expect(candidatePaths("A/Note.md")).toEqual(["A/Note.md"]);
		expect(candidatePaths("")).toEqual([]);
	});
});

describe("mayMatch", () => {
	it("matches on the file name, case-insensitively, with or without .md", () => {
		expect(mayMatch("Daily/Brief", "Daily/Brief.md")).toBe(true);
		expect(mayMatch("Brief", "Anywhere/brief.md")).toBe(true);
		expect(mayMatch("Daily/Brief.md", "Daily/Brief.md")).toBe(true);
		expect(mayMatch("Img/a.png", "Img/a.png")).toBe(true);
		expect(mayMatch("Daily/Brief", "Daily/Briefing.md")).toBe(false);
		expect(mayMatch("Daily/Brief", "Daily/.Brief.md.tmp")).toBe(false);
	});
});

describe("parseParams", () => {
	it("needs a file", () => {
		expect(parseParams({}, D)).toBe("This link has no file to open.");
		expect(parseParams({ file: "  " }, D)).toBe("This link has no file to open.");
		expect(parseParams({ file: "#Heading" }, D)).toBe("This link has no file to open.");
	});
	it("uses the defaults", () => {
		expect(parseParams({ file: "A" }, D)).toEqual({ target: { linkpath: "A", subpath: "" }, timeoutMs: 20000, pane: "current", create: false });
	});
	it("reads timeout in seconds, ignores junk, caps at 600", () => {
		expect((parseParams({ file: "A", timeout: "45" }, D) as { timeoutMs: number }).timeoutMs).toBe(45000);
		expect((parseParams({ file: "A", timeout: "2.5" }, D) as { timeoutMs: number }).timeoutMs).toBe(2500);
		expect((parseParams({ file: "A", timeout: "soon" }, D) as { timeoutMs: number }).timeoutMs).toBe(20000);
		expect((parseParams({ file: "A", timeout: "-1" }, D) as { timeoutMs: number }).timeoutMs).toBe(20000);
		expect((parseParams({ file: "A", timeout: "99999" }, D) as { timeoutMs: number }).timeoutMs).toBe(600000);
	});
	it("reads paneType and newpane", () => {
		const pane = (p: Record<string, string>) => (parseParams({ file: "A", ...p }, D) as { pane: string }).pane;
		expect(pane({ paneType: "split" })).toBe("split");
		expect(pane({ paneType: "WINDOW" })).toBe("window");
		expect(pane({ newpane: "true" })).toBe("tab");
		expect(pane({ newpane: "false" })).toBe("current");
		expect(pane({ paneType: "sideways" })).toBe("current");
		expect((parseParams({ file: "A" }, { ...D, pane: "tab" }) as { pane: string }).pane).toBe("tab");
	});
	it("create only for create=true", () => {
		expect((parseParams({ file: "A", create: "true" }, D) as { create: boolean }).create).toBe(true);
		expect((parseParams({ file: "A", create: "yes" }, D) as { create: boolean }).create).toBe(false);
	});
	it("takes heading= and block= when the file has no subpath", () => {
		expect((parseParams({ file: "A", heading: "Plan" }, D) as { target: unknown }).target).toEqual({ linkpath: "A", subpath: "#Plan" });
		expect((parseParams({ file: "A", block: "^x1" }, D) as { target: unknown }).target).toEqual({ linkpath: "A", subpath: "#^x1" });
		expect((parseParams({ file: "A#Own", heading: "Plan" }, D) as { target: unknown }).target).toEqual({ linkpath: "A", subpath: "#Own" });
	});
	it("drops a leading # from heading= and #^ from block=", () => {
		expect((parseParams({ file: "A", heading: "#Today" }, D) as { target: unknown }).target).toEqual({ linkpath: "A", subpath: "#Today" });
		expect((parseParams({ file: "A", heading: "## Today" }, D) as { target: unknown }).target).toEqual({ linkpath: "A", subpath: "#Today" });
		expect((parseParams({ file: "A", block: "#^ab12" }, D) as { target: unknown }).target).toEqual({ linkpath: "A", subpath: "#^ab12" });
		expect((parseParams({ file: "A", heading: "#" }, D) as { target: unknown }).target).toEqual({ linkpath: "A", subpath: "" });
		expect((parseParams({ file: "A", heading: " #Today" }, D) as { target: unknown }).target).toEqual({ linkpath: "A", subpath: "#Today" });
		expect((parseParams({ file: "A", block: "#^ ab12" }, D) as { target: unknown }).target).toEqual({ linkpath: "A", subpath: "#^ab12" });
	});
});

describe("buildUri", () => {
	it("drops .md and percent-encodes every part", () => {
		expect(buildUri("Notes", "Daily/Briefings/2026-11-29 Morning plan.md")).toBe(
			"obsidian://sync-open?vault=Notes&file=Daily%2FBriefings%2F2026-11-29%20Morning%20plan",
		);
		expect(buildUri("My Vault & Co", "R&D/50% #1?.md", "#Next steps")).toBe(
			"obsidian://sync-open?vault=My%20Vault%20%26%20Co&file=R%26D%2F50%25%20%231%3F%23Next%20steps",
		);
		expect(buildUri("V", "img/photo.png")).toBe("obsidian://sync-open?vault=V&file=img%2Fphoto.png");
	});
	it("round-trips through URL parsing and parseParams", () => {
		const uri = buildUri("V", "Ünïcode/Plan + notes.md", "#Step 2");
		const q = new URL(uri.replace("obsidian://", "https://x/")).searchParams;
		expect(parseParams({ file: q.get("file") ?? "" }, D)).toMatchObject({ target: { linkpath: "Ünïcode/Plan + notes", subpath: "#Step 2" } });
	});
});

describe("paths", () => {
	it("trims spaces before trailing slashes", () => {
		expect(parseTarget("A/B/ #Heading")).toEqual({ linkpath: "A/B", subpath: "#Heading" });
		expect(parseTarget(" /A/B ")).toEqual({ linkpath: "A/B", subpath: "" });
	});
});

describe("seconds", () => {
	it("keeps tenths under 10 s and whole seconds above", () => {
		expect(formatSeconds(300)).toBe("0.3 s");
		expect(formatSeconds(2500)).toBe("2.5 s");
		expect(formatSeconds(5000)).toBe("5 s");
		expect(formatSeconds(20000)).toBe("20 s");
		expect(formatSeconds(45600)).toBe("46 s");
	});
});

describe("labels and headings", () => {
	it("labels a link by its file name and subpath", () => {
		expect(labelOf(parseTarget("Daily/Brief.md#Plan"))).toBe("Brief > Plan");
		expect(labelOf(parseTarget("Brief#^ab12"))).toBe("Brief > ab12");
	});
	it("finds the heading above the cursor", () => {
		const hs = [
			{ heading: "Intro", line: 0 },
			{ heading: "Plan", line: 10 },
		];
		expect(headingAt(hs, 0)).toBe("Intro");
		expect(headingAt(hs, 9)).toBe("Intro");
		expect(headingAt(hs, 10)).toBe("Plan");
		expect(headingAt([{ heading: "Late", line: 5 }], 2)).toBe(null);
	});
	it("writes a heading the way a link needs it", () => {
		expect(headingSubpath("Step 1: plan [draft] #x")).toBe("#Step 1 plan draft x");
	});
});
