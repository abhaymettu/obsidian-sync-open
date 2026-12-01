/**
 * The pieces of the preview-to-note swap that need no DOM: frontmatter, property rows, the map
 * from rendered blocks to source lines, where to open the note, and when the swap may happen.
 */

/** The swap waits this long after the last scroll, so it never lands mid-gesture. */
export const IDLE_MS = 300;
/** It waits at most this long for a gesture to end. */
export const IDLE_CAP_MS = 5000;

export interface Frontmatter {
	/** The YAML between the fences, or null when the note has none. */
	yaml: string | null;
	body: string;
	/** The line (0-based) of the full text on which the body starts. */
	bodyLine: number;
}

/** Frontmatter as Obsidian reads it: a `---` first line, closed by the next `---` line. */
export function splitFrontmatter(text: string): Frontmatter {
	const none = { yaml: null, body: text, bodyLine: 0 };
	const lines = text.split("\n");
	if (lines[0]?.replace(/\r$/, "").trimEnd() !== "---") return none;
	for (let i = 1; i < lines.length; i++) {
		if (lines[i].replace(/\r$/, "").trimEnd() !== "---") continue;
		const yaml = lines
			.slice(1, i)
			.map((l) => l.replace(/\r$/, ""))
			.join("\n");
		return { yaml, body: lines.slice(i + 1).join("\n").replace(/\r\n/g, "\n"), bodyLine: i + 1 };
	}
	return none;
}

export type PropType = "text" | "multitext" | "tags" | "aliases" | "checkbox" | "number" | "date" | "datetime";

export interface PropRow {
	key: string;
	type: PropType;
	values: string[];
}

/** The icon Obsidian's Properties block shows for each type. */
export const PROP_ICON: Record<PropType, string> = {
	text: "lucide-text",
	multitext: "lucide-list",
	tags: "lucide-tags",
	aliases: "lucide-forward",
	checkbox: "lucide-check-square",
	number: "lucide-binary",
	date: "lucide-calendar",
	datetime: "lucide-clock",
};

const TYPES = new Set<string>(Object.keys(PROP_ICON));
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

function inferType(key: string, v: unknown): PropType {
	const k = key.toLowerCase();
	if (k === "tags" || k === "tag") return "tags";
	if (k === "aliases" || k === "alias") return "aliases";
	if (k === "cssclasses") return "multitext";
	if (Array.isArray(v)) return "multitext";
	if (typeof v === "boolean") return "checkbox";
	if (typeof v === "number") return "number";
	if (typeof v === "string" && DATE.test(v)) return "date";
	if (typeof v === "string" && DATETIME.test(v)) return "datetime";
	return "text";
}

/** A link in a property shows as its alias, or its target. */
function display(v: unknown): string {
	const s = typeof v === "string" ? v : typeof v === "object" && v !== null ? JSON.stringify(v) : String(v);
	const link = /^\[\[([^\]|]*)(?:\|([^\]]*))?\]\]$/.exec(s.trim());
	return link ? (link[2] ?? link[1]) : s;
}

/**
 * One row per property, typed the way Obsidian's Properties block shows it. `assigned` gives the
 * vault's own type for a key, when it has one.
 */
