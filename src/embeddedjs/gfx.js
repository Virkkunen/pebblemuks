// Drawing helpers for the watch: fonts, colours, text fitting and the round
// display geometry.
//
// Pebble's drawText() never clips or wraps (the width argument is ignored),
// so every string drawn here is wrapped or truncated to its box first.

import Poco from "commodetto/Poco";

export const render = new Poco(screen);
export const W = render.width;
export const H = render.height;
export const ROUND = !!screen.round;
export const CX = W >> 1;
export const CY = H >> 1;

export const fonts = {
	b14: new render.Font("Gothic-Bold", 14),
	r18: new render.Font("Gothic-Regular", 18),
	b18: new render.Font("Gothic-Bold", 18),
	r24: new render.Font("Gothic-Regular", 24),
	b24: new render.Font("Gothic-Bold", 24),
};

// Line advance per font (the font heights include descenders).
const advance = new Map([
	[fonts.b14, 16],
	[fonts.r18, 20],
	[fonts.b18, 20],
	[fonts.r24, 26],
	[fonts.b24, 26],
]);
export function lineHeight(font) {
	return advance.get(font) ?? font.height + 2;
}

// Pebble's corner mask: draw all four corners rounded. Must be passed
// explicitly; the binding treats a missing argument as "no corners".
const CORNERS_ALL = 15;

function rgb(hex) {
	return render.makeColor((hex >> 16) & 255, (hex >> 8) & 255, hex & 255);
}

// Flat colours from the 64-colour palette only; no greys for body text.
const PALETTES = {
	dark: {
		bg: 0x000000, fg: 0xFFFFFF, sub: 0xAAAAAA, line: 0x555555,
		selBg: 0xFFFFFF, selFg: 0x000000, selSub: 0x555555,
		silent: 0x555555,
		// Brightened versions of the gomuks web sender colours.
		senders: [0xFF5555, 0xFFAA55, 0xFFFF55, 0x55FF55, 0x55FFAA, 0x55FFFF, 0x55AAFF, 0xAAAAFF, 0xFF55FF, 0xFF55AA],
	},
	light: {
		bg: 0xFFFFFF, fg: 0x000000, sub: 0x555555, line: 0xAAAAAA,
		selBg: 0x000000, selFg: 0xFFFFFF, selSub: 0xAAAAAA,
		silent: 0x555555,
		// The gomuks web light-theme sender colours, mapped to the palette.
		senders: [0xAA0000, 0xAA5500, 0x555500, 0x005500, 0x005555, 0x0055AA, 0x0000AA, 0x5500AA, 0xAA00AA, 0xAA0055],
	},
};

const SHARED = {
	mention: 0xFF0000, // unread pill when you are mentioned
	unread: 0x5555AA, // muted blue unread pill
	pillText: 0xFFFFFF,
	// The title bar on every screen, the same in both themes: gomuks green
	// (#00c853 in gomuks web) mapped to the watch palette, with black text,
	// which reads better on it than white.
	headerBg: 0x00AA55,
	headerFg: 0x000000,
	// Status dot colours, drawn with a black ring so they stand out on the
	// green header. Live is blue so it doesn't blend into the green.
	dotLive: 0x55AAFF,
	dotSyncing: 0xFFFF00,
	dotOffline: 0xFF0000,
	syncing: 0xFFAA00,
	offline: 0xFF0000,
	ok: 0x00AA55,
	error: 0xAA0000,
	white: 0xFFFFFF,
	black: 0x000000,
};

export const theme = {};

export function setTheme(name) {
	const p = PALETTES[name] ?? PALETTES.dark;
	for (const key in SHARED) theme[key] = rgb(SHARED[key]);
	for (const key in p) {
		if (key !== "senders") theme[key] = rgb(p[key]);
	}
	theme.senders = p.senders.map(rgb);
	theme.name = PALETTES[name] ? name : "dark";
}
setTheme("dark");

export function senderColor(index) {
	return theme.senders[(index | 0) % theme.senders.length];
}

export function textWidth(text, font) {
	return text ? render.getTextWidth(text, font) : 0;
}

