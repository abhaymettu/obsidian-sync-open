# /// script
# requires-python = ">=3.10"
# dependencies = ["pillow>=10", "numpy>=1.26", "imageio-ffmpeg>=0.5"]
# ///
"""Record docs/demo.mp4 and docs/before-after.png from real Obsidian on a Mac.

    uv run scripts/record-real-demo.py                     # capture on the Mac over ssh, composite, check
    uv run scripts/record-real-demo.py --takes DIR         # composite saved takes again, no Mac
    uv run scripts/record-real-demo.py --frames kf         # also write six keyframes to kf/01.png ... kf/06.png

Capture. A throwaway vault (Ametrine theme, this build of Sync Open) is copied to the Mac and opened in the
installed Obsidian, started with a remote debugging port. Obsidian runs in its own mobile emulation
(app.emulateMobile) at a 320 x 693 phone viewport, 2.7x pixels. Each take opens Home, fires the link through
macOS `open`, and writes the note to disk 1.5 s after Obsidian shows its first notice, the way a sync client
would. Frames are back-to-back Page.captureScreenshot calls, each stamped with its time. Take one fires
obsidian://open, take two obsidian://sync-open. Afterwards emulation is switched off, obsidian.json is put
back byte for byte, the vault is deleted and Obsidian is started again without the debugging port.

Composite. The two takes are lined up on the moment of their first notice and placed side by side in plain
phone frames. Every pixel inside each screen is the captured Obsidian frame; the status bar glyphs sit in
the 59 px top inset Obsidian leaves empty, and the home indicator below the floating nav bar.

The run fails if a take is missing its notice, its note, its theme, the plugin or mobile emulation, if the
captured frame rate is too low, if a frame flickers, if the composited screen differs from its source frame,
or if the video's size, rate, frame count, codec, pixel format or atom order is off.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import math
import pathlib
import shlex
import subprocess
import sys
import tarfile
import urllib.request
import zipfile

import imageio_ffmpeg
import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = pathlib.Path(__file__).resolve().parent.parent
W, H, FPS = 1920, 1080, 60
LEAD = 0.8            # seconds of video before the link arrives
DURATION = 9.0
FRAMES = round(DURATION * FPS)
LAND = 1.5            # the note lands this long after the first notice
CSS_W, CSS_H, DPR = 320, 693, 2.7
SAFE_TOP, SAFE_BOTTOM = 59, 34   # Obsidian's emulated iPhone insets, CSS px
PORT = 9333
VAULT = "sync-open-real-demo"
MAC_DIR = "/tmp/sync-open-real-demo-rec"
CONFIG = "$HOME/Library/Application Support/obsidian"
CACHE = pathlib.Path.home() / ".cache" / "sync-open-render"

# Ametrine dark ground. State is carried by a shape and words; the two state colours are Okabe-Ito and
# differ in lightness (vermilion L* 55, sky blue L* 70). The sync event is Okabe-Ito yellow (L* 89).
BG = (12, 10, 20)
INK, DIM, FAINT = (240, 238, 246), (168, 162, 186), (92, 86, 112)
FAIL, OK, SYNC = (213, 94, 0), (86, 180, 233), (240, 228, 66)
BEZEL, RIM = (6, 6, 9), (58, 54, 72)

FONTS = {
	"inter": ("https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip", "9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e"),
	"mono": ("https://github.com/JetBrains/JetBrainsMono/releases/download/v2.304/JetBrainsMono-2.304.zip", "6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf"),
}
FONT_FILES = {
	"Medium": ("inter", "extras/ttf/Inter-Medium.ttf"),
	"SemiBold": ("inter", "extras/ttf/Inter-SemiBold.ttf"),
	"Mono": ("mono", "fonts/ttf/JetBrainsMono-Medium.ttf"),
}

# Short enough that Obsidian's reading view has nothing to scroll: the note opens with its title in view and
# the Today heading flashing, clear of the floating header and the status bar.
NOTE = """## Today
- [ ] Record the launch demo
- [ ] Reply to the forum thread
- [ ] Walk at 5
"""

VAULT_FILES = {
	"Home.md": """Start here each morning.

- [[Daily/2026-11-28|Yesterday]]
- [[Projects/Launch checklist]]
- [[Reading list]]

