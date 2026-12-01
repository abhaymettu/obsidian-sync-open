import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), (m) => ({ selector: m[1].trim(), body: m[2] }));

describe("styles.css", () => {
	// Obsidian 1.15.1 sets the navbar variables only under .is-mobile, yet desktop bodies carry
	// .is-floating-nav too. A calc with an unset variable is invalid, and the pill fell below the leaf.
	it("reads the phone navbar variables only under .is-mobile, each with a fallback", () => {
		const users = rules.filter((r) => /var\(--navbar-/.test(r.body));
		expect(users.length).toBeGreaterThan(0);
		for (const r of users) {
			for (const sel of r.selector.split(",")) expect(sel, r.selector).toMatch(/\.is-mobile\b/);
			for (const m of r.body.matchAll(/var\((--navbar-[\w-]+)([^)]*)\)/g)) expect(m[2], m[0]).toMatch(/^\s*,\s*\S/);
		}
	});

	it("keeps the desktop pill above the status bar", () => {
		const desk = rules.find((r) => r.selector.split(",").some((s) => /:not\(\.is-mobile\)/.test(s) && /\.sync-open-pill$/.test(s.trim())));
		expect(desk?.body).toMatch(/bottom\s*:/);
	});
});
