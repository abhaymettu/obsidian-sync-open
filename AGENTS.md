# AGENTS.md

Notes for a coding agent working in this repository.

## Layout

| file | holds |
|---|---|
| `src/target.ts` | link parameters, path normalization, the `sync-open` URI builder, heading subpaths. Pure, no Obsidian imports. |
| `src/waiter.ts` | one wait at a time: resolve, listen, re-check, supersede, cancel, time out, open. Talks to Obsidian only through the `Host` interface. |
| `src/host.ts` | the `Host` for a running Obsidian: vault and metadata events, Obsidian Sync status (feature-detected), notices, opening a file |
| `src/settings.ts` | settings and their tab |
| `src/timing.ts` | the timeline behind *Copy timing of the last link*. Pure |
| `src/main.ts` | plugin entry: protocol handler, commands |
| `tests/fake-host.ts` | an in-memory `Host` with fake timers, used by the waiter tests |

## Rules that hold the design together

- Open the resolved `TFile` with `leaf.openFile`. Never `openLinkText` for a file that just arrived: the link index can lag the vault, and `openLinkText` then creates an empty duplicate note.
- Create a note only on `create=true`, and only after the wait ran out.
- One wait at a time. A newer link supersedes the older wait. Opening a note by hand, or the start page Obsidian opens during a cold start, does not cancel it.
- Every listener, interval and timeout a wait adds is removed when it ends, whatever the outcome. The waiter tests count live listeners and timers after each outcome.
- Internal Obsidian APIs (the Sync plugin's status events) are feature-detected and optional. The plugin must work with any sync tool that writes into the vault folder.
- The bundle runs on mobile: no Node built-ins. No network requests.
- UI text is sentence case; `eslint-plugin-obsidianmd` enforces it.

## Checks

```sh
npm run check    # tsc, eslint with zero warnings, vitest, scripts/check-guidelines.mjs
```

A change to waiting or opening also needs a run in a real Obsidian: a link to a missing note, the note written into the vault folder a few seconds later, and a cold start with the link passed at launch.
