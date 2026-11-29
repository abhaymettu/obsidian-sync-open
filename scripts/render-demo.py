# /// script
# requires-python = ">=3.10"
# dependencies = ["pillow>=10", "imageio-ffmpeg>=0.5"]
# ///
"""Render docs/demo.mp4 (1920x1080, 60 fps, H.264 High, yuv420p, faststart) and docs/before-after.png.

    uv run scripts/render-demo.py            # render both, then check them
    uv run scripts/render-demo.py --frames kf  # also write six keyframes to kf/01.png ... kf/06.png

Two phones, one link each, tapped on a cold start before sync has pulled the note. Left: obsidian://open
says File not found and stays put when the note lands. Right: obsidian://sync-open waits, then opens the
note at its heading. Every frame is drawn at 2x and scaled down. Fonts (Inter, JetBrains Mono; both OFL)
are fetched once into ~/.cache/sync-open-render and checked by sha256.

The run fails if a text box leaves its container, if a frame flickers (a frame unlike both neighbours
that are alike), or if the video's size, rate, frame count, codec, pixel format or atom order is off.
"""
from __future__ import annotations

import argparse
import hashlib
import math
import pathlib
import subprocess
import sys
import urllib.request
import zipfile
from multiprocessing import Pool

import imageio_ffmpeg
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageStat

ROOT = pathlib.Path(__file__).resolve().parent.parent
W, H, FPS, SS = 1920, 1080, 60, 2
DURATION = 9.6
FRAMES = round(DURATION * FPS)

FONTS = {
	"inter": ("https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip", "9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e"),
	"mono": ("https://github.com/JetBrains/JetBrainsMono/releases/download/v2.304/JetBrainsMono-2.304.zip", "6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf"),
}
FILES = {
	"Regular": ("inter", "extras/ttf/Inter-Regular.ttf"),
	"Medium": ("inter", "extras/ttf/Inter-Medium.ttf"),
	"SemiBold": ("inter", "extras/ttf/Inter-SemiBold.ttf"),
	"Bold": ("inter", "extras/ttf/Inter-Bold.ttf"),
	"Mono": ("mono", "fonts/ttf/JetBrainsMono-Medium.ttf"),
}
CACHE = pathlib.Path.home() / ".cache" / "sync-open-render"

# Ametrine dark: violet ground, gold kept for the brand line. Meaning is carried by a shape and words;
# the two state colours are Okabe-Ito and differ in lightness (vermilion L* 55, sky blue L* 70).
BG0, BG1 = (14, 11, 22), (30, 22, 46)
INK, DIM, FAINT = (240, 238, 246), (168, 162, 186), (98, 92, 116)
SCREEN, BAR, ROW, EDGE = (24, 22, 30), (32, 30, 40), (40, 37, 50), (64, 58, 82)
VIOLET, GOLD = (152, 122, 255), (230, 159, 0)
FAIL, OK = (213, 94, 0), (86, 180, 233)
BUBBLE_IN = (44, 42, 52)

# Timeline, seconds.
T_TAP, T_LAUNCH, T_NOTICE, T_LAND, T_RESULT, T_END = 0.55, 0.95, 1.35, 2.85, 3.35, 6.6


def fetch_fonts() -> dict[str, pathlib.Path]:
	CACHE.mkdir(parents=True, exist_ok=True)
	out = {}
	for name, (pack, member) in FILES.items():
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


FONT_PATHS: dict[str, pathlib.Path] = {}
_font_cache: dict[tuple[str, int], ImageFont.FreeTypeFont] = {}


def font(weight: str, size: float) -> ImageFont.FreeTypeFont:
	key = (weight, round(size * SS))
	if key not in _font_cache:
		_font_cache[key] = ImageFont.truetype(str(FONT_PATHS[weight]), key[1])
	return _font_cache[key]


# Easing: cubic-bezier curves solved for x, as CSS does.
def bezier(x1: float, y1: float, x2: float, y2: float):
	def at(t: float, a: float, b: float) -> float:
		return 3 * a * (1 - t) ** 2 * t + 3 * b * (1 - t) * t**2 + t**3

	def ease(x: float) -> float:
		if x <= 0:
			return 0.0
		if x >= 1:
			return 1.0
		lo, hi = 0.0, 1.0
		for _ in range(40):
			mid = (lo + hi) / 2
			if at(mid, x1, x2) < x:
				lo = mid
			else:
				hi = mid
		return at((lo + hi) / 2, y1, y2)

	return ease