> [!tip] Plans for the day are written on the laptop and reach this phone by sync.
""",
	"Daily/2026-11-28.md": "## Done\n- Drafted the launch post\n",
	"Projects/Launch checklist.md": "## Open\n- [ ] Record the demo\n- [ ] Write the release notes\n",
	"Reading list.md": "- Thinking, Fast and Slow\n- The Design of Everyday Things\n",
	".obsidian/app.json": '{"showInlineTitle":true,"livePreview":true,"defaultViewMode":"preview"}\n',
	".obsidian/appearance.json": '{"cssTheme":"Ametrine","theme":"obsidian","baseFontSize":18,"enabledCssSnippets":["ios-scrollbars"]}\n',
	# iOS draws no resting scrollbar; the emulated phone on a Mac would show Chromium's.
	".obsidian/snippets/ios-scrollbars.css": ".is-mobile * { scrollbar-width: none; }\n.is-mobile ::-webkit-scrollbar { display: none; }\n",
	".obsidian/community-plugins.json": '["sync-open"]\n',
}

# One take, run with the Mac's own node (22 or later, for the global WebSocket).
TAKE_JS = r"""
import fs from 'fs';
import { spawnSync } from 'child_process';
const [mode, out, W, H, DPR, PORT, VAULT, NOTE_SRC, LAND] = process.argv.slice(2);
const PRE = 1.0, POST = 8.6;
fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true });
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const t = list.find(x => x.type === 'page' && x.url.startsWith('app://obsidian.md/index.html'));
const ws = new WebSocket(t.webSocketDebuggerUrl);
let id = 0; const pend = new Map(); const frames = [];
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
await new Promise(r => (ws.onopen = r));
const send = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => {
	const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
	if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
	return r.result?.result?.value;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
await send('Emulation.setDeviceMetricsOverride', { width: +W, height: +H, deviceScaleFactor: +DPR, mobile: true, screenWidth: +W, screenHeight: +H });
const state = await ev(`(async () => {
	const fs = require('fs'), path = require('path');
	const note = path.join(app.vault.adapter.getBasePath(), 'Daily', 'Morning plan.md');
	if (fs.existsSync(note)) fs.unlinkSync(note);
	for (let i = 0; i < 50 && app.vault.getAbstractFileByPath('Daily/Morning plan.md'); i++) await new Promise(r => setTimeout(r, 100));
	app.vault.setConfig('defaultViewMode', 'preview');
	document.querySelectorAll('.notice').forEach(n => n.remove());
	const leaves = []; app.workspace.iterateRootLeaves(l => leaves.push(l));
	leaves.slice(1).forEach(l => l.detach());
	await app.workspace.getLeaf(false).openFile(app.vault.getAbstractFileByPath('Home.md'), { active: true, state: { mode: 'preview' } });
	app.workspace.leftSplit?.collapse?.(); app.workspace.rightSplit?.collapse?.();
	window.__demo = { t0: null, landed: null, first: null };
	const src = ${JSON.stringify(fs.readFileSync(NOTE_SRC, 'utf8'))};
	const obs = new MutationObserver(() => {
		const n = document.querySelector('.notice');
		if (window.__demo.t0 || !n) return;
		window.__demo.t0 = performance.timeOrigin + performance.now();
		window.__demo.first = n.innerText;
		obs.disconnect();
		setTimeout(() => { fs.writeFileSync(note, src); window.__demo.landed = performance.timeOrigin + performance.now(); }, ${+LAND * 1000});
	});
	obs.observe(document.body, { childList: true, subtree: true });
	return { cls: document.body.className, w: innerWidth, h: innerHeight, dpr: devicePixelRatio, theme: app.customCss.theme,
		themeLoaded: [...document.querySelectorAll('style')].some(s => s.textContent.includes('Ametrine')) || !!app.customCss.theme,
		plugins: Object.keys(app.plugins.plugins), title: document.title,
		safeTop: getComputedStyle(document.body).getPropertyValue('--safe-area-inset-top').trim(),
		emulate: document.body.classList.contains('emulate-mobile'), active: app.workspace.getActiveFile()?.path };
})()`);
await sleep(1200);
let rec = true;
const loop = (async () => { while (rec) { const a = Date.now(); const r = await send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true }); frames.push({ ts: (a + Date.now()) / 2, data: r.result.data }); } })();
await sleep(PRE * 1000);
const uri = mode === 'open'
	? `obsidian://open?vault=${encodeURIComponent(VAULT)}&file=${encodeURIComponent('Daily/Morning plan')}`
	: `obsidian://sync-open?vault=${encodeURIComponent(VAULT)}&file=${encodeURIComponent('Daily/Morning plan#Today')}`;