export function text(str, font, color, x, y) {
	if (str) render.drawText(str, font, color, x, y);
}

export function textRight(str, font, color, right, y) {
	if (str) render.drawText(str, font, color, right - textWidth(str, font), y);
}

export function textCentered(str, font, color, cx, y) {
	if (str) render.drawText(str, font, color, cx - (textWidth(str, font) >> 1), y);
}

// Largest number of code points from `chars` that fit in `width`.
function fitCount(chars, font, width, suffix) {
	let lo = 0;
	let hi = chars.length;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (textWidth(chars.slice(0, mid).join("") + suffix, font) <= width) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

// Single line, cut with an ellipsis when it doesn't fit.
export function truncate(str, font, width) {
	if (!str) return "";
	if (width <= 0) return "";
	if (textWidth(str, font) <= width) return str;
	const chars = Array.from(str);
	const n = fitCount(chars, font, width, "\u2026");
	return chars.slice(0, n).join("").trimEnd() + "\u2026";
}

// Word wrap to `width`. Words longer than a line are broken. With maxLines,
// the last line ends in an ellipsis when text was cut.
export function wrap(str, font, width, maxLines = 0) {
	const out = [];
	if (!str || width <= 0) return out;
	const paragraphs = str.split("\n");
	for (let p = 0; p < paragraphs.length; p++) {
		const words = paragraphs[p].split(" ");
		let line = "";
		for (let i = 0; i < words.length; i++) {
			const word = words[i];
			const candidate = line ? line + " " + word : word;
			if (textWidth(candidate, font) <= width) {
				line = candidate;
				continue;
			}
			if (line) out.push(line);
			line = "";
			if (textWidth(word, font) <= width) {
				line = word;
				continue;
			}
			let chars = Array.from(word);
			while (chars.length) {
				const n = Math.max(1, fitCount(chars, font, width, ""));
				const piece = chars.slice(0, n).join("");
				chars = chars.slice(n);
				if (chars.length) out.push(piece);
				else line = piece;
			}
		}
		out.push(line);
		if (maxLines && out.length > maxLines) break;
	}
	if (maxLines && out.length > maxLines) {
		out.length = maxLines;
		const last = out[maxLines - 1] + "\u2026";
		out[maxLines - 1] = textWidth(last, font) <= width ? last : truncate(last, font, width);
	}
	return out;
}

// Half the width of the round display at row y (the whole width on rect).
export function halfChord(y) {
	if (!ROUND) return CX;
	const r = CX;
	const dy = y - CY;
	if (dy <= -r || dy >= r) return 0;
	return Math.floor(Math.sqrt(r * r - dy * dy));
}

// Usable width of a band from y to y + h, so text in it never touches the
// curved edge.
export function bandWidth(y, h, margin = 8) {
	if (!ROUND) return W - 2 * margin;
	const top = halfChord(y);
	const bottom = halfChord(y + h);
	return Math.max(0, 2 * Math.min(top, bottom) - 2 * margin);
}

export function fill(color, x, y, w, h) {
	if (w > 0 && h > 0) render.fillRectangle(color, x, y, w, h);
}

export function roundRect(color, x, y, w, h, radius) {
	if (w <= 0 || h <= 0) return;
	render.drawRoundRect(x, y, w, h, color, Math.min(radius, w >> 1, h >> 1), CORNERS_ALL);
}

export function dot(color, cx, cy, r) {
	roundRect(color, cx - r, cy - r, 2 * r, 2 * r, r);
}

// An unread-count pill. Returns its width; draws only when color is given.
export function pill(label, color, x, y) {
	const font = fonts.b14;
	const w = Math.max(18, textWidth(label, font) + 10);
	if (color !== undefined) {
		roundRect(color, x, y, w, 18, 9);
		textCentered(label, font, theme.pillText, x + (w >> 1), y + 1);
	}
	return w;
}

export function pillWidth(label) {
	return pill(label);
}

export function hline(color, x, y, w) {
	fill(color, x, y, w, 1);
}