EASE_OUT = bezier(0.23, 1, 0.32, 1)
EASE_IN_OUT = bezier(0.77, 0, 0.175, 1)
EASE_DRAWER = bezier(0.32, 0.72, 0, 1)


def prog(t: float, start: float, dur: float, ease=EASE_OUT) -> float:
	return ease((t - start) / dur)


def lerp(a: float, b: float, p: float) -> float:
	return a + (b - a) * p


def mix(c1, c2, p):
	return tuple(round(lerp(a, b, p)) for a, b in zip(c1, c2))


class Canvas:
	"""A 2x RGBA layer with drawing in 1080p units, and a record of every text box for the layout check."""

	def __init__(self, w: float, h: float, fill=(0, 0, 0, 0)):
		self.w, self.h = w, h
		self.img = Image.new("RGBA", (round(w * SS), round(h * SS)), fill)
		self.d = ImageDraw.Draw(self.img)
		self.boxes: list[tuple[str, tuple[float, float, float, float], tuple[float, float, float, float]]] = []

	def rrect(self, x, y, w, h, r, fill=None, outline=None, width: float = 0):
		self.d.rounded_rectangle([x * SS, y * SS, (x + w) * SS - 1, (y + h) * SS - 1], r * SS, fill=fill, outline=outline, width=round(width * SS))

	def circle(self, cx, cy, r, fill=None, outline=None, width: float = 0):
		self.d.ellipse([(cx - r) * SS, (cy - r) * SS, (cx + r) * SS, (cy + r) * SS], fill=fill, outline=outline, width=round(width * SS))

	def line(self, pts, fill, width):
		self.d.line([(x * SS, y * SS) for x, y in pts], fill=fill, width=round(width * SS), joint="curve")

	def text(self, x, y, s, weight, size, fill, anchor="la", box=None):
		"""Draw text; `box` (x, y, w, h) is the container it must stay inside."""
		f = font(weight, size)
		self.d.text((x * SS, y * SS), s, font=f, fill=fill, anchor=anchor)
		l, t, r, b = self.d.textbbox((x * SS, y * SS), s, font=f, anchor=anchor)
		bb = (l / SS, t / SS, r / SS, b / SS)
		self.boxes.append((s, bb, box or (0, 0, self.w, self.h)))
		return bb

	def width(self, s, weight, size) -> float:
		return self.d.textlength(s, font=font(weight, size)) / SS

	def paste(self, other: "Canvas", x, y, alpha=1.0, scale=1.0):
		img = other.img
		if scale != 1.0:
			img = img.resize((max(1, round(img.width * scale)), max(1, round(img.height * scale))), Image.LANCZOS)
			x += other.w * (1 - scale) / 2
			y += other.h * (1 - scale) / 2
		if alpha < 1.0:
			a = img.getchannel("A").point(lambda v: round(v * alpha))
			img = img.copy()
			img.putalpha(a)
		self.img.alpha_composite(img, (round(x * SS), round(y * SS)))
		for s, bb, box in other.boxes:
			self.boxes.append((s, (bb[0] + x, bb[1] + y, bb[2] + x, bb[3] + y), (box[0] + x, box[1] + y, box[2], box[3])))


def mark(c: Canvas, cx, cy, r, kind: str, t: float = 0.0):
	"""A cross, a check, or a spinner in a filled circle. The shape carries the meaning."""
	if kind == "fail":
		c.circle(cx, cy, r, fill=FAIL)
		k = r * 0.42
		c.line([(cx - k, cy - k), (cx + k, cy + k)], INK, r * 0.2)
		c.line([(cx + k, cy - k), (cx - k, cy + k)], INK, r * 0.2)
	elif kind == "ok":
		c.circle(cx, cy, r, fill=OK)
		c.line([(cx - r * 0.45, cy + r * 0.02), (cx - r * 0.12, cy + r * 0.36), (cx + r * 0.48, cy - r * 0.34)], (14, 20, 30), r * 0.2)
	else:
		c.circle(cx, cy, r, outline=EDGE, width=r * 0.18)
		a0 = (t * 360 * 1.1) % 360
		c.d.arc([(cx - r) * SS, (cy - r) * SS, (cx + r) * SS, (cy + r) * SS], a0, a0 + 100, fill=OK, width=round(r * 0.18 * SS))


