const SYNC_STATUS = "sync status";

/** When each step of the last link happened, so a slow open can be read off the device. Pure; no Obsidian imports. */
export class Timeline {
	private loadedAt: number | null = null;
	private marks: [string, number][] = [];

	/** `now` is milliseconds since the app started (performance.now in Obsidian). */
	constructor(private now: () => number) {}

	loaded(): void {
		this.loadedAt = this.now();
	}

	/** A new link: forget the last one. */
	start(): void {
		this.marks = [["link received", this.now()]];
	}

	mark(step: string): void {
		if (this.marks.length === 0) return;
		// Sync can report many status changes in a long wait; the first 12 tell the story. Every other step is kept.
		if (step === SYNC_STATUS && this.marks.filter(([s]) => s === SYNC_STATUS).length >= 12) return;
		this.marks.push([step, this.now()]);
	}

	get empty(): boolean {
		return this.marks.length === 0;
	}

	text(): string {
		const rows: [string, number][] = this.loadedAt === null ? [...this.marks] : [["plugin loaded", this.loadedAt], ...this.marks];
		const width = Math.max(...rows.map(([s]) => s.length));
		const lines = rows.map(([s, t]) => `${s.padEnd(width)}  ${Math.round(t)}`);
		const opened = this.marks.find(([s]) => s === "opened");
		const tail = opened ? [`link to open: ${Math.round(opened[1] - this.marks[0][1])} ms`] : [];
		return ["Sync Open timing, ms since Obsidian started", ...lines, ...tail].join("\n");
	}
}
