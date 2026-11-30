/**
 * Optional fast-pull: ask a server you run for the latest copy of a note, so it can be shown
 * read-only before sync delivers it. Pure: the HTTP call and timers are passed in. Never writes.
 */

export interface FastPullConfig {
	/** Base URL, e.g. https://host.example/sync-open */
	url: string;
	token: string;
}

/** The latest copy of a note on the server. */
export interface Latest {
	path: string;
	mtimeMs: number;
	sha256: string;
	content: string;
}

export interface HttpRequest {
	url: string;
	headers: Record<string, string>;
}

export interface HttpResponse {
	status: number;
	json: unknown;
}

export type Http = (req: HttpRequest) => Promise<HttpResponse>;

/** What a fetch came back with: the latest copy, "same" when the copy you have is current, or null. */
export type FetchResult = Latest | "same" | null;

export const FETCH_TIMEOUT_MS = 2500;

/** The config, if both parts look usable. */
export function parseConfig(raw: unknown): FastPullConfig | null {
	if (typeof raw !== "object" || raw === null) return null;
	const { url, token } = raw as Record<string, unknown>;
	if (typeof url !== "string" || typeof token !== "string") return null;
	const u = url.trim().replace(/\/+$/, "");
	const t = token.trim();
	if (!/^https:\/\/[^\s/]+/i.test(u) || t.length < 16 || /\s/.test(t)) return null;
	return { url: u, token: t };
}

function isLatest(v: unknown): v is Latest {
	if (typeof v !== "object" || v === null) return false;
	const o = v as Record<string, unknown>;
	return typeof o.path === "string" && typeof o.content === "string" && typeof o.sha256 === "string" && typeof o.mtimeMs === "number";
}

export class FastPull {
	constructor(
		private http: Http,
		private config: FastPullConfig,
		private timers: { setTimeout(fn: () => void, ms: number): number; clearTimeout(id: number): void },
		private timeoutMs = FETCH_TIMEOUT_MS,
	) {}

	/**
	 * The server's copy of the note a link names. `have` is the sha256 of the copy on this device, if any.
	 * `onEnd` gets a function that drops the request: it resolves null at once and clears the timer.
	 */
	fetch(linkpath: string, have?: string, onEnd?: (drop: () => void) => void): Promise<FetchResult> {
		const headers: Record<string, string> = { Authorization: `Bearer ${this.config.token}` };
		if (have) headers["If-None-Match"] = `"${have}"`;
		const url = `${this.config.url}/v1/note?path=${encodeURIComponent(linkpath)}`;
		return new Promise<FetchResult>((resolve) => {
			let done = false;
			const to = this.timers.setTimeout(() => finish(null), this.timeoutMs);
			const finish = (r: FetchResult) => {
				if (done) return;
				done = true;
				this.timers.clearTimeout(to);
				resolve(r);
			};
			onEnd?.(() => finish(null));
			this.http({ url, headers }).then(
				(res) => finish(res.status === 304 ? "same" : res.status === 200 && isLatest(res.json) ? res.json : null),
				() => finish(null),
			);
		});
	}

	/** Opens a connection ahead of a link, so the first fetch does not pay for the TLS handshake. */
	warm(): void {
		this.http({ url: `${this.config.url}/v1/health`, headers: {} }).catch(() => undefined);
	}
}

/**
 * Whether the server's copy should replace the one on this device on screen: it differs, and it is
 * newer (or the device's copy has no time). A copy edited here and not yet uploaded is newer, and stays.
 */
export function serverIsNewer(local: { sha256: string; mtimeMs: number }, latest: Latest): boolean {
	return latest.sha256 !== local.sha256 && latest.mtimeMs > local.mtimeMs;
}

/** Whether the device's copy has caught up with the server's: the same bytes, or a newer edit. */
export function caughtUp(local: { sha256: string; mtimeMs: number }, latest: Latest): boolean {
	return local.sha256 === latest.sha256 || local.mtimeMs > latest.mtimeMs;
}

/** sha256 of UTF-8 text, as lowercase hex. Web Crypto, so it runs on mobile. */
export async function sha256Hex(text: string): Promise<string> {
	const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}
