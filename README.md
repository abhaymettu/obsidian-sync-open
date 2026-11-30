# Sync Open for Obsidian

An `obsidian://sync-open` link opens a note that has not reached the device yet. The link waits for the sync tool to deliver the note, then opens it at the linked heading or block. The core `obsidian://open` link resolves once, when it arrives, and fails with *File not found*.

<p align="center">
  <img src="docs/before-after.png" alt="Obsidian on two phones, captured from the real app. Left, obsidian://open: a File not found notice, and Home stays open after the note syncs. Right, obsidian://sync-open: a Waiting for sync notice, then the note opens at its Today heading." width="760">
</p>

The case is common on a phone. A note written on a laptop is linked from a message, a calendar event or a Shortcut. The tap cold-starts Obsidian, the link runs before sync has pulled the note, and the note appears in the sidebar a moment later. [Demo video](docs/demo.mp4).

## Links

```
obsidian://sync-open?vault=Notes&file=Daily%2F2026-11-29%23Today
```

| parameter | value |
|---|---|
| `vault` | vault name. Obsidian routes the link to it |
| `file` | note path or name, with or without `.md`; resolved like a wikilink. May end in `#Heading` or `#^block` |
| `heading`, `block` | the same subpath as separate parameters, used when `file` has none. A leading `#` or `#^` is dropped; `heading` wins if both are given |
| `timeout` | seconds to wait before giving up. Default from settings; capped at 600 |
| `paneType` | `current`, `tab`, `split` or `window`; `window` opens a tab on mobile. `newpane=true` is read as `tab`, `newpane=false` as `current` |
| `create` | `true` creates an empty note at the path if the wait runs out. Off by default |

A note already on the device opens with no delay; for a heading link whose headings are not indexed yet, within 120 ms. A missing note starts a wait:

1. One notice, *Waiting for sync: Morning plan > Today*. A newer link replaces the wait and the notice.
2. With Obsidian Sync, the plugin asks Sync to reconnect now. After a phone locks or a laptop sleeps, Sync's connection drops and its next try can be 10 to 30 s away; the link, and Obsidian coming back to the foreground, clear that wait.
3. The plugin listens for vault `create` and `rename` events, since sync tools often write a temporary file and rename it into place, and for Obsidian Sync status changes. For tools that write without an event it re-checks at 50, 150, 300, 550, 950 and 1550 ms, then once a second.
4. The note opens as soon as it lands: 13 to 22 ms after the file write in a live test on macOS. For a heading or block link, the plugin holds the open up to 120 ms for the note's headings to be indexed, so it lands at the subpath in one move. If indexing takes longer, the note opens at once and jumps to the subpath when its headings are in, up to 3 s after arrival.
5. On timeout: one notice, *Still not synced after 20 s: Morning plan*. Every listener and timer is removed.

The wait does not end when Obsidian opens its start page or last tab during a cold start. It ends on arrival, on timeout, on a newer link, on a click on the notice, or on *Stop waiting for a linked note*.

The plugin opens the file it found, not a link text. Right after a sync write, Obsidian's link index can lag the vault, and opening by link text then creates an empty duplicate note. No note is created unless the link says `create=true`.

Any tool that writes into the vault folder works: Obsidian Sync, iCloud Drive, Syncthing, Remotely Save, Obsidian Git.

## Fast-pull (optional)

A server you run that can read your vault answers in about 0.1 s, well before sync delivers the note. With one set, a link to a note that is missing, or older than the server's copy, shows the server's copy read-only at once, with a small *Latest copy · syncing…* tag in the corner. When sync writes the note, the preview turns into the note itself in place: same title, Properties and spacing, at the spot you scrolled to. If you are mid-scroll, it waits for your finger to lift and the page to settle.

The plugin never writes the server's copy to disk. A copy written beside sync turns into a sync conflict if the note changes again before sync catches up; in a test against Obsidian Sync, the merge doubled a line and sent the damaged note to every device.

The server, any HTTPS host:

| request | answer |
|---|---|
| `GET /v1/note?path=<link path>` with `Authorization: Bearer <token>` | `{"path", "content", "sha256", "mtimeMs"}`; `304` when `If-None-Match: "<sha256>"` matches |
| `GET /v1/health` | `200`, no auth. Opens the connection on resume |
| `GET /v1/recent?limit=1` with the token | `200`. Used by *Test* |
| `GET /v1/pair?code=<code>` | `{"token"}` for a short-lived setup code |

Set it up under *Settings → Sync Open*, or with a setup link, `obsidian://sync-open-setup?server=https://host/path&code=CODE`, which asks before it uses the server. The server and token are kept in this device's local storage: not in `data.json`, not synced.

## Commands

| command | does |
|---|---|
| Copy link that waits for sync | copies a `sync-open` link to the active note |
| Copy link to the current heading that waits for sync | the same, at the heading above the cursor |
| Stop waiting for a linked note | ends a wait |
| Copy timing of the last link | copies when the last link arrived, when the workspace was ready, the first 12 Sync status changes, and when the note was found and opened, in ms since Obsidian started |

## Settings

| setting | default |
|---|---|
| Wait up to | 20 s, from 5 to 120 |
| Show a notice while waiting | on |
| Open in | current tab |
| Fast-pull server, token | none; kept on this device |

## Install

**Community plugins.** [Sync Open](https://community.obsidian.md/plugins/sync-open) is in the store: *Settings → Community plugins → Browse*, search *Sync Open*.

**Manually.** Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/abhaymettu/obsidian-sync-open/releases/latest) into `<vault>/.obsidian/plugins/sync-open/`, then enable *Sync Open* under *Settings → Community plugins*.

A device without the plugin does not know the `sync-open` action. Install it on every device that opens these links. With Obsidian Sync, *Sync → Installed community plugins* carries it to the others.

## Prior art

| route | note not on the device yet |
|---|---|
| `obsidian://open` | *File not found*. No retry |
| [Advanced URI](https://github.com/Vinzent03/obsidian-advanced-uri) | opens by link text, which creates an empty note at the path; the empty note then races the real one through sync ([issue 40](https://github.com/Vinzent03/obsidian-advanced-uri/issues/40)). A wait for sync was requested in [issue 218](https://github.com/Vinzent03/obsidian-advanced-uri/issues/218) and not built |
| Actions URI | returns an error callback. No wait |
| Shortcuts *Wait N seconds* | a fixed guess; no help for a link tapped in Messages or Mail |

Forum reports: [113385](https://forum.obsidian.md/t/113385), [116920](https://forum.obsidian.md/t/116920), [63293](https://forum.obsidian.md/t/63293).

## Privacy

The plugin reads vault events and file paths. It writes only to the clipboard, on the copy commands. It makes no network requests unless a fast-pull server is set; then it sends that server the path of each linked note, and nothing else.

## Development

MIT licensed. To build and check:

```sh
npm install
npm run check    # tsc, eslint (eslint-plugin-obsidianmd), vitest, scripts/check-guidelines.mjs
npm run build    # main.js
```
