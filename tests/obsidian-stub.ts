/** The runtime values src/host.ts takes from obsidian, for tests. */
export const Platform = { isMobile: false };
export function normalizePath(p: string): string {
	return p.replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}
export const notices: { message: string; duration: number; hidden: boolean }[] = [];
export class Notice {
	containerEl = { addEventListener: () => undefined };
	private n: { message: string; duration: number; hidden: boolean };
	constructor(message: string, duration = 5000) {
		this.n = { message, duration, hidden: false };
		notices.push(this.n);
	}
	hide(): void {
		this.n.hidden = true;
	}
}
/** Events with on/offref, counting live refs. */
export class Events {
	refs = new Map<object, { name: string; cb: (...a: unknown[]) => unknown }>();
	on(name: string, cb: (...a: unknown[]) => unknown): object {
		const ref = {};
		this.refs.set(ref, { name, cb });
		return ref;
	}
	offref(ref: object): void {
		this.refs.delete(ref);
	}
	trigger(name: string, ...a: unknown[]): void {
		for (const r of [...this.refs.values()]) if (r.name === name) r.cb(...a);
	}
}
export class PluginSettingTab {}
export class Setting {}
export class ItemView {
	contentEl = {};
	constructor(public leaf: unknown) {}
	setState(): Promise<void> {
		return Promise.resolve();
	}
}
export function parseYaml(): unknown {
	return null;
}
export function setIcon(): void {}
export const MarkdownRenderer = { render: () => Promise.resolve() };
export function requestUrl(): Promise<never> {
	return Promise.reject(new Error("no network in tests"));
}
