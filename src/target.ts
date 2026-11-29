/** Pure link parsing and building. No Obsidian imports, so tests run in plain Node. */

export type PaneMode = "current" | "tab" | "split" | "window";

export interface Target {
	/** Vault path or link name, as written in the link, without the subpath. */
	linkpath: string;
	/** "" or "#Heading" or "#^block". */
	subpath: string;
}

export interface Request {
	target: Target;
	timeoutMs: number;
	pane: PaneMode;
	create: boolean;
}

export interface Defaults {
	timeoutSeconds: number;
	pane: PaneMode;
}

export const MAX_TIMEOUT_SECONDS = 600;

/** Collapse repeated slashes and trim spaces and slashes at both ends, as Obsidian's normalizePath does. */
export function tidyPath(p: string): string {
	return p.replace(/\\/g, "/").replace(/\/+/g, "/").trim().replace(/^\/|\/$/g, "").trim();
}

/** Split "Folder/Note#Heading" into the path and "#Heading". */
export function parseTarget(file: string): Target {
	const i = file.indexOf("#");
	const raw = i < 0 ? file : file.slice(0, i);
	const subpath = i < 0 ? "" : file.slice(i);
	return { linkpath: tidyPath(raw), subpath: subpath === "#" ? "" : subpath };
}

/** Exact vault paths a link can mean: as written, and with ".md" added. */
export function candidatePaths(linkpath: string): string[] {
	if (!linkpath) return [];
	return /\.md$/i.test(linkpath) ? [linkpath] : [linkpath, `${linkpath}.md`];
}

const lastSegment = (p: string) => p.slice(p.lastIndexOf("/") + 1).toLowerCase();

/**
 * Whether a file that just appeared at `path` could be the one the link names. Obsidian resolves
 * links by file name, case-insensitively, so a match on the last segment is the cheap filter;
 * the full resolver runs only when it passes.
 */
export function mayMatch(linkpath: string, path: string): boolean {
	const want = lastSegment(linkpath);
	const got = lastSegment(path);
	return want !== "" && (got === want || got === `${want}.md`);
}

const PANES: readonly PaneMode[] = ["current", "tab", "split", "window"];

/** Turn the protocol parameters into a request. Returns a message instead when the link is unusable. */
export function parseParams(params: Record<string, string | undefined>, defaults: Defaults): Request | string {
	const file = params.file?.trim();
	if (!file) return "This link has no file to open.";
	const target = parseTarget(file);
	if (!target.linkpath) return "This link has no file to open.";
	// heading= wins over block=. Either may carry the # or #^ a link would have.
	const heading = params.heading?.trim().replace(/^#+/, "").trim();
	const block = params.block?.trim().replace(/^#?\^?/, "").trim();
	if (!target.subpath && heading) target.subpath = `#${heading}`;
	if (!target.subpath && block) target.subpath = `#^${block}`;

	let seconds = defaults.timeoutSeconds;
	const t = Number(params.timeout);
	if (params.timeout !== undefined && params.timeout !== "" && Number.isFinite(t) && t > 0) seconds = Math.min(t, MAX_TIMEOUT_SECONDS);

	let pane = defaults.pane;
	const p = (params.paneType ?? params.panetype ?? "").toLowerCase();
	if ((PANES as readonly string[]).includes(p)) pane = p as PaneMode;
	else if (params.newpane === "true") pane = "tab";
	else if (params.newpane === "false") pane = "current";

	return { target, timeoutMs: Math.round(seconds * 1000), pane, create: params.create === "true" };
}

/** A wait for a notice: tenths under 10 s ("0.3 s"), whole seconds above ("20 s"). */
export function formatSeconds(ms: number): string {
	const s = ms / 1000;
	const shown = s < 10 ? Math.round(s * 10) / 10 : Math.round(s);
	return `${shown} s`;
}

/** The display name of a link: its last path segment without ".md". */
export function labelOf(target: Target): string {
	const seg = target.linkpath.slice(target.linkpath.lastIndexOf("/") + 1).replace(/\.md$/i, "");
	const sub = target.subpath.replace(/^#\^?/, "");
	return sub ? `${seg} > ${sub}` : seg;
}

/** obsidian://sync-open?vault=V&file=F, with ".md" dropped and every part percent-encoded. */
export function buildUri(vault: string, path: string, subpath = ""): string {
	const file = path.replace(/\.md$/i, "") + subpath;
	return `obsidian://sync-open?vault=${encodeURIComponent(vault)}&file=${encodeURIComponent(file)}`;
}

export interface HeadingLike {
	heading: string;
	line: number;
}

/** The heading a cursor line sits under: the last heading at or above it. */
export function headingAt(headings: readonly HeadingLike[], line: number): string | null {
	let best: HeadingLike | null = null;
	for (const h of headings) if (h.line <= line && (!best || h.line >= best.line)) best = h;
	return best ? best.heading : null;
}

/**
 * A heading as Obsidian writes it in a link: characters that break link syntax become spaces,
 * then runs of spaces collapse.
 */
export function headingSubpath(heading: string): string {
	return `#${heading.replace(/[#|^[\]:\\]/g, " ").replace(/\s+/g, " ").trim()}`;
}