SW, SH, SR = 460, 846, 58  # phone screen
FILES_LIST = ["Daily", "Projects", "Reading list", "Inbox"]


def messages(uri: str, t: float) -> Canvas:
	c = Canvas(SW, SH, SCREEN + (255,))
	c.circle(SW / 2, 118, 34, fill=(70, 64, 90))
	c.text(SW / 2, 118, "S", "SemiBold", 30, INK, "mm")
	c.text(SW / 2, 172, "Sam", "Medium", 22, DIM, "mm")
	c.rrect(28, 236, 250, 64, 30, fill=BUBBLE_IN)
	c.text(52, 268, "plan for today", "Regular", 26, INK, "lm", box=(28, 236, 250, 64))
	press = 1 - 0.03 * math.sin(math.pi * min(1, max(0, (t - T_TAP + 0.08) / 0.18)))
	b = Canvas(380, 112)
	b.rrect(0, 0, 380, 112, 30, fill=BUBBLE_IN)
	b.text(24, 36, uri, "Mono", 23, OK, "lm", box=(0, 0, 380, 112))
	ux = 24 + b.width(uri, "Mono", 23)
	b.line([(24, 52), (ux, 52)], OK, 2)
	b.text(24, 80, "?file=Morning plan", "Mono", 21, DIM, "lm", box=(0, 0, 380, 112))
	c.paste(b, 28, 316, scale=press)
	# The tap: a soft fingertip that lands on the link and lifts.
	if T_TAP - 0.25 < t < T_TAP + 0.3:
		p_in = prog(t, T_TAP - 0.25, 0.22)
		p_out = prog(t, T_TAP + 0.08, 0.2)
		alpha = p_in * (1 - p_out)
		r = lerp(52, 44, p_in)
		ring = Canvas(120, 120)
		ring.circle(60, 60, r, fill=(255, 255, 255, round(70 * alpha)), outline=(255, 255, 255, round(150 * alpha)), width=2)
		c.paste(ring, 150 - 60, 352 - 60)
	return c


def files(t: float, land: float) -> Canvas:
	c = Canvas(SW, SH, SCREEN + (255,))
	c.rrect(0, 0, SW, 132, 0, fill=BAR)
	c.text(SW / 2, 100, "Notes", "SemiBold", 26, INK, "mm")
	for i in range(3):
		c.line([(30, 88 + i * 9), (54, 88 + i * 9)], DIM, 2.5)
	p = prog(t, land, 0.32) if t >= land else 0.0
	y0 = 156
	rows = ([("Morning plan", True)] if t >= land else []) + [(n, False) for n in FILES_LIST]
	y = y0 - 72 * (1 - p) if t >= land else y0
	for name, new in rows:
		alpha = p if new else 1.0
		row = Canvas(SW - 32, 64)
		glow = max(0.0, 1 - max(0.0, t - land - 0.4) / 1.6) if new else 0.0
		row.rrect(0, 0, SW - 32, 64, 16, fill=mix(ROW, (36, 58, 78), glow) + (255,))
		if new:
			# a note: a page with two lines of text
			row.rrect(22, 16, 24, 32, 4, outline=OK, width=2.5)
			row.line([(28, 27), (40, 27)], OK, 2.5)
			row.line([(28, 35), (37, 35)], OK, 2.5)
		else:
			# a folder: a tab on top of a body
			row.rrect(19, 19, 13, 9, 3, fill=DIM)
			row.rrect(19, 23, 30, 22, 4, fill=DIM)
		row.text(66, 32, name, "Medium", 27, INK, "lm", box=(0, 0, SW - 32, 64))
		if new:
			row.text(SW - 56, 32, "just synced", "Medium", 19, OK, "rm", box=(0, 0, SW - 32, 64))
		c.paste(row, 16, y, alpha=alpha)
		y += 72
	return c


