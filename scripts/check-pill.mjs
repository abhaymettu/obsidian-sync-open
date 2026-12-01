// Where the status pill lands in a real Obsidian, desktop and phone layout (app.emulateMobile).
//
//   npm run build && OBSIDIAN=/path/to/obsidian node scripts/check-pill.mjs
//
// Opens the copy of a long note in a throwaway vault with this build, then checks that the pill sits
// inside the leaf, clear of the tab header, the desktop status bar and the phone's floating tab bar,
// that nothing covers it, and that the tab and header carry the note's name. Exits 1 on any miss.
// Obsidian runs headless (--ozone-platform=headless) with a remote debugging port; Node 22 or later.
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = process.env.OBSIDIAN;
if (!bin) {
	console.error("set OBSIDIAN to the Obsidian binary");
	process.exit(2);
}
const root = new URL("..", import.meta.url).pathname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NAME = "Overnight report";

async function connect(port, test) {
	for (let i = 0; i < 120; i++) {
		try {
			for (const t of await (await fetch(`http://127.0.0.1:${port}/json`)).json()) {
				if (t.type !== "page" || !/obsidian\.md/.test(t.url)) continue;
				const ws = new WebSocket(t.webSocketDebuggerUrl);
				await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
				let id = 0;
				const pending = new Map();
				ws.onmessage = (e) => {
					const m = JSON.parse(e.data);
					if (pending.has(m.id)) pending.get(m.id)(m);
					pending.delete(m.id);
				};
				const send = (method, params = {}) => new Promise((r) => (pending.set(++id, r), ws.send(JSON.stringify({ id, method, params }))));
				const evaluate = async (expression) => {
					const m = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
					if (m.error || m.result.exceptionDetails) throw new Error(JSON.stringify(m.error ?? m.result.exceptionDetails).slice(0, 600));
					return m.result.result.value;
				};
				if (await evaluate(test).catch(() => false)) return { send, evaluate, close: () => ws.close() };
				ws.close();
			}
		} catch {
			// not up yet
		}
		await sleep(500);
	}
	throw new Error("no Obsidian window answered on port " + port);
}

