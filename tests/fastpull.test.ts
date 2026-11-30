import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FastPull, caughtUp, parseConfig, serverIsNewer, sha256Hex, type Http, type HttpRequest, type Latest } from "../src/fastpull";

const timers = { setTimeout: (f: () => void, ms: number) => setTimeout(f, ms) as unknown as number, clearTimeout: (id: number) => clearTimeout(id) };
const CFG = { url: "https://notes.example/sync-open", token: "x".repeat(64) };
const LATEST: Latest = { path: "Daily/Brief.md", mtimeMs: 2000, sha256: "b".repeat(64), content: "# Brief\n" };

describe("parseConfig", () => {
	it("keeps an https url and a long token, trimming a trailing slash", () => {
		expect(parseConfig({ url: " https://notes.example/sync-open/ ", token: ` ${CFG.token} ` })).toEqual(CFG);
	});
	it.each([
		null,
		{},
		{ url: "http://notes.example", token: CFG.token },
		{ url: "https://notes.example", token: "short" },
		{ url: "https://notes.example", token: "has a space in it ok" },
		{ url: "notes.example", token: CFG.token },
		{ url: 1, token: CFG.token },
	])("rejects %j", (raw) => {
		expect(parseConfig(raw)).toBeNull();
	});
});

describe("FastPull.fetch", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	const make = (respond: (r: HttpRequest) => Promise<{ status: number; json: unknown }>) => {
		const calls: HttpRequest[] = [];
		const http: Http = (r) => {
			calls.push(r);
			return respond(r);
		};
		return { fp: new FastPull(http, CFG, timers, 2500), calls };
	};

	it("sends the token and the sha it has, and returns the copy", async () => {
		const { fp, calls } = make(() => Promise.resolve({ status: 200, json: LATEST }));
		expect(await fp.fetch("Daily/Brief", "a".repeat(64))).toEqual(LATEST);
		expect(calls[0].url).toBe("https://notes.example/sync-open/v1/note?path=Daily%2FBrief");
		expect(calls[0].headers).toEqual({ Authorization: `Bearer ${CFG.token}`, "If-None-Match": `"${"a".repeat(64)}"` });
	});

	it("is 'same' on 304", async () => {
		const { fp } = make(() => Promise.resolve({ status: 304, json: null }));
		expect(await fp.fetch("Daily/Brief", "a")).toBe("same");
	});

	it.each([
		[401, LATEST],
		[404, null],
		[429, null],
		[200, { path: "x" }],
		[200, null],
	])("is null on %i %j", async (status, json) => {
		const { fp } = make(() => Promise.resolve({ status, json }));
		expect(await fp.fetch("Daily/Brief")).toBeNull();
	});

	it("is null when the request fails", async () => {
		const { fp } = make(() => Promise.reject(new Error("offline")));
		expect(await fp.fetch("Daily/Brief")).toBeNull();
	});

	it("gives up at the timeout and ignores a late answer", async () => {
		let answer: (v: { status: number; json: unknown }) => void = () => undefined;
		const { fp } = make(() => new Promise((r) => (answer = r)));
		const got = fp.fetch("Daily/Brief");
		await vi.advanceTimersByTimeAsync(2500);
		expect(await got).toBeNull();
		answer({ status: 200, json: LATEST });
		await vi.advanceTimersByTimeAsync(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("a dropped request is null at once and leaves no timer", async () => {
		const { fp } = make(() => new Promise(() => undefined));
		let drop = () => undefined as void;
		const got = fp.fetch("Daily/Brief", undefined, (d) => (drop = d));
		expect(vi.getTimerCount()).toBe(1);
		drop();
		expect(await got).toBeNull();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("clears its timer when the answer comes first", async () => {
		const { fp } = make(() => Promise.resolve({ status: 200, json: LATEST }));
		await fp.fetch("Daily/Brief");
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("freshness", () => {
	it("shows the server's copy only when it differs and is newer", () => {
		expect(serverIsNewer({ sha256: "a", mtimeMs: 1000 }, LATEST)).toBe(true);
		expect(serverIsNewer({ sha256: LATEST.sha256, mtimeMs: 1000 }, LATEST)).toBe(false);
		// edited here and not uploaded yet: this device's copy wins
		expect(serverIsNewer({ sha256: "a", mtimeMs: 3000 }, LATEST)).toBe(false);
		expect(serverIsNewer({ sha256: "a", mtimeMs: 2000 }, LATEST)).toBe(false);
	});
	it("has caught up on the same bytes or a newer edit", () => {
		expect(caughtUp({ sha256: LATEST.sha256, mtimeMs: 1 }, LATEST)).toBe(true);
		expect(caughtUp({ sha256: "a", mtimeMs: 3000 }, LATEST)).toBe(true);
		expect(caughtUp({ sha256: "a", mtimeMs: 1500 }, LATEST)).toBe(false);
	});
	it("hashes UTF-8 text as hex sha256", async () => {
		expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
		const text = "é note\n# ünïcode 🙂";
		expect(await sha256Hex(text)).toBe(createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex"));
	});
});