export function propertyRows(data: unknown, assigned?: (key: string) => string | null | undefined): PropRow[] {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return [];
	return Object.entries(data as Record<string, unknown>).map(([key, v]) => {
		const given = assigned?.(key);
		const type: PropType = given && TYPES.has(given) ? (given as PropType) : inferType(key, v);
		const list = v === null || v === undefined ? [] : Array.isArray(v) ? v : [v];
		let values = list.filter((x) => x !== null && x !== undefined).map(display);
		if (type === "tags") values = values.map((t) => t.replace(/^#/, ""));
		return { key, type, values };
	});
}

const MARK = /^(?:>\s?|#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|\[[ xX/-]\]\s+|\[![^\]]*\][+-]?\s*)/;

/**
 * A block's text reduced to words, so a source line and its rendered text compare equal:
 * markers, links, tags and punctuation go, case folds.
 */
export function norm(s: string): string {
	const lines = s.split("\n").map((line) => {
		let l = line
			.replace(/!?\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2")
			.replace(/!?\[\[([^\]]*)\]\]/g, (_m, t: string) => t.replace(/^#/, ""))
			.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/<[^>]+>/g, " ")
			.trim();
		for (let prev = ""; prev !== l; ) {
			prev = l;
			l = l.replace(MARK, "");
		}
		return l;
	});
	return lines
		.join(" ")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

/** How much of a block's text identifies it. */
const KEY_LEN = 24;

export interface SourceBlock {
	/** 0-based line in the body. */
	line: number;
	/** The block's first words, as `norm` reads them. */
	key: string;
}

/** Where each block of the body starts: after a blank line, at a heading, at a code fence. */
export function sourceBlocks(body: string): SourceBlock[] {
	const lines = body.split("\n");
	const out: SourceBlock[] = [];
	let cur: { line: number; text: string[] } | null = null;
	let fence: string | null = null;
	const close = () => {
		if (cur) out.push({ line: cur.line, key: norm(cur.text.join("\n")).slice(0, KEY_LEN * 2) });
		cur = null;
	};
	lines.forEach((raw, i) => {
		const l = raw.trimEnd();
		if (fence !== null) {
			if (l.trim().startsWith(fence)) {
				fence = null;
				close();
			} else cur!.text.push(l);
			return;
		}
		// Math opened and closed on one line is a block of its own, not an open fence.
		if (/^\s*\$\$.*\S.*\$\$\s*$/.test(l)) {
			close();
			cur = { line: i, text: [l.replace(/\$\$/g, "")] };
			close();
			return;
		}
		const f = /^\s*(`{3,}|~{3,}|\$\$)/.exec(l);
		if (f) {
			close();
			fence = f[1]!;
			cur = { line: i, text: [] };
			return;
		}
		if (!l.trim()) return close();
		const heading = /^#{1,6}\s/.test(l);
		if (heading || !cur) {
			close();
			cur = { line: i, text: [l] };
			if (heading) close();
			return;
		}
		cur.text.push(l);
	});
	close();
	return out;
}

function keysMatch(a: string, b: string): boolean {
	const n = Math.min(a.length, b.length, KEY_LEN);
	return n >= 3 && a.slice(0, n) === b.slice(0, n);
}

/**
 * The source line of each rendered block, given each block's `norm` text, matched in order.
 * A block it cannot place (a rule, an image, math) gets null.
 */
export function mapBlocks(keys: string[], blocks: SourceBlock[]): (number | null)[] {
	let j = 0;
	return keys.map((k) => {
		for (let i = j; i < Math.min(blocks.length, j + 30); i++) {
			if (keysMatch(k, blocks[i].key)) {
				j = i + 1;
				return blocks[i].line;
			}
		}
		return null;
	});
}

/**
 * The index of the block whose text, read on through the blocks after it, starts with `key`.
 * Live Preview has one block per line, so a list is several blocks and a heading can share its
 * first words with a list item: reading on tells them apart. Ties go to the smallest `dist`.
 * `texts` are `norm` texts. -1 if none matches.
 */
export function findBlock(texts: string[], key: string, dist: number[]): number {
	const want = key.slice(0, KEY_LEN);
	let best = -1;
	for (let i = 0; i < texts.length; i++) {
		if (texts[i].length < 3) continue;
		let got = texts[i];
		for (let j = i + 1; got.length < want.length && j < texts.length; j++) if (texts[j]) got += " " + texts[j];
		const n = Math.min(want.length, got.length);
		if (n < 3 || got.slice(0, n) !== want.slice(0, n)) continue;
		if (best < 0 || dist[i] < dist[best]) best = i;
	}
	return best;
}

/** Live Preview shows every blank line; the preview mimics up to this many above a block. */
export const MAX_GAP = 6;

/** The blank lines right above each block's source line (0-based in the body), capped at MAX_GAP. */
export function blankBefore(body: string, lines: (number | null)[]): number[] {
	const src = body.split("\n");
	return lines.map((line) => {
		if (line === null) return 0;
		let n = 0;
		for (let i = line - 1; i >= 0 && !src[i].trim(); i--) n++;
		return Math.min(n, MAX_GAP);
	});
}

/** Where the person is reading in the preview, taken just before the swap. */
export interface Capture {
	/** Source line of the topmost visible block, or null if it could not be placed. */
	line: number | null;
	/** That block's first words, to find it again in the note. */
	key: string;
	/** Its text's distance from the top of the scroll area, in px. */
	offset: number;
	/** Whether the person moved the preview from where it opened. */
	scrolled: boolean;
	/** Whether the preview opened at the link's heading (it found the heading). */
	atSubpath: boolean;
}

/** Whether the note should be lined up with the copy: it was scrolled, or it sat at the link's heading. */
export function aligns(cap: Capture | null): boolean {
	return !!cap && (cap.scrolled || cap.atSubpath);
}

/**
 * The note's ephemeral state for the swap: the source line the copy showed, when it was scrolled
 * or sat at the link's heading (a line, not the heading, so a late index cannot leave it at the
 * top); else the heading for Obsidian to find; else nothing, the top.
 */
export function openState(subpath: string, cap: Capture | null): { scroll: number } | { subpath: string } | null {
	if (cap && aligns(cap) && cap.line !== null) return { scroll: cap.line };
	return subpath ? { subpath } : null;
}

export interface Clock {
	now(): number;
	setTimeout(fn: () => void, ms: number): number;
	clearTimeout(id: number): void;
}

/**
 * Knows whether the preview is being touched or scrolled. `whenIdle` resolves once no pointer
 * is down and no scroll has come for IDLE_MS, or after IDLE_CAP_MS whatever happens.
 */
export class IdleGate {
	private down_ = new Set<string>();
	private lastScroll = -Infinity;
	private movedWhileDown = false;
	private waiters = new Set<() => void>();

	constructor(private clock: Clock) {}

	get busy(): boolean {
		return this.down_.size > 0 || this.clock.now() - this.lastScroll < IDLE_MS;
	}

	down(id: string): void {
		if (this.down_.size === 0) this.movedWhileDown = false;
		this.down_.add(id);
		this.poke();
	}

	up(id: string): void {
		if (!this.down_.delete(id)) return;
		// A lift after a drag starts momentum, which scrolls on: wait it out. A tap swaps at once.
		if (this.down_.size === 0 && this.movedWhileDown) this.lastScroll = this.clock.now();
		this.poke();
	}

	scrolled(): void {
		this.lastScroll = this.clock.now();
		if (this.down_.size) this.movedWhileDown = true;
		this.poke();
	}

	private poke(): void {
		for (const w of [...this.waiters]) w();
	}

	/** `onEnd` receives a function that ends the wait at once and clears its timers. */
	whenIdle(onEnd?: (drop: () => void) => void): Promise<void> {
		const { clock } = this;
		return new Promise((resolve) => {
			let timer: number | null = null;
			let cap: number | null = null;
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				if (timer !== null) clock.clearTimeout(timer);
				if (cap !== null) clock.clearTimeout(cap);
				this.waiters.delete(check);
				resolve();
			};
			const check = () => {
				if (done) return;
				if (timer !== null) clock.clearTimeout(timer);
				timer = null;
				if (this.down_.size) return;
				const quiet = clock.now() - this.lastScroll;
				if (quiet >= IDLE_MS) finish();
				else timer = clock.setTimeout(check, IDLE_MS - quiet);
			};
			onEnd?.(finish);
			check();
			if (done) return;
			this.waiters.add(check);
			cap = clock.setTimeout(finish, IDLE_CAP_MS);
		});
	}
}
