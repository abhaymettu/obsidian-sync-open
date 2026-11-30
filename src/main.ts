import { MarkdownView, Modal, Notice, Plugin, Setting, requestUrl, type App, type ObsidianProtocolData, type TFile } from "obsidian";
import { FastPull, parseConfig, type FastPullConfig, type Http } from "./fastpull";
import { ObsidianHost } from "./host";
import { SyncNudger } from "./nudge";
import { PREVIEW_VIEW, PreviewView } from "./preview";
import { DEFAULT_SETTINGS, SyncOpenSettingTab, normalizeSettings, type Settings } from "./settings";
import { buildUri, headingAt, headingSubpath, parseParams } from "./target";
import { Timeline } from "./timing";
import { Waiter } from "./waiter";

export const ACTION = "sync-open";
export const SETUP_ACTION = "sync-open-setup";
const FAST_PULL_KEY = "sync-open-fast-pull";

/** Obsidian's requestUrl: no CORS, and it runs on mobile. Never throws on a status. */
const http: Http = async ({ url, headers }) => {
	const res = await requestUrl({ url, headers, throw: false });
	let json: unknown = null;
	try {
		json = res.status === 200 ? res.json : null;
	} catch {
		json = null;
	}
	return { status: res.status, json };
};

/** Resolves true only on the "Use" button. */
function confirmServer(app: App, url: string): Promise<boolean> {
	return new Promise((resolve) => {
		let used = false;
		const modal = new Modal(app);
		modal.setTitle("Use this fast-pull server?");
		modal.contentEl.createEl("p", { text: new URL(url).host });
		new Setting(modal.contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => modal.close()))
			.addButton((b) =>
				b
					.setButtonText("Use")
					.setCta()
					.onClick(() => {
						used = true;
						modal.close();
					}),
			);
		modal.onClose = () => resolve(used);
		modal.open();
	});
}

export default class SyncOpenPlugin extends Plugin {
	settings: Settings = { ...DEFAULT_SETTINGS };
	waiter!: Waiter<import("obsidian").TFile>;
	private host!: ObsidianHost;
	private timeline = new Timeline(() => performance.now());
	private ready: Promise<void> = Promise.resolve();
	private nudger = new SyncNudger(this.app, () => performance.now());
	private fastPull: FastPull | null = null;