def note(t: float) -> Canvas:
	c = Canvas(SW, SH, SCREEN + (255,))
	c.rrect(0, 0, SW, 132, 0, fill=BAR)
	c.line([(40, 88), (28, 100), (40, 112)], DIM, 3)
	c.text(SW / 2, 100, "Morning plan", "SemiBold", 26, INK, "mm")
	glow = max(0.0, 1 - max(0.0, t - T_LAND - 0.35) / 1.4)
	c.rrect(16, 160, SW - 32, 72, 14, fill=mix(SCREEN, (30, 62, 86), glow) + (255,))
	c.text(36, 196, "Today", "Bold", 40, INK, "lm", box=(16, 160, SW - 32, 72))
	c.rrect(38 + c.width("Today", "Bold", 40) + 6, 176, 3, 42, 1, fill=OK)
	items = ["ship the sync fix", "call the landlord", "5k before lunch", "read ch. 4"]
	for i, s in enumerate(items):
		y = 278 + i * 58
		c.circle(46, y, 5, fill=DIM)
		c.text(66, y, s, "Regular", 28, INK, "lm", box=(16, 250, SW - 32, 300))
	c.text(36, 548, "Notes", "Bold", 32, DIM, "lm")
	c.text(36, 600, "Draft lives on the laptop.", "Regular", 26, FAINT, "lm")
	return c


def notice(kind: str, title: str, sub: str, t: float) -> Canvas:
	c = Canvas(SW - 40, 92)
	c.rrect(0, 0, SW - 40, 92, 24, fill=(48, 44, 60, 255), outline=(FAIL if kind == "fail" else EDGE) + (255,), width=2)
	mark(c, 46, 46, 22, kind, t)
	c.text(84, 31, title, "SemiBold", 27, INK, "lm", box=(0, 0, SW - 40, 92))
	c.text(84, 63, sub, "Medium", 22, DIM, "lm", box=(0, 0, SW - 40, 92))
	return c


def result(kind: str, title: str, t: float, start: float) -> tuple[Canvas, float, float]:
	c = Canvas(SW - 40, 104)
	c.rrect(0, 0, SW - 40, 104, 28, fill=(20, 18, 28, 245), outline=(FAIL if kind == "fail" else OK) + (255,), width=3)
	mark(c, 54, 52, 28, kind)
	c.text(98, 52, title, "Bold", 32, INK, "lm", box=(0, 0, SW - 40, 104))
	p = prog(t, start, 0.34)
	return c, p, 20 * (1 - p)


def screen(side: str, t: float) -> Canvas:
	"""One phone screen at time t: Messages, then the app on a cold start."""
	uri = "obsidian://open" if side == "left" else "obsidian://sync-open"
	if t < T_LAUNCH:
		s = messages(uri, t)
	else:
		s = files(t, T_LAND)
		if side == "right" and t >= T_LAND:
			p = prog(t, T_LAND + 0.03, 0.42, EASE_DRAWER)
			under = Canvas(SW, SH, SCREEN + (255,))
			under.paste(s, -0.3 * SW * p, 0, alpha=1 - 0.6 * p)
			under.boxes = []
			under.paste(note(t), lerp(SW, 0, p), 0)
			s = under
		# Launch: the app grows in from the tapped link.
		pl = prog(t, T_LAUNCH, 0.36)
		if pl < 1:
			m = messages(uri, T_LAUNCH)
			app = s
			s = Canvas(SW, SH, SCREEN + (255,))
			s.paste(m, 0, 0, alpha=1 - pl)
			s.paste(app, 0, 0, alpha=pl, scale=lerp(0.94, 1.0, pl))
	# Status bar and island on top of everything.
	s.text(44, 36, "9:41", "SemiBold", 21, INK, "lm")
	s.rrect(SW / 2 - 62, 18, 124, 36, 18, fill=(0, 0, 0, 255))
	# Notices.
	if side == "left" and t >= T_NOTICE:
		p_in, p_out = prog(t, T_NOTICE, 0.28), prog(t, 5.6, 0.3)
		n = notice("fail", "File not found", "Morning plan", t)
		s.paste(n, 20, lerp(46, 64, p_in) - 14 * p_out, alpha=p_in * (1 - p_out), scale=lerp(0.96, 1, p_in))
	if side == "right" and t >= T_NOTICE:
		p_in = prog(t, T_NOTICE, 0.28)
		p_out = prog(t, T_LAND, 0.2)
		if p_out < 1:
			n = notice("wait", "Waiting for sync", "Morning plan", t)
			s.paste(n, 20, lerp(46, 64, p_in) - 18 * p_out, alpha=p_in * (1 - p_out), scale=lerp(0.96, 1, p_in))
	# Outcome cards.
	if t >= T_RESULT:
		kind, title, start = ("fail", "Never opens", T_RESULT) if side == "left" else ("ok", "Opened at Today", T_RESULT + 0.06)
		card, p, dy = result(kind, title, t, start)
		s.paste(card, 20, SH - 136 + dy, alpha=p)
	# Rounded screen corners.
	mask = Image.new("L", s.img.size, 0)
	ImageDraw.Draw(mask).rounded_rectangle([0, 0, s.img.width - 1, s.img.height - 1], SR * SS, fill=255)
	s.img.putalpha(ImageChops.multiply(s.img.getchannel("A"), mask))
	return s


