# AGENTS.md

Notes for a coding agent working in this repository.

## Layout

| file | holds |
|---|---|
| `src/target.ts` | link parameters, path normalization, the `sync-open` URI builder, heading subpaths. Pure, no Obsidian imports. |
| `src/waiter.ts` | one wait at a time: resolve, listen, re-check, supersede, cancel, time out, open. Talks to Obsidian only through the `Host` interface. |
| `src/host.ts` | the `Host` for a running Obsidian: vault and metadata events, Obsidian Sync status (feature-detected), notices, opening a file |
| `src/settings.ts` | settings and their tab |
| `src/fastpull.ts` | the optional fast-pull client: config check, fetch with timeout and ETag, newer-or-caught-up tests. Pure |
| `src/nudge.ts` | asks Obsidian Sync to reconnect now: clears its backoff, then `requestSync`. Feature-detected, throttled |
| `src/preview.ts` | the read-only preview of a server copy, built from Reading view's classes with the inline title and Properties; its saved state holds the path only |
| `src/swap.ts` | the preview-to-note swap without DOM: frontmatter, property rows, block-to-line map, where to open, the idle gate. Pure |
| `src/anchor.ts` | the swap's DOM side: glyph heights, lining the note up with the copy, the still cover over the leaf |
| `src/timing.ts` | the timeline behind *Copy timing of the last link*. Pure |
| `src/main.ts` | plugin entry: protocol handler, commands |
| `tests/fake-host.ts` | an in-memory `Host` with fake timers, used by the waiter tests |

## Rules that hold the design together

- Open the resolved `TFile` with `leaf.openFile`. Never `openLinkText` for a file that just arrived: the link index can lag the vault, and `openLinkText` then creates an empty duplicate note.
- Create a note only on `create=true`, and only after the wait ran out.
- One wait at a time. A newer link supersedes the older wait. Opening a note by hand, or the start page Obsidian opens during a cold start, does not cancel it.
- Every listener, interval and timeout a wait adds is removed when it ends, whatever the outcome. The waiter tests count live listeners and timers after each outcome.
- Internal Obsidian APIs (the Sync plugin's status events) are feature-detected and optional. The plugin must work with any sync tool that writes into the vault folder.
- The bundle runs on mobile: no Node built-ins. Network requests go only to the fast-pull server the user set, through `requestUrl`.
- Never write a fast-pull copy into the vault. Show it in the preview and let sync write the file: a second writer makes sync conflicts.
- The fast-pull server and token live in `app.saveLocalStorage`, never in `data.json`, notices or the console.
- UI text is sentence case; `eslint-plugin-obsidianmd` enforces it.
- The swap from preview to note keeps the reading position: it waits until the copy is not touched or scrolled (`IdleGate`), opens the note at the captured source line, then lines the captured block's text up to the pixel. Nothing in the preview may take layout room that the note does not (the status tag floats).

## Checks

```sh
npm run check    # tsc, eslint with zero warnings, vitest, scripts/check-guidelines.mjs
```

A change to waiting, opening or the preview also needs a run in a real Obsidian: a link to a missing note, the note written into the vault folder a few seconds later, and a cold start with the link passed at launch.

A change to `styles.css` or to the preview's header needs `npm run build && OBSIDIAN=<obsidian binary> node scripts/check-pill.mjs`: it opens a copy in a real Obsidian, desktop and phone layout, and checks that the pill sits inside the leaf, clear of the header, the status bar and the floating tab bar, and that the tab carries the note's name. Obsidian's CSS variables differ between versions and form factors (1.15.1 sets the navbar ones only under `.is-mobile`), so a style can be valid and still put the pill off screen.

`npm run check` runs in node with no DOM, so it never runs `src/anchor.ts` or the preview's DOM code. A change to the swap needs the real-Obsidian swap cases too: the copy scrolled, at the top and at a link's heading, in desktop and phone layouts, measuring the reading position before and after and any blank frames.
