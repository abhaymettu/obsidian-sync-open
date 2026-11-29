import { MarkdownView, Notice, Plugin, type ObsidianProtocolData } from "obsidian";
import { ObsidianHost } from "./host";
import { DEFAULT_SETTINGS, SyncOpenSettingTab, normalizeSettings, type Settings } from "./settings";
import { buildUri, headingAt, headingSubpath, parseParams } from "./target";
import { Timeline } from "./timing";
import { Waiter } from "./waiter";

export const ACTION = "sync-open";

export default class SyncOpenPlugin extends Plugin {
	settings: Settings = { ...DEFAULT_SETTINGS };
	waiter!: Waiter<import("obsidian").TFile>;
	private timeline = new Timeline(() => performance.now());
	private ready: Promise<void> = Promise.resolve();

	async onload(): Promise<void> {
		this.timeline.loaded();
		const host = new ObsidianHost(this.app, () => this.timeline.mark("sync status"));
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