const fired = Date.now();
spawnSync('open', ['-g', uri]);
await sleep(POST * 1000);
rec = false; await loop;
const demo = await ev(`({ ...window.__demo, active: app.workspace.getActiveFile()?.path, scroll: document.querySelector('.workspace-leaf.mod-active .markdown-preview-view')?.scrollTop ?? null })`);
const index = frames.map((f, i) => { const name = `f${String(i).padStart(4, '0')}.png`; fs.writeFileSync(`${out}/${name}`, Buffer.from(f.data, 'base64')); return { name, t: f.ts }; });
fs.writeFileSync(`${out}/take.json`, JSON.stringify({ mode, uri, fired, state, demo, frames: index }, null, 1));
console.log(JSON.stringify({ mode, frames: index.length, first: demo.first, active: demo.active }));
ws.close(); process.exit(demo.t0 ? 0 : 2);
"""

# Small CDP helper for setup and teardown: node cdp.mjs <port> <js expression>
CDP_JS = r"""
const [PORT, expr] = process.argv.slice(2);
for (let i = 0; i < 60; i++) {
	try {
		const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
		const t = list.find(x => x.type === 'page' && x.url.startsWith('app://obsidian.md/index.html'));
		if (t) {
			const ws = new WebSocket(t.webSocketDebuggerUrl);
			await new Promise(r => (ws.onopen = r));
			const res = await new Promise(r => { ws.onmessage = e => r(JSON.parse(e.data)); ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } })); });
			console.log(JSON.stringify(res.result?.result?.value ?? null)); ws.close(); process.exit(0);
		}
	} catch {}
	await new Promise(r => setTimeout(r, 500));
}
console.error('no Obsidian page on port ' + PORT); process.exit(1);
"""


def sh(host: str, script: str, check: bool = True, data: bytes | None = None) -> str:
	"""Run a bash script on the host. With data, the script is the ssh command and data is its stdin."""
	cmd = ["ssh", host, f"bash -c {shlex.quote(script)}"] if data is not None else ["ssh", host, "bash -s"]
	r = subprocess.run(cmd, input=(script.encode() if data is None else data), capture_output=True, timeout=600)
	if check and r.returncode != 0:
		sys.exit(f"ssh {host}: {r.stderr.decode()[-800:]}")
	return r.stdout.decode()


def cdp(host: str, expr: str) -> object:
	out = sh(host, f"cd {MAC_DIR} && node cdp.mjs {PORT} {shlex.quote(expr)}").strip()
	if not out:
		sys.exit(f"no answer from Obsidian for {expr[:60]}")
	return json.loads(out.splitlines()[-1])


def stage_tar() -> bytes:
	main_js = ROOT / "main.js"
	if not main_js.exists():
		subprocess.run(["npm", "run", "build"], cwd=ROOT, check=True)
	ametrine = pathlib.Path.home() / "code" / "obsidian-ametrine"
	files: dict[str, bytes] = {f"vault/{VAULT}/{k}": v.encode() for k, v in VAULT_FILES.items()}
	files[f"vault/{VAULT}/.obsidian/themes/Ametrine/theme.css"] = (ametrine / "theme.css").read_bytes()
	files[f"vault/{VAULT}/.obsidian/themes/Ametrine/manifest.json"] = (ametrine / "manifest.json").read_bytes()
	files[f"vault/{VAULT}/.obsidian/plugins/sync-open/main.js"] = main_js.read_bytes()
	files[f"vault/{VAULT}/.obsidian/plugins/sync-open/manifest.json"] = (ROOT / "manifest.json").read_bytes()
	files["morning-plan.md"] = NOTE.encode()
	files["take.mjs"] = TAKE_JS.encode()
	files["cdp.mjs"] = CDP_JS.encode()
	buf = io.BytesIO()
	with tarfile.open(fileobj=buf, mode="w:gz") as tar:
		for name, data in files.items():
			info = tarfile.TarInfo(name)
			info.size = len(data)
			tar.addfile(info, io.BytesIO(data))
	return buf.getvalue()


def capture(host: str, takes: pathlib.Path) -> None:
	sh(host, f"rm -rf {MAC_DIR} && mkdir -p {MAC_DIR} && tar -xzf - -C {MAC_DIR}", data=stage_tar())
	vault_path = sh(host, f"cd {MAC_DIR}/vault/{VAULT} && pwd -P").strip()
	if not vault_path.endswith(f"/vault/{VAULT}"):
		sys.exit(f"demo vault not staged on {host}: {vault_path!r}")
	backup = f'"{CONFIG}/obsidian.json.bak-record-real-demo"'
	sh(host, f"""
		set -e
		cp -p "{CONFIG}/obsidian.json" {backup}
		osascript -e 'quit app "Obsidian"'
		for i in $(seq 40); do pgrep -x Obsidian >/dev/null || break; sleep 0.25; done
		python3 - <<'EOF'
