import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/settings";

describe("normalizeSettings", () => {
	it("fills defaults and clamps bad values", () => {
		expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
		expect(normalizeSettings({ timeoutSeconds: 1000, pane: "split", showWaiting: false })).toEqual({ timeoutSeconds: 120, pane: "current", showWaiting: false });
		expect(normalizeSettings({ timeoutSeconds: "x" }).timeoutSeconds).toBe(20);
		expect(normalizeSettings({ timeoutSeconds: 1, pane: "tab" })).toMatchObject({ timeoutSeconds: 5, pane: "tab" });
	});
});
