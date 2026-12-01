import { findBlock, norm, type Capture } from "./swap";

/**
 * The top of a block's first visible glyph, in viewport px. Glyph boxes ignore line-height and
 * padding, so the same text sits at the same place in the preview, Reading view and Live Preview.
 */
export function textTop(el: Element): number {
	const doc = el.ownerDocument;
	const walk = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
	const range = doc.createRange();
	for (let n = walk.nextNode(); n; n = walk.nextNode()) {
		const text = n.textContent ?? "";
		const i = text.search(/\S/);
		if (i < 0) continue;
		range.setStart(n, i);
		range.setEnd(n, i + 1);
		const r = range.getBoundingClientRect();
		if (r.width > 0 && r.height > 0) return r.top;
	}
	return el.getBoundingClientRect().top;
}

interface NoteView {
	containerEl: HTMLElement;
	getMode?(): string;
}

/** The note view's scroll area and its top-level blocks, in Reading view or the editor. */
function blocksOf(view: NoteView): { scroller: HTMLElement; blocks: Element[] } | null {
	const reading = view.getMode?.() === "preview";
	const scroller = view.containerEl.querySelector<HTMLElement>(reading ? ".markdown-reading-view .markdown-preview-view" : ".markdown-source-view .cm-scroller");
	if (!scroller) return null;
	const blocks = Array.from(scroller.querySelectorAll(reading ? ".markdown-preview-sizer > div" : ".cm-content > *"));
	return { scroller, blocks };
}

/** The block whose text, read on through the next ones, starts with the capture's words, nearest where it was. */
function find(blocks: Element[], scroller: HTMLElement, cap: Capture): Element | null {
	const top = scroller.getBoundingClientRect().top;
	const i = findBlock(
		blocks.map((b) => norm(b.textContent ?? "")),
		cap.key,
		blocks.map((b) => Math.abs(b.getBoundingClientRect().top - top - cap.offset)),
	);
	return i < 0 ? null : blocks[i];
}

const frame = () => new Promise<void>((r) => window.requestAnimationFrame(() => r()));

/**
 * After the note opens at the captured line, moves it so the captured block's text sits at the
 * same height it had in the preview. Live Preview styles headings a few hundred ms after it
 * opens, which moves text, so this keeps aligning until the text has held still for a while
 * (at least `minMs`, at most `maxMs`). It stops as soon as the person scrolls, taps or types.
 * Returns the last error in px.
 */
export async function restoreScroll(view: NoteView, cap: Capture, ready?: () => void, minMs = 450, maxMs = 1200): Promise<number | null> {
	const el = view.containerEl;
	if (!el?.isConnected) {
		ready?.();
		return null;
	}
	let touched = false;
	const stop = () => (touched = true);
	const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
	for (const e of events) el.addEventListener(e, stop, { passive: true, capture: true });
	const t0 = performance.now();
	let err: number | null = null;
	let still = 0;
	try {
		while (!touched && el.isConnected) {
			await frame();
			const t = performance.now() - t0;
			if (touched || t > maxMs) break;
			const got = blocksOf(view);
			const b = got && find(got.blocks, got.scroller, cap);
			if (!got || !b) continue;
			err = textTop(b) - got.scroller.getBoundingClientRect().top - cap.offset;
			if (Math.abs(err) < 1) {
				// Lined up: the cover over the swap can lift.
				ready?.();
				if (++still >= 3 && t >= minMs) break;
				continue;
			}
			still = 0;
			got.scroller.scrollTop += Math.round(err);
		}
	} finally {
		for (const e of events) el.removeEventListener(e, stop, { capture: true });
		ready?.();
	}
	return err;
}

/** Resolves once the note view shows its text, or after `maxMs`. */
export async function painted(view: NoteView, maxMs = 800): Promise<void> {
	const t0 = performance.now();
	while (performance.now() - t0 < maxMs) {
		await frame();
		const got = view.containerEl?.isConnected ? blocksOf(view) : null;
		if (got && got.blocks.some((b) => (b.textContent ?? "").trim())) return;
	}
}

/**
 * A still copy of the preview laid over the leaf while Obsidian builds the note view, which can
 * take a few empty frames on a phone. Returns the function that lifts it: a short fade, then gone.
 * It takes no input; any touch goes to the note under it, and lifts it.
 */
export function cover(leafEl: HTMLElement, viewEl: HTMLElement): () => void {
	const scroller = viewEl.querySelector(".sync-open-preview-body");
	const top = scroller?.scrollTop ?? 0;
	const wrap = leafEl.createDiv({ cls: "sync-open-cover" });
	const copy = viewEl.cloneNode(true) as HTMLElement;
	wrap.appendChild(copy);
	const sc = copy.querySelector(".sync-open-preview-body");
	if (sc) sc.scrollTop = top;
	let gone = false;
	// Obsidian empties the leaf when it puts the new view in: keep the cover on top until lifted.
	const keep = new MutationObserver(() => {
		if (gone || (wrap.isConnected && leafEl.lastElementChild === wrap)) return;
		leafEl.appendChild(wrap);
		// Re-inserting drops the scroll offset: put the copy back where the person was reading.
		if (sc) sc.scrollTop = top;
	});
	keep.observe(leafEl, { childList: true });
	const lift = () => {
		if (gone) return;
		gone = true;
		keep.disconnect();
		leafEl.removeEventListener("pointerdown", lift, true);
		leafEl.removeEventListener("wheel", lift, true);
		wrap.addClass("is-lifting");
		window.setTimeout(() => wrap.remove(), 150);
	};
	leafEl.addEventListener("pointerdown", lift, true);
	leafEl.addEventListener("wheel", lift, { capture: true, passive: true });
	return lift;
}