def background() -> Image.Image:
	g = Image.new("RGB", (1, 2), BG0)
	g.putpixel((0, 1), BG1)
	bg = g.resize((W * SS, H * SS), Image.BICUBIC).convert("RGBA")
	glow = Image.new("RGBA", (W * SS, H * SS), (0, 0, 0, 0))
	ImageDraw.Draw(glow).ellipse([W * SS * 0.25, H * SS * 0.55, W * SS * 0.75, H * SS * 1.35], fill=(92, 60, 170, 60))
	return Image.alpha_composite(bg, glow.filter(ImageFilter.GaussianBlur(160)))


_BG: Image.Image | None = None
_SHADOW: Image.Image | None = None
PHONES = {"left": 620 - SW / 2, "right": 1300 - SW / 2}
PHONE_Y = 206


def scene(t: float) -> Canvas:
	global _BG, _SHADOW
	if _BG is None:
		_BG = background()
		sh = Image.new("RGBA", (W * SS, H * SS), (0, 0, 0, 0))
		for x in PHONES.values():
			ImageDraw.Draw(sh).rounded_rectangle([(x - 6) * SS, (PHONE_Y + 4) * SS, (x + SW + 6) * SS, (PHONE_Y + SH + 22) * SS], (SR + 8) * SS, fill=(0, 0, 0, 150))
		_SHADOW = sh.filter(ImageFilter.GaussianBlur(28 * SS))
	c = Canvas(W, H)
	c.img = Image.alpha_composite(_BG, _SHADOW)
	c.d = ImageDraw.Draw(c.img)
	c.text(W / 2, 66, "tap a link before the note has synced", "SemiBold", 50, INK, "mm")
	for side, x in PHONES.items():
		uri = "obsidian://open" if side == "left" else "obsidian://sync-open"
		col = FAIL if side == "left" else OK
		lx = x + SW / 2
		c.text(lx, 156, uri, "Mono", 40, INK, "mm")
		uw = c.width(uri, "Mono", 40)
		c.rrect(lx - uw / 2, 184, uw, 5, 2, fill=col)
		frame = Canvas(SW + 16, SH + 16)
		frame.rrect(0, 0, SW + 16, SH + 16, SR + 8, fill=(52, 48, 64, 255))
		c.paste(frame, x - 8, PHONE_Y - 8)
		c.paste(screen(side, t), x, PHONE_Y)
	return c


def end_card(t: float) -> Canvas:
	c = Canvas(W, H)
	c.img = background()
	c.d = ImageDraw.Draw(c.img)
	stagger = [0.0, 0.07, 0.14, 0.21]

	def p(i):
		return prog(t, T_END + 0.12 + stagger[i], 0.5)

	layer = Canvas(W, H)
	layer.text(W / 2, 400, "Sync Open", "Bold", 132, INK, "mm")
	c.paste(layer, 0, 24 * (1 - p(0)), alpha=p(0))
	layer = Canvas(W, H)
	layer.text(W / 2, 520, "links that wait for sync", "Medium", 50, DIM, "mm")
	c.paste(layer, 0, 24 * (1 - p(1)), alpha=p(1))
	layer = Canvas(W, H)
	uri = "obsidian://sync-open"
	uw = layer.width(uri, "Mono", 40)
	layer.rrect(W / 2 - uw / 2 - 32, 600, uw + 64, 80, 40, fill=(40, 34, 58, 255), outline=OK + (255,), width=3)
	layer.text(W / 2, 640, uri, "Mono", 40, INK, "mm")
	c.paste(layer, 0, 24 * (1 - p(2)), alpha=p(2))
	layer = Canvas(W, H)
	layer.text(W / 2, 790, "free in Obsidian community plugins", "Medium", 36, GOLD, "mm")
	c.paste(layer, 0, 24 * (1 - p(3)), alpha=p(3))
	return c