import json, os, time
p = os.path.expanduser("~/Library/Application Support/obsidian/obsidian.json")
d = json.load(open(p))
for v in d["vaults"].values(): v.pop("open", None)
d["vaults"]["5e0de4d3a0c1b2f9"] = {{"path": "{vault_path}", "ts": int(time.time() * 1000), "open": True}}
json.dump(d, open(p, "w"))
EOF
		open -a Obsidian --args --remote-debugging-port={PORT}
	""")
	try:
		sh(host, f"cd {MAC_DIR} && for i in $(seq 60); do curl -s localhost:{PORT}/json/list | grep -q index.html && break; sleep 0.5; done")
		cdp(host, "app.plugins.setEnable(true).then(() => app.plugins.enablePluginAndSave('sync-open')).then(() => 1)")
		if not cdp(host, "document.body.classList.contains('emulate-mobile')"):
			cdp(host, "(app.emulateMobile(true), 1)")
		sh(host, "sleep 3")
		# A reload at the phone viewport makes Obsidian pick its phone layout rather than the tablet one.
		sh(host, f"""cd {MAC_DIR} && node --input-type=module -e "
			const l = await (await fetch('http://127.0.0.1:{PORT}/json/list')).json();
			const t = l.find(x => x.type === 'page' && x.url.startsWith('app://obsidian.md/index.html'));
			const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
			ws.send(JSON.stringify({{ id: 1, method: 'Emulation.setDeviceMetricsOverride', params: {{ width: {CSS_W}, height: {CSS_H}, deviceScaleFactor: {DPR}, mobile: true, screenWidth: {CSS_W}, screenHeight: {CSS_H} }} }}));
			await new Promise(r => setTimeout(r, 300));
			ws.send(JSON.stringify({{ id: 2, method: 'Runtime.evaluate', params: {{ expression: 'location.reload()' }} }}));
			await new Promise(r => setTimeout(r, 300)); process.exit(0);" && sleep 4""")
		cls = cdp(host, "document.body.className")
		if "is-phone" not in str(cls) or "emulate-mobile" not in str(cls):
			sys.exit(f"Obsidian is not in phone emulation: {cls}")
		for mode in ("open", "sync-open"):
			print(sh(host, f"cd {MAC_DIR} && node take.mjs {mode} {MAC_DIR}/takes/{mode} {CSS_W} {CSS_H} {DPR} {PORT} {VAULT} {MAC_DIR}/morning-plan.md {LAND}").strip())
		takes.mkdir(parents=True, exist_ok=True)
		raw = subprocess.run(["ssh", host, f"tar -cf - -C {MAC_DIR}/takes ."], capture_output=True, check=True, timeout=1800).stdout
		with tarfile.open(fileobj=io.BytesIO(raw)) as tar:
			tar.extractall(takes, filter="data")
	finally:
		restore(host, backup)


def restore(host: str, backup: str) -> None:
	try:
		cdp(host, "(app.emulateMobile(false), 1)")
		sh(host, "sleep 3")
		print("emulation after switch-off:", cdp(host, "[document.body.classList.contains('emulate-mobile'), localStorage.getItem('EmulateMobile')]"))
	except (SystemExit, Exception) as e:
		print(f"could not switch emulation off: {e}", file=sys.stderr)
	out = sh(host, f"""
		osascript -e 'quit app "Obsidian"'
		for i in $(seq 40); do pgrep -x Obsidian >/dev/null || break; sleep 0.25; done
		mv -f {backup} "{CONFIG}/obsidian.json"
		rm -f "{CONFIG}/5e0de4d3a0c1b2f9.json"
		rm -rf {MAC_DIR}
		open -a Obsidian
		sleep 4
		pgrep -fl Obsidian | grep -c remote-debugging || true
		cat "{CONFIG}/obsidian.json"
	""", check=False)
	lines = out.strip().splitlines()
	print(f"Mac restored: remote-debugging processes {lines[0] if lines else '?'}; obsidian.json {lines[-1] if lines else '?'}")


# ---------------------------------------------------------------- composite

def fetch_fonts() -> dict[str, pathlib.Path]:
	CACHE.mkdir(parents=True, exist_ok=True)
	out = {}
	for name, (pack, member) in FONT_FILES.items():
		dest = CACHE / pathlib.Path(member).name
		if not dest.exists():
			url, sha = FONTS[pack]
			zpath = CACHE / f"{pack}.zip"
			if not zpath.exists():
				zpath.write_bytes(urllib.request.urlopen(url).read())
			if hashlib.sha256(zpath.read_bytes()).hexdigest() != sha:
				sys.exit(f"{zpath}: sha256 mismatch")
			with zipfile.ZipFile(zpath) as z:
				dest.write_bytes(z.read(member))
		out[name] = dest
	return out