async function check(form, port) {
	const phone = form === "phone";
	const [w, h, scale] = phone ? [393, 852, 3] : [1440, 900, 1];
	const dir = mkdtempSync(join(tmpdir(), "sync-open-pill-"));
	const vault = join(dir, "Vault");
	const plugin = join(vault, ".obsidian", "plugins", "sync-open");
	mkdirSync(plugin, { recursive: true });
	for (const f of ["main.js", "manifest.json", "styles.css"]) cpSync(join(root, f), join(plugin, f));
	writeFileSync(join(vault, ".obsidian", "community-plugins.json"), JSON.stringify(["sync-open"]));
	writeFileSync(join(vault, ".obsidian", "app.json"), JSON.stringify({ showInlineTitle: true }));
	writeFileSync(join(vault, "Home.md"), "# Home\n");
	mkdirSync(join(dir, "user"));
	writeFileSync(join(dir, "user", "obsidian.json"), JSON.stringify({ vaults: { pillcheck00000001: { path: vault, ts: Date.now(), open: true } }, updateDisabled: true }));
	const args = ["--ozone-platform=headless", "--no-sandbox", "--disable-gpu", `--user-data-dir=${join(dir, "user")}`, `--remote-debugging-port=${port}`, `--window-size=${w},${h}`, `--force-device-scale-factor=${scale}`];
	const proc = spawn(bin, args, { stdio: "ignore", env: { ...process.env, DISPLAY: "" } });
	try {
		let cdp = await connect(port, "!!(window.app && app.workspace && app.workspace.layoutReady)");
		await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: scale, mobile: false });
		await cdp.evaluate(`(async () => {
			for (let i = 0; i < 25; i++) { const b = [...document.querySelectorAll(".modal-container button")].find((e) => /Trust author/.test(e.textContent)); if (b) { b.click(); break; } await new Promise((r) => setTimeout(r, 200)); }
			const P = app.plugins;
			for (let i = 0; i < 30 && !P.plugins["sync-open"]; i++) await new Promise((r) => setTimeout(r, 200));
			if (!P.plugins["sync-open"]) { await P.setEnable(true); await P.enablePlugin("sync-open"); }
			return true; })()`);
		if (phone) {
			// emulateMobile reloads the window: find the new page
			await cdp.evaluate("(setTimeout(() => app.emulateMobile(true), 50), 1)");
			cdp.close();
			await sleep(2500);
			cdp = await connect(port, "!!(window.app && app.workspace && app.workspace.layoutReady && app.isMobile && app.plugins.plugins['sync-open'])");
			await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: scale, mobile: true });
			await sleep(800);
		}
		const body = `# ${NAME}\n\n` + Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of the report, long enough to wrap on a phone.`).join("\n\n");
		const r = await cdp.evaluate(`(async () => {
			const leaf = app.workspace.getLeaf(true);
			await leaf.setViewState({ type: "sync-open-preview", active: true });
			await leaf.view.show({ latest: { path: ${JSON.stringify(NAME + ".md")}, mtimeMs: Date.now(), sha256: "", content: ${JSON.stringify(body)} }, subpath: "", stale: false });
			// a desktop status bar as wide as it gets in use: Sync and a word count
			const sb = document.querySelector(".status-bar");
			if (sb && !app.isMobile) sb.createSpan({ cls: "status-bar-item", text: "1,284 words 7,912 characters  Synced" });
			await new Promise((r) => setTimeout(r, 800));
			const R = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), left: Math.round(b.left), right: Math.round(b.right), h: Math.round(b.height) }; };
			const pill = leaf.view.contentEl.querySelector(".sync-open-pill");
			const p = pill.getBoundingClientRect();
			const hit = document.elementFromPoint(p.left + p.width / 2, p.top + p.height / 2);
			const nav = document.querySelector(".mobile-navbar");
			return { h: innerHeight, pill: R(pill), leaf: R(leaf.view.contentEl), header: R(leaf.view.headerEl), status: R(document.querySelector(".status-bar")),
				navbar: nav && getComputedStyle(nav).display !== "none" ? R(nav) : null, hitPill: !!hit && pill.contains(hit),
				title: leaf.view.headerEl.querySelector(".view-header-title")?.textContent ?? null, tab: leaf.tabHeaderInnerTitleEl?.textContent ?? null };
		})()`);
		const fails = [];
		const { pill: P, leaf: L } = r;
		if (!P || P.h <= 0) fails.push("no pill box");
		else {
			if (P.top < L.top || P.bottom > L.bottom) fails.push(`pill ${P.top}..${P.bottom} outside the leaf ${L.top}..${L.bottom}`);
			if (P.bottom > r.h) fails.push(`pill bottom ${P.bottom} below the window ${r.h}`);
			if (r.header && P.top < r.header.bottom) fails.push("pill over the tab header");
			if (r.status && r.status.h > 0 && P.bottom > r.status.top && P.right > r.status.left) fails.push("pill under the status bar");
			if (r.navbar && r.navbar.h > 0 && P.bottom > r.navbar.top) fails.push(`pill ${P.bottom} under the floating tab bar at ${r.navbar.top}`);
			if (!r.hitPill) fails.push("something covers the pill");
		}
		if (r.title !== NAME || (r.tab !== null && r.tab !== NAME)) fails.push(`header "${r.title}", tab "${r.tab}", not "${NAME}"`);
		console.log(fails.length ? `FAIL ${form}: ${fails.join("; ")}` : `PASS ${form}: pill ${P.top}..${P.bottom} inside the leaf ${L.top}..${L.bottom}, window ${r.h}`);
		cdp.close();
		return fails.length === 0;
	} finally {
		proc.kill("SIGTERM");
		await sleep(500);
		if (proc.exitCode === null) proc.kill("SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	}
}

const ok = [await check("desktop", 9481), await check("phone", 9482)];
process.exit(ok.every(Boolean) ? 0 : 1);