def frame(i: int) -> tuple[bytes, list]:
	t = i / FPS
	if t < T_END:
		c = scene(t)
	else:
		c = scene(T_END)
		e = end_card(t)
		p = prog(t, T_END, 0.4, EASE_IN_OUT)
		e.img.putalpha(e.img.getchannel("A").point(lambda v: round(v * p)))
		c.img = Image.alpha_composite(c.img, e.img)
		c.boxes = e.boxes if p > 0.5 else c.boxes
	img = c.img.convert("RGB").resize((W, H), Image.LANCZOS)
	return img.tobytes(), c.boxes


def check_layout(i: int, boxes: list) -> list[str]:
	bad = []
	for s, (l, t, r, b), (bx, by, bw, bh) in boxes:
		if l < bx - 0.5 or t < by - 0.5 or r > bx + bw + 0.5 or b > by + bh + 0.5:
			bad.append(f"frame {i}: '{s}' at {l:.0f},{t:.0f},{r:.0f},{b:.0f} leaves {bx:.0f},{by:.0f},{bw:.0f}x{bh:.0f}")
	return bad


def small(raw: bytes) -> Image.Image:
	return Image.frombytes("RGB", (W, H), raw).convert("L").resize((240, 135), Image.BILINEAR)


def diff(a: Image.Image, b: Image.Image) -> float:
	return ImageStat.Stat(ImageChops.difference(a, b)).mean[0]


def probe(path: pathlib.Path) -> str:
	r = subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-hide_banner", "-i", str(path)], capture_output=True, text=True)
	return r.stderr


def _init(paths: dict) -> None:
	FONT_PATHS.update(paths)


def main() -> None:
	ap = argparse.ArgumentParser()
	ap.add_argument("--frames", help="also write six keyframes into this folder")
	ap.add_argument("--out", default=str(ROOT / "docs"))
	a = ap.parse_args()
	FONT_PATHS.update(fetch_fonts())
	out = pathlib.Path(a.out)
	out.mkdir(parents=True, exist_ok=True)
	mp4 = out / "demo.mp4"
	ff = imageio_ffmpeg.get_ffmpeg_exe()
	enc = subprocess.Popen(
		[ff, "-y", "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
		 "-c:v", "libx264", "-profile:v", "high", "-preset", "slow", "-crf", "16", "-tune", "animation", "-pix_fmt", "yuv420p",
		 "-movflags", "+faststart", str(mp4)],
		stdin=subprocess.PIPE,
	)
	keys = [round(x * FPS) for x in (0.3, 1.2, 2.2, 3.0, 4.6, 8.4)]
	problems: list[str] = []
	prev: list[Image.Image] = []
	diffs: list[float] = []
	with Pool(initializer=_init, initargs=(dict(FONT_PATHS),)) as pool:
		for i, (raw, boxes) in enumerate(pool.imap(frame, range(FRAMES), chunksize=4)):
			assert enc.stdin
			enc.stdin.write(raw)
			problems += check_layout(i, boxes)
			s = small(raw)
			prev.append(s)
			if len(prev) == 3:
				a0, a1, a2 = prev
				d01, d12, d02 = diff(a0, a1), diff(a1, a2), diff(a0, a2)
				diffs.append(d01)
				if d01 > 1.5 and d12 > 1.5 and d02 < 0.25 * min(d01, d12):
					problems.append(f"frame {i - 1}: flicker (in {d01:.2f}, out {d12:.2f}, across {d02:.2f})")
				prev.pop(0)
			if i == round(4.6 * FPS):
				Image.frombytes("RGB", (W, H), raw).save(out / "before-after.png", optimize=True)
			if a.frames and i in keys:
				kd = pathlib.Path(a.frames)
				kd.mkdir(parents=True, exist_ok=True)
				Image.frombytes("RGB", (W, H), raw).save(kd / f"{keys.index(i) + 1:02d}.png")
	assert enc.stdin
	enc.stdin.close()
	if enc.wait() != 0:
		sys.exit("ffmpeg failed")

	info = probe(mp4)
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
	for k, ok in want.items():
		if not ok:
			problems.append(f"video: not {k}")
	print(f"{mp4.relative_to(ROOT) if mp4.is_relative_to(ROOT) else mp4}: {n} frames, {n / FPS:.2f} s, {mp4.stat().st_size // 1024} KB; " + ", ".join(want))
	print(f"layout: {sum(1 for _ in range(FRAMES))} frames checked; largest frame-to-frame change {max(diffs):.2f}")
	if problems:
		print("\n".join(problems[:40]), file=sys.stderr)
		sys.exit(f"{len(problems)} problems")
	print("checks pass")


if __name__ == "__main__":
	main()