class Take:
	def __init__(self, folder: pathlib.Path):
		self.dir = folder
		self.meta = json.loads((folder / "take.json").read_text())
		self.t0 = self.meta["demo"]["t0"]
		self.times = np.array([f["t"] for f in self.meta["frames"]], dtype=float)
		self.names = [f["name"] for f in self.meta["frames"]]
		self._cache: dict[int, Image.Image] = {}

	def index_at(self, tau: float) -> int:
		"""The last frame captured at or before tau seconds after the first notice."""
		k = int(np.searchsorted(self.times, self.t0 + tau * 1000, side="right")) - 1
		return max(0, k)

	def screen(self, k: int, size: tuple[int, int]) -> Image.Image:
		if k not in self._cache:
			if len(self._cache) > 8:
				self._cache.pop(next(iter(self._cache)))
			self._cache[k] = Image.open(self.dir / self.names[k]).convert("RGB").resize(size, Image.LANCZOS)
		return self._cache[k]


# Layout, 1080p px.
SCR_W, SCR_H = 420, round(420 * CSS_H / CSS_W)   # 420 x 910
SCALE = SCR_W / CSS_W                               # 1.3125 video px per CSS px
BEZ = 12
PH_W, PH_H = SCR_W + 2 * BEZ, SCR_H + 2 * BEZ
PH_Y = H - PH_H - 22
CX = (W // 2 - 340, W // 2 + 340)
SCR_R, PH_R = 56, 56 + BEZ
SS = 4


def rounded_mask(w: int, h: int, r: int) -> Image.Image:
	m = Image.new("L", (w * SS, h * SS), 0)
	ImageDraw.Draw(m).rounded_rectangle((0, 0, w * SS - 1, h * SS - 1), r * SS, fill=255)
	return m.resize((w, h), Image.LANCZOS)


def status_overlay(fonts) -> Image.Image:
	"""iOS status bar and home indicator, drawn in the insets Obsidian leaves empty."""
	o = Image.new("RGBA", (SCR_W * SS, SCR_H * SS), (0, 0, 0, 0))
	d = ImageDraw.Draw(o)
	s = SCR_W / 393 * SS               # iPhone points: the screen is 393 pt wide
	inset = SAFE_TOP * SCALE * SS
	cy = inset * 0.47
	# Dynamic Island
	iw, ih = 124 * s, 36 * s
	d.rounded_rectangle((SCR_W * SS / 2 - iw / 2, cy - ih / 2, SCR_W * SS / 2 + iw / 2, cy + ih / 2), ih / 2, fill=(0, 0, 0, 255))
	# time
	f = ImageFont.truetype(str(fonts["SemiBold"]), round(17 * s))
	d.text((48 * s, cy), "9:41", font=f, fill=INK + (255,), anchor="lm")
	# signal, wifi, battery
	x = SCR_W * SS - 30 * s
	bw, bh = 25 * s, 12 * s
	d.rounded_rectangle((x - bw, cy - bh / 2, x, cy + bh / 2), 3.5 * s, outline=INK + (110,), width=round(1.1 * s))
	d.rounded_rectangle((x - bw + 2 * s, cy - bh / 2 + 2 * s, x - 2 * s - (bw - 4 * s) * 0.2, cy + bh / 2 - 2 * s), 2 * s, fill=INK + (255,))
	d.rounded_rectangle((x + 1.2 * s, cy - 2.2 * s, x + 2.6 * s, cy + 2.2 * s), 1 * s, fill=INK + (110,))
	x -= bw + 7 * s
	for i, r in enumerate((10.5, 7, 3.5)):
		box = (x - 8 * s - r * s, cy + 4.5 * s - r * s, x - 8 * s + r * s, cy + 4.5 * s + r * s)
		if i < 2:
			d.arc(box, 225, 315, fill=INK + (255,), width=round(2.2 * s))
		else:
			d.pieslice(box, 225, 315, fill=INK + (255,))
	x -= 24 * s
	for i in range(4):
		hh = (4 + 2.6 * i) * s
		d.rounded_rectangle((x - 17 * s + i * 4.6 * s, cy + 5.5 * s - hh, x - 17 * s + i * 4.6 * s + 3 * s, cy + 5.5 * s), 1 * s, fill=INK + (255,))
	# home indicator, 8 pt above the bottom edge
	hw, hh = 134 * s, 5 * s
	d.rounded_rectangle((SCR_W * SS / 2 - hw / 2, SCR_H * SS - 8 * s - hh, SCR_W * SS / 2 + hw / 2, SCR_H * SS - 8 * s), hh / 2, fill=INK + (235,))
	return o.resize((SCR_W, SCR_H), Image.LANCZOS)


def phone_layer() -> Image.Image:
	"""Bezel and side buttons for one phone, transparent where the screen goes."""
	pad = 6
	o = Image.new("RGBA", ((PH_W + 2 * pad) * SS, (PH_H + 2 * pad) * SS), (0, 0, 0, 0))
	d = ImageDraw.Draw(o)
	p = pad * SS
	for y0, y1, side in ((150, 182, 0), (230, 292, 0), (306, 368, 0), (248, 340, 1)):
		x = p - 3 * SS if side == 0 else p + PH_W * SS
		d.rounded_rectangle((x, p + y0 * SS, x + 3 * SS, p + y1 * SS), 1.5 * SS, fill=RIM + (255,))
	d.rounded_rectangle((p, p, p + PH_W * SS - 1, p + PH_H * SS - 1), PH_R * SS, fill=BEZEL + (255,), outline=RIM + (255,), width=round(1.6 * SS))
	d.rounded_rectangle((p + BEZ * SS, p + BEZ * SS, p + (BEZ + SCR_W) * SS - 1, p + (BEZ + SCR_H) * SS - 1), SCR_R * SS, fill=(0, 0, 0, 0))
	return o.resize((PH_W + 2 * pad, PH_H + 2 * pad), Image.LANCZOS)


def ease_out(x: float) -> float:
	x = min(1.0, max(0.0, x))
	return 1 - (1 - x) ** 3


def mixc(c1, c2, p):
	return tuple(round(a + (b - a) * p) for a, b in zip(c1, c2))


def draw_cross(d, cx, cy, r, col, w):
	d.line((cx - r, cy - r, cx + r, cy + r), fill=col, width=w)
	d.line((cx - r, cy + r, cx + r, cy - r), fill=col, width=w)


def draw_check(d, cx, cy, r, col, w):
	d.line((cx - r, cy + r * 0.05, cx - r * 0.3, cy + r * 0.7, cx + r, cy - r * 0.7), fill=col, width=w, joint="curve")


class Chrome:
	"""Everything outside the two screens: ground, labels, the center clock. Drawn at 2x and scaled down."""

	def __init__(self, fonts):
		self.fonts = fonts
		self.f = {k: ImageFont.truetype(str(fonts[n]), s * 2) for k, (n, s) in {
			"uri": ("Mono", 30), "state": ("Medium", 24), "clock": ("Mono", 30), "small": ("Medium", 20)}.items()}

	def frame(self, tau: float) -> Image.Image:
		img = Image.new("RGB", (W * 2, H * 2), BG)
		d = ImageDraw.Draw(img)
		landed = ease_out((tau - LAND) / 0.35)
		for cx, uri, col, shape, result in (
			(CX[0], "obsidian://open", FAIL, draw_cross, "Stays on Home"),
			(CX[1], "obsidian://sync-open", OK, draw_check, "Opens at Today"),
		):
			y = 48
			tw = d.textlength(uri, font=self.f["uri"])
			x0 = cx * 2 - (tw + 56) / 2
			d.ellipse((x0, y * 2 - 14, x0 + 28, y * 2 + 14), fill=col)
			d.text((x0 + 56, y * 2), uri, font=self.f["uri"], fill=INK, anchor="lm")
			# result line, appears when the note lands
			if landed > 0:
				ry = 94 * 2 + (1 - landed) * 12
				c = mixc(BG, col, landed)
				ink = mixc(BG, INK, landed)
				rw = d.textlength(result, font=self.f["state"])
				rx = cx * 2 - (rw + 44) / 2
				shape(d, rx + 14, ry, 11, c, 5)
				d.text((rx + 44, ry), result, font=self.f["state"], fill=ink, anchor="lm")
		# center clock, seconds since the link arrived
		cx, cy = W, (PH_Y + PH_H / 2) * 2
		if tau < 0:
			label, sub, col = "", "", DIM
		else:
			label, sub, col = f"{math.floor(min(tau, 9.9) * 10 + 1e-6) / 10:.1f} s", "since the tap", DIM
		d.text((cx, cy - 110), label, font=self.f["clock"], fill=INK, anchor="mm")
		d.text((cx, cy - 50), sub, font=self.f["small"], fill=DIM, anchor="mm")
		if landed > 0:
			c = mixc(BG, SYNC, landed)
			ink = mixc(BG, INK, landed)
			yy = cy + 60
			# sync glyph: two arcs with arrowheads
			r = 28
			d.arc((cx - r, yy - r, cx + r, yy + r), 200, 340, fill=c, width=7)
			d.arc((cx - r, yy - r, cx + r, yy + r), 20, 160, fill=c, width=7)
			d.polygon(((cx + r + 11, yy - 14), (cx + r - 11, yy - 14), (cx + r, yy + 2)), fill=c)
			d.polygon(((cx - r - 11, yy + 14), (cx - r + 11, yy + 14), (cx - r, yy - 2)), fill=c)
			d.text((cx, yy + 80), "note synced", font=self.f["small"], fill=ink, anchor="mm")
			d.text((cx, yy + 126), "at 1.5 s", font=self.f["small"], fill=mixc(BG, DIM, landed), anchor="mm")
		return img.resize((W, H), Image.LANCZOS)


def compose(takes: dict[str, Take], fonts, frame_dir: pathlib.Path | None, out: pathlib.Path, still: pathlib.Path) -> list[str]:
	problems: list[str] = []
	chrome = Chrome(fonts)
	mask = rounded_mask(SCR_W, SCR_H, SCR_R)
	bezel = phone_layer()
	overlay = status_overlay(fonts)
	ov_alpha = np.asarray(overlay.split()[3])
	bz_alpha = np.asarray(bezel.split()[3])[6 + BEZ:6 + BEZ + SCR_H, 6 + BEZ:6 + BEZ + SCR_W]
	inner = (np.asarray(mask) == 255) & (ov_alpha == 0) & (bz_alpha == 0)
	if inner.mean() < 0.9:
		problems.append(f"only {inner.mean():.0%} of the screen is left to the capture")
	ff = imageio_ffmpeg.get_ffmpeg_exe()
	enc = subprocess.Popen(
		[ff, "-y", "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
		 "-c:v", "libx264", "-profile:v", "high", "-preset", "slow", "-crf", "15", "-pix_fmt", "yuv420p",
		 "-movflags", "+faststart", str(out)],
		stdin=subprocess.PIPE,
	)
	keys = {round(t * FPS): n for n, t in enumerate((0.4, 0.95, 1.7, 2.32, 3.4, 8.7), 1)}
	still_at = round(4.0 * FPS)
	prev: list[np.ndarray] = []
	diffs: list[float] = []
	chrome_cache: dict[int, Image.Image] = {}
	for i in range(FRAMES):
		tau = i / FPS - LEAD
		# The chrome changes every frame only while the result lines fade in; the clock ticks in tenths.
		ck = tau if LAND - 0.05 < tau < LAND + 0.5 else (math.floor(tau * 10 + 1e-6) / 10 if tau >= 0 else -1.0)
		if ck not in chrome_cache:
			if len(chrome_cache) > 4:
				chrome_cache.pop(next(iter(chrome_cache)))
			chrome_cache[ck] = chrome.frame(ck)
		img = chrome_cache[ck].copy()
		for side, mode in enumerate(("open", "sync-open")):
			take = takes[mode]
			k = take.index_at(tau)
			scr = take.screen(k, (SCR_W, SCR_H)).copy()
			src = np.asarray(scr)
			scr.paste(overlay, (0, 0), overlay)
			x = CX[side] - PH_W // 2
			img.paste(scr, (x + BEZ, PH_Y + BEZ), mask)
			img.paste(bezel, (x - 6, PH_Y - 6), bezel)
			# The screen inside the bezel must be the captured frame wherever no status glyph sits.
			got = np.asarray(img.crop((x + BEZ, PH_Y + BEZ, x + BEZ + SCR_W, PH_Y + BEZ + SCR_H)))
			if i % 30 == 0 and np.abs(got[inner].astype(int) - src[inner].astype(int)).max() > 0:
				problems.append(f"frame {i}: {mode} screen differs from its captured frame")
		raw = img.tobytes()
		assert enc.stdin
		enc.stdin.write(raw)
		sm = np.asarray(img.resize((240, 135), Image.BILINEAR), dtype=float)
		prev.append(sm)
		if len(prev) == 3:
			a0, a1, a2 = prev
			d01, d12, d02 = (np.abs(a0 - a1).mean(), np.abs(a1 - a2).mean(), np.abs(a0 - a2).mean())
			diffs.append(d01)
			if d01 > 1.5 and d12 > 1.5 and d02 < 0.25 * min(d01, d12):
				problems.append(f"frame {i - 1}: flicker (in {d01:.2f}, out {d12:.2f}, across {d02:.2f})")
			prev.pop(0)
		if i == still_at:
			img.save(still, optimize=True)
		if frame_dir and i in keys:
			frame_dir.mkdir(parents=True, exist_ok=True)
			img.save(frame_dir / f"{keys[i]:02d}.png")
	assert enc.stdin
	enc.stdin.close()
	if enc.wait() != 0:
		problems.append("ffmpeg failed")
	print(f"composite: {FRAMES} frames; largest frame-to-frame change {max(diffs):.2f}")
	return problems


def check_takes(takes: dict[str, Take]) -> list[str]:
	p: list[str] = []
	for mode, t in takes.items():
		s, dm = t.meta["state"], t.meta["demo"]
		gaps = np.diff(t.times)
		span = (t.times[-1] - t.t0) / 1000
		fps = 1000 / gaps.mean()
		need = {
			"mobile emulation": s["emulate"] and "is-mobile" in s["cls"] and "is-phone" in s["cls"],
			"Ametrine theme": s["theme"] == "Ametrine",
			"Sync Open loaded": "sync-open" in s["plugins"],
			"Obsidian window": "Obsidian" in s["title"],
			f"{CSS_W}x{CSS_H} viewport": (s["w"], s["h"]) == (CSS_W, CSS_H),
			"note lands 1.5 s after the notice": dm["landed"] and abs(dm["landed"] - t.t0 - LAND * 1000) < 60,
			"lead-in before the link": (t.t0 - t.times[0]) / 1000 > LEAD,
			"tail after the link": span > DURATION - LEAD,
			"20+ captured fps": fps >= 20,
		}
		# iOS shows no resting scrollbar: on every 15th frame the video shows, the screen's right edge
		# must match the column just inside it.
		used = sorted({t.index_at(i / FPS - LEAD) for i in range(0, FRAMES, 15)})
		bars = []
		for k in used:
			g = np.asarray(Image.open(t.dir / t.names[k]).convert("L"), dtype=float)
			rows = slice(g.shape[0] // 4, g.shape[0] * 3 // 4)
			if abs(g[rows, -10:].mean() - g[rows, -40:-30].mean()) >= 6:
				bars.append(k)
		need["no resting scrollbar"] = not bars
		if bars:
			print(f"take {mode}: scrollbar on captured frames {bars[:8]}")
		if mode == "open":
			need["File not found notice"] = "not found" in (dm["first"] or "")
			need["stays on Home"] = dm["active"] == "Home.md"
		else:
			need["Waiting for sync notice"] = (dm["first"] or "").startswith("Waiting for sync: Morning plan")
			need["opens the note"] = dm["active"] == "Daily/Morning plan.md"
		print(f"take {mode}: {len(t.times)} frames, {fps:.1f} fps captured, longest gap {gaps.max():.0f} ms, notice {dm['first']!r}, ends on {dm['active']}")
		p += [f"take {mode}: no {k}" for k, ok in need.items() if not ok]
	return p


def check_video(mp4: pathlib.Path) -> list[str]:
	ff = imageio_ffmpeg.get_ffmpeg_exe()
	info = subprocess.run([ff, "-hide_banner", "-i", str(mp4)], capture_output=True, text=True).stderr
	head = mp4.read_bytes()[:4096]
	frames_out = subprocess.run([ff, "-hide_banner", "-i", str(mp4), "-map", "0:v", "-f", "null", "-"], capture_output=True, text=True).stderr
	n = int(frames_out.rsplit("frame=", 1)[1].split()[0])
	want = {
		"h264 (High)": "h264 (High)" in info,
		"yuv420p": "yuv420p" in info,
		f"{W}x{H}": f"{W}x{H}" in info,
		f"{FPS} fps": f" {FPS} fps" in info,
		f"{FRAMES} frames": n == FRAMES,
		"moov before mdat (faststart)": 0 <= head.find(b"moov") < (head.find(b"mdat") if b"mdat" in head else 1 << 30),
	}
	print(f"{mp4}: {n} frames, {n / FPS:.2f} s, {mp4.stat().st_size // 1024} KB; " + ", ".join(want))
	return [f"video: not {k}" for k, ok in want.items() if not ok]


def main() -> None:
	ap = argparse.ArgumentParser()
	ap.add_argument("--host", default="mac", help="ssh host of the Mac running Obsidian")
	ap.add_argument("--takes", help="composite these saved takes instead of capturing")
	ap.add_argument("--work", default=str(CACHE / "takes"), help="where a fresh capture is saved")
	ap.add_argument("--frames", help="also write six keyframes into this folder")
	ap.add_argument("--out", default=str(ROOT / "docs"))
	a = ap.parse_args()
	takes_dir = pathlib.Path(a.takes or a.work)
	if not a.takes:
		capture(a.host, takes_dir)
	takes = {m: Take(takes_dir / m) for m in ("open", "sync-open")}
	problems = check_takes(takes)
	out = pathlib.Path(a.out)
	out.mkdir(parents=True, exist_ok=True)
	mp4 = out / "demo.mp4"
	problems += compose(takes, fetch_fonts(), pathlib.Path(a.frames) if a.frames else None, mp4, out / "before-after.png")
	problems += check_video(mp4)
	if problems:
		print("\n".join(problems[:40]), file=sys.stderr)
		sys.exit(f"{len(problems)} problems")
	print("checks pass")


if __name__ == "__main__":
	main()