	async onload(): Promise<void> {
		this.timeline.loaded();
		this.loadFastPull();
		const host = (this.host = new ObsidianHost(
			this.app,
			() => this.timeline.mark("sync status"),
			() => this.fastPull,
			() => this.nudge("link"),
		));
		this.waiter = new Waiter(host, {
			recheckMs: 1000,
			indexWaitMs: 3000,
			showWaiting: DEFAULT_SETTINGS.showWaiting,
			onStep: (step) => this.timeline.mark(step),
		});

		// Registered before anything awaits. On a cold start the link can arrive before the workspace
		// is ready; onLayoutReady runs at once after that.
		this.registerObsidianProtocolHandler(ACTION, (params: ObsidianProtocolData) => {
			this.timeline.start();
			this.app.workspace.onLayoutReady(() => {
				this.timeline.mark("layout ready");
				void this.handle(params);
			});
		});
		this.registerObsidianProtocolHandler(SETUP_ACTION, (params: ObsidianProtocolData) => void this.setup(params));

		this.registerView(PREVIEW_VIEW, (leaf) => {
			const view = new PreviewView(leaf);
			view.onOpenLocal = (path) => this.openLocal(view, path);
			return view;
		});

		// Back in the foreground (an iPhone unlocking, a laptop waking): Sync's socket has likely
		// dropped and is sitting in its reconnect backoff. Clear it, and open the fast-pull connection.
		this.registerDomEvent(activeDocument, "visibilitychange", () => {
			if (activeDocument.visibilityState === "visible") this.resumed();
		});
		this.registerDomEvent(window, "focus", () => this.resumed());
		this.app.workspace.onLayoutReady(() => this.resumed());

		this.ready = this.loadSettings().then(() => this.waiter.setOptions({ showWaiting: this.settings.showWaiting }));
		await this.ready;
		this.addSettingTab(new SyncOpenSettingTab(this.app, this));

		this.addCommand({
			id: "copy-link",
			name: "Copy link that waits for sync",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file) return false;
				if (!checking) void this.copy(buildUri(this.app.vault.getName(), file.path));
				return true;
			},
		});

		this.addCommand({
			id: "copy-heading-link",
			name: "Copy link to the current heading that waits for sync",
			checkCallback: (checking) => {
				const view = this.app.workspace.getActiveViewOfType(MarkdownView);
				const file = view?.file;
				if (!view || !file) return false;
				const heading = headingAt(
					(this.app.metadataCache.getFileCache(file)?.headings ?? []).map((h) => ({ heading: h.heading, line: h.position.start.line })),
					view.editor.getCursor().line,
				);
				if (!heading) return false;
				if (!checking) void this.copy(buildUri(this.app.vault.getName(), file.path, headingSubpath(heading)));
				return true;
			},
		});

		this.addCommand({
			id: "copy-timing",
			name: "Copy timing of the last link",
			checkCallback: (checking) => {
				if (this.timeline.empty) return false;
				if (!checking) void this.copy(this.timeline.text(), "Timing copied");
				return true;
			},
		});

		this.addCommand({
			id: "stop-waiting",
			name: "Stop waiting for a linked note",
			checkCallback: (checking) => {
				if (!this.waiter.waiting) return false;
				if (!checking) {
					const label = this.waiter.waitingFor;
					this.waiter.stop("cancelled");
					new Notice(`Stopped waiting for ${label}`);
				}
				return true;
			},
		});
	}

	onunload(): void {
		this.waiter?.stop("cancelled");
	}

	private resumed(): void {
		this.nudge("resume");
		this.fastPull?.warm();
	}

	private nudge(why: string): void {
		if (this.nudger.nudge() === "nudged") this.timeline.mark(`sync nudged (${why})`);
	}

	/** The fast-pull config as stored on this device, filled in with blanks. */
	fastPullRaw(): FastPullConfig {
		let raw: unknown = null;
		try {
			raw = this.app.loadLocalStorage(FAST_PULL_KEY);
		} catch {
			raw = null;
		}
		const o = (typeof raw === "object" && raw !== null ? raw : {}) as Partial<FastPullConfig>;
		return { url: typeof o.url === "string" ? o.url : "", token: typeof o.token === "string" ? o.token : "" };
	}

	private loadFastPull(): void {
		const cfg = parseConfig(this.fastPullRaw());
		this.fastPull = cfg ? new FastPull(http, cfg, { setTimeout: (f, ms) => window.setTimeout(f, ms), clearTimeout: (id) => window.clearTimeout(id) }) : null;
	}

	/** Saves to this device's local storage only: Obsidian never syncs it, and it is not data.json. */
	setFastPull(cfg: FastPullConfig): void {
		const empty = !cfg.url.trim() && !cfg.token.trim();
		this.app.saveLocalStorage(FAST_PULL_KEY, empty ? null : { url: cfg.url.trim(), token: cfg.token.trim() });
		this.loadFastPull();
	}

	async testFastPull(): Promise<void> {
		const cfg = parseConfig(this.fastPullRaw());
		if (!cfg) {
			new Notice("Fast-pull needs an HTTPS server and a token");
			return;
		}
		const t = performance.now();
		try {
			const res = await requestUrl({ url: `${cfg.url}/v1/recent?limit=1`, headers: { Authorization: `Bearer ${cfg.token}` }, throw: false });
			const ms = Math.round(performance.now() - t);
			new Notice(res.status === 200 ? `Fast-pull works: ${ms} ms` : `Fast-pull answered ${res.status}`);
		} catch {
			new Notice("Fast-pull server did not answer");
		}
	}

	/**
	 * obsidian://sync-open-setup?server=URL&code=CODE trades a short-lived setup code for the token,
	 * so the token itself never sits in a link or a message.
	 */
	async setup(params: ObsidianProtocolData): Promise<void> {
		const url = (params.server ?? "").trim().replace(/\/+$/, "");
		const code = (params.code ?? "").trim();
		if (!/^https:\/\//i.test(url) || !code) {
			new Notice("This setup link is missing its server or code");
			return;
		}
		// A link can come from anyone: the person confirms the server before it sees their links.
		if (!(await confirmServer(this.app, url))) return;
		try {
			const res = await requestUrl({ url: `${url}/v1/pair?code=${encodeURIComponent(code)}`, throw: false });
			const token = res.status === 200 ? (res.json as { token?: unknown }).token : null;
			if (typeof token !== "string" || !parseConfig({ url, token })) {
				new Notice(`Setup code not accepted (${res.status})`);
				return;
			}
			this.setFastPull({ url, token });
			new Notice("Fast-pull is on for this device");
		} catch {
			new Notice("Fast-pull server did not answer");
		}
	}

	/** The preview's "this device's copy" button, or a restored preview: show the note itself. */
	private openLocal(view: PreviewView, path: string): void {
		const file: TFile | null = this.app.vault.getFileByPath(path);
		// Only leaving the copy the wait is showing ends the wait; a preview restored elsewhere does not.
		if (this.waiter.waiting && this.host.showsPreview(view.leaf)) this.waiter.stop("cancelled");
		if (file) void view.leaf.openFile(file);
		else view.leaf.detach();
	}

	async handle(params: ObsidianProtocolData): Promise<void> {
		await this.ready;
		const req = parseParams(params, { timeoutSeconds: this.settings.timeoutSeconds, pane: this.settings.pane });
		if (typeof req === "string") {
			new Notice(req);
			return;
		}
		await this.waiter.request(req);
	}

	private async copy(text: string, done = "Link copied"): Promise<void> {
		try {
			await navigator.clipboard.writeText(text);
			new Notice(done);
		} catch {
			new Notice(`Could not copy: ${text}`, 8000);
		}
	}

	async loadSettings(): Promise<void> {
		this.settings = normalizeSettings(await this.loadData());
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		this.waiter?.setOptions({ showWaiting: this.settings.showWaiting });
	}
}
