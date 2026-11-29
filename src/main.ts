import { MarkdownView, Notice, Plugin, type ObsidianProtocolData } from "obsidian";
import { ObsidianHost } from "./host";
import { DEFAULT_SETTINGS, SyncOpenSettingTab, normalizeSettings, type Settings } from "./settings";
import { buildUri, headingAt, headingSubpath, parseParams } from "./target";
import { Waiter } from "./waiter";

export const ACTION = "sync-open";

export default class SyncOpenPlugin extends Plugin {
	settings: Settings = { ...DEFAULT_SETTINGS };
	waiter!: Waiter<import("obsidian").TFile>;

	async onload(): Promise<void> {
		await this.loadSettings();
		this.waiter = new Waiter(new ObsidianHost(this.app), { recheckMs: 1000, indexWaitMs: 3000, showWaiting: this.settings.showWaiting });
		this.addSettingTab(new SyncOpenSettingTab(this.app, this));

		// On a cold start the link can arrive before the workspace is ready; onLayoutReady runs at once after that.
		this.registerObsidianProtocolHandler(ACTION, (params: ObsidianProtocolData) => {
			this.app.workspace.onLayoutReady(() => void this.handle(params));
		});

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
		const req = parseParams(params, { timeoutSeconds: this.settings.timeoutSeconds, pane: this.settings.pane });
		if (typeof req === "string") {
			new Notice(req);
			return;
		}
		await this.waiter.request(req);
	}

	private async copy(uri: string): Promise<void> {
		try {
			await navigator.clipboard.writeText(uri);
			new Notice("Link copied");
		} catch {
			new Notice(`Could not copy the link: ${uri}`, 8000);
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
