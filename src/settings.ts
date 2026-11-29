import { PluginSettingTab, Setting, type App, type SettingDefinitionItem } from "obsidian";
import type { PaneMode } from "./target";
import type SyncOpenPlugin from "./main";

export interface Settings {
	timeoutSeconds: number;
	showWaiting: boolean;
	pane: PaneMode;
}

export const DEFAULT_SETTINGS: Settings = { timeoutSeconds: 20, showWaiting: true, pane: "current" };

export function normalizeSettings(raw: unknown): Settings {
	const s: Settings = { ...DEFAULT_SETTINGS, ...(typeof raw === "object" && raw !== null ? (raw as Partial<Settings>) : {}) };
	const t = Number(s.timeoutSeconds);
	s.timeoutSeconds = Number.isFinite(t) ? Math.min(120, Math.max(5, t)) : DEFAULT_SETTINGS.timeoutSeconds;
	s.showWaiting = s.showWaiting !== false;
	s.pane = s.pane === "tab" ? "tab" : "current";
	return s;
}

const TEXT = {
	wait: { name: "Wait up to", desc: "Seconds to wait for a linked note that has not reached this device yet. A link can set its own." },
	notice: { name: "Show a notice while waiting", desc: "Click the notice to stop waiting." },
	pane: { name: "Open in", desc: "Where a linked note opens. A link can choose its own pane." },
};
const PANE_OPTIONS = { current: "Current tab", tab: "New tab" };

export class SyncOpenSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private readonly plugin: SyncOpenPlugin,
	) {
		super(app, plugin);
	}

	/** Obsidian 1.13 and later render these, and list them in settings search. */
	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{ ...TEXT.wait, control: { type: "slider", key: "timeoutSeconds", min: 5, max: 120, step: 5 } },
			{ ...TEXT.notice, control: { type: "toggle", key: "showWaiting" } },
			{ ...TEXT.pane, control: { type: "dropdown", key: "pane", options: PANE_OPTIONS } },
		];
	}

	getControlValue(key: string): unknown {
		return (this.plugin.settings as unknown as Record<string, unknown>)[key];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		Object.assign(this.plugin.settings, normalizeSettings({ ...this.plugin.settings, [key]: value }));
		await this.plugin.saveSettings();
	}

	/** Fallback for Obsidian before 1.13. */
	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const s = this.plugin.settings;
		new Setting(containerEl)
			.setName(TEXT.wait.name)
			.setDesc(TEXT.wait.desc)
			.addSlider((sl) => sl.setLimits(5, 120, 5).setValue(s.timeoutSeconds).onChange((v) => this.setControlValue("timeoutSeconds", v)));
		new Setting(containerEl)
			.setName(TEXT.notice.name)
			.setDesc(TEXT.notice.desc)
			.addToggle((t) => t.setValue(s.showWaiting).onChange((v) => this.setControlValue("showWaiting", v)));
		new Setting(containerEl)
			.setName(TEXT.pane.name)
			.setDesc(TEXT.pane.desc)
			.addDropdown((d) => d.addOptions(PANE_OPTIONS).setValue(s.pane).onChange((v) => this.setControlValue("pane", v)));
	}
}
