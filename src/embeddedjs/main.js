// pebblemuks watch app (Alloy). The phone does all the Matrix and gomuks
// work; this side draws what the phone sends and turns button presses,
// touches and dictation into small requests (see src/pkjs/app.js for the
// message types).
//
// Screens: rooms -> timeline -> action menu (voice / quick reply / react /
// mark read), plus the voice preview that sends after 3 seconds.

import Button from "pebble/button";
import Vibes from "pebble/vibes";
import Dictation from "pebble/dictation";
import link from "link";
import * as g from "gfx";

const { render, fonts, theme, W, H, ROUND, CX, CY } = g;

const FLAG_FAV = 1;
const FLAG_SILENT = 4;
// Messages kept in memory for the open room. The phone sends 15 on open and
// 10 per "older" request; anything beyond this is dropped from the far end.
const MAX_MESSAGES = 25;
const MAX_LINES = 8;
const VOICE_DELAY = 3000;
const TINT_RESET = 5000;
const TINT_MENTION = 0xFF0000;
const TINT_SENT = 0x00FF55;

const DEFAULT_CFG = {
	theme: "dark",
	vibe: true,
	tint: true,
	qr: ["On my way", "\u{1F44D}", "Will check later", "Can't talk now, will reply soon", "Thanks!"],
	re: ["\u{1F44D}", "\u2764\uFE0F", "\u{1F602}", "\u2705", "\u{1F440}", "\u{1F389}"],
};

const state = {
	cfg: loadJSON("pm.cfg", DEFAULT_CFG),
	status: null,
	phone: !!watch.connected.pebblekit,
	allRooms: !!loadJSON("pm.view", { all: false }).all,
	roomOffset: 0,
	rooms: [],
	moreRooms: false,
	roomsOk: false,
	roomsLoading: false,
	sel: 0,
	first: 0,
	screen: "rooms",
	tl: null,
	menu: null,
	voice: null,
	toast: null,
	flashed: false,
	hits: [],
};
g.setTheme(state.cfg.theme);

function loadJSON(key, fallback) {
	try {
		const raw = localStorage.getItem(key);
		if (raw) return JSON.parse(raw);
	} catch (e) {
		console.log("bad " + key);
	}
	return fallback;
}

function saveJSON(key, value) {
	try {
		localStorage.setItem(key, JSON.stringify(value));
	} catch (e) {
		console.log("save failed " + key);
	}
}

// Logs the free app heap (JS engine, message buffers and UI share 128 kB).
function logHeap(what) {
	try {
		if (typeof Natives !== "undefined") console.log("heap free " + Natives.pm_heap_free() + " after " + what);
	} catch (e) {
		// FFI not available
	}
}

// ---- feedback ---------------------------------------------------------------

let tintTimer = 0;
function tint(rgb) {
	if (!state.cfg.tint || typeof Natives === "undefined") return;
	try {
		if (!Natives.pm_backlight_flash(rgb)) return; // no RGB backlight (Round 2)
		if (tintTimer) clearTimeout(tintTimer);
		tintTimer = setTimeout(() => {
			tintTimer = 0;
			Natives.pm_backlight_reset();
		}, TINT_RESET);
	} catch (e) {
		console.log("backlight: " + e);
	}
}

function vibe(kind) {
	if (!state.cfg.vibe) return;
	if (kind === "tick") Vibes.pattern([40]);
	else if (kind === "error") Vibes.pattern([60, 90, 60]);
	else Vibes.shortPulse();
}

let toastTimer = 0;
function toast(text, kind = "info", ms = 2000) {
	state.toast = { text, kind };
	if (toastTimer) clearTimeout(toastTimer);
	toastTimer = setTimeout(() => {
		toastTimer = 0;
		state.toast = null;
		requestDraw();
	}, ms);
	requestDraw();
}

// ---- drawing ----------------------------------------------------------------

let drawTimer = 0;
function requestDraw() {
	if (drawTimer) return;
	drawTimer = setTimeout(() => {
		drawTimer = 0;
		draw();
	}, 10);
}

function draw() {
	state.hits = [];
	render.begin();
	g.fill(theme.bg, 0, 0, W, H);
	switch (state.screen) {
		case "rooms": drawRooms(); break;
		case "timeline": drawTimeline(); break;
		case "menu": drawMenu(); break;
		case "voice": drawVoice(); break;
	}
	drawToast();
	render.end();
}

function statusColor() {
	if (!state.phone) return theme.dotOffline;
	const c = state.status?.c;
	if (c === 2) return theme.dotLive;
	if (c === 0) return theme.dotOffline;
	return theme.dotSyncing;
}

function hit(x, y, w, h, action) {
	state.hits.push({ x, y, w, h, action });
}

const HEADER_H = ROUND ? 40 : 25;

// The connection dot: a coloured fill inside a black ring.
function statusDot(cx, cy, r) {
	g.dot(theme.black, cx, cy, r + 1);
	g.dot(statusColor(), cx, cy, r);
}

// A coloured title bar. Rect: title on the left, status dot on the right.
// Round: a cap at the top with the dot above the centred title.
function drawHeader(title) {
	g.fill(theme.headerBg, 0, 0, W, HEADER_H);
	if (ROUND) {
		statusDot(CX, 9, 4);
		if (title) g.textCentered(g.truncate(title, fonts.b18, 124), fonts.b18, theme.headerFg, CX, 15);
		return;
	}
	g.text(g.truncate(title, fonts.b18, W - 30), fonts.b18, theme.headerFg, 6, 2);
	statusDot(W - 12, 12, 5);
}

// Title plus a wrapped explanation, centred on screen.
function drawMessage(title, body, top = 0) {
	const width = ROUND ? 196 : W - 20;
	const lines = body ? g.wrap(body, fonts.r18, width, 6) : [];
	const height = 30 + lines.length * 20;
	let y = Math.max(top + 6, CY - (height >> 1) - 6);
	g.textCentered(g.truncate(title, fonts.b24, width), fonts.b24, theme.fg, CX, y);
	y += 32;
	for (const line of lines) {
		g.textCentered(line, fonts.r18, theme.sub, CX, y);
		y += 20;
	}
}

function statusInfo() {
	if (!state.phone) return ["No phone", "Open the Pebble app on your phone and keep it connected."];
	const s = state.status;
	if (!s) return ["Connecting\u2026", ""];
	if (s.e === "setup") return ["Set up", s.m];
	if (s.e === "auth") return ["Sign-in failed", s.m];
	if (s.c === 0) return ["Offline", s.m];
	if (s.c === 1) return ["Syncing\u2026", s.m];
	return ["Loading\u2026", ""];
}

// A one-line strip at the bottom while the room list is stale or offline.
function bannerText() {
	if (!state.phone) return "No phone connection";
	const s = state.status;
	if (!s || s.c === 2) return "";
	if (s.e === "auth") return "Wrong gomuks password";
	if (s.e === "server") return "gomuks needs attention";
	if (s.c === 1) return "Syncing\u2026";
	return "Offline, retrying\u2026";
}

function drawBanner() {
	const text = bannerText();
	if (!text || state.toast) return;
	const color = state.phone && state.status?.c !== 0 ? theme.syncing : theme.offline;
	if (ROUND) {
		const y = H - 44;
		g.fill(color, 0, y, W, 24);
		g.textCentered(g.truncate(text, fonts.b14, g.bandWidth(y, 24, 6)), fonts.b14, theme.black, CX, y + 4);
	} else {
		g.fill(color, 0, H - 20, W, 20);
		g.textCentered(g.truncate(text, fonts.b14, W - 10), fonts.b14, theme.black, CX, H - 18);
	}
}

function drawToast() {
	const t = state.toast;
	if (!t) return;
	const color = t.kind === "ok" ? theme.ok : t.kind === "error" ? theme.error : t.kind === "mention" ? theme.mention : theme.unread;
	if (ROUND) {
		const y = H - 70;
		g.fill(color, 0, y, W, 32);
		g.textCentered(g.truncate(t.text, fonts.b18, g.bandWidth(y, 32, 10)), fonts.b18, theme.white, CX, y + 6);
	} else {
		g.fill(color, 0, H - 32, W, 32);
		g.textCentered(g.truncate(t.text, fonts.b18, W - 12), fonts.b18, theme.white, CX, H - 26);
	}
}

// ---- room list --------------------------------------------------------------

function countLabel(n) {
	return n > 99 ? "99+" : String(n);
}

// The unread pill: red when you are mentioned, muted blue for other unreads,
// grey for rooms that only have silent (muted) unreads.
function roomPill(room) {
	if (room.h > 0) return { label: countLabel(room.u || room.h), color: theme.mention };
	if (room.f & FLAG_SILENT) return { label: countLabel(room.m), color: theme.silent };
	if (room.u > 0) return { label: countLabel(room.u), color: theme.unread };
	if (room.x) return { label: "\u2022", color: theme.unread };
	return null;
}

function roomPreview(room) {
	if (room.p) return room.p;
	return room.f & FLAG_FAV ? "Favourite" : "";
}

// The room list has two views: unread rooms (plus favourites), and all rooms
// by recent activity, one page of ROOM_PAGE at a time so the watch never holds
// more than that. Action rows around the list switch views or pages.
const ROOM_PAGE = 15;

function viewTitle() {
	if (!state.allRooms) return "Unread";
	if (!state.roomOffset && !state.moreRooms) return "All rooms";
	const first = state.roomOffset + 1;
	return "All rooms " + first + "\u2013" + (state.roomOffset + state.rooms.length);
}

// Rooms plus the action rows around them. Returns {items, first}: first is
// the index of the first room.
function listItems() {
	const items = [];
	if (state.allRooms && state.roomOffset > 0) items.push({ act: "prev", n: "Previous rooms" });
	const first = items.length;
	for (const room of state.rooms) items.push(room);
	if (state.allRooms) {
		if (state.moreRooms) items.push({ act: "more", n: "More rooms" });
		items.push({ act: "unread", n: "Unread only" });
	} else if (state.rooms.length) {
		items.push({ act: "all", n: "All rooms" });
	}
	return { items, first };
}

function requestRooms() {
	state.roomsLoading = true;
	link.send("rooms", { all: state.allRooms ? 1 : 0, off: state.roomOffset }, true);
	saveJSON("pm.view", { all: state.allRooms });
}

function setView(all) {
	state.allRooms = all;
	state.roomOffset = 0;
	state.rooms = [];
	state.sel = 0;
	state.first = 0;
	requestRooms();
	draw();
}

// Replaces the current page with the next or previous one.
function turnPage(dir) {
	state.roomOffset = Math.max(0, state.roomOffset + dir * ROOM_PAGE);
	state.rooms = [];
	state.pageDir = dir;
	state.sel = 0;
	state.first = 0;
	requestRooms();
	draw();
}

function chooseRoom(index) {
	const item = listItems().items[index];
	if (!item) return;
	state.sel = index;
	if (item.act === "all") setView(true);
	else if (item.act === "unread") setView(false);
	else if (item.act === "more") turnPage(1);
	else if (item.act === "prev") turnPage(-1);
	else openRoom(item);
}

function drawRooms() {
	if (!state.rooms.length) {
		drawHeader(viewTitle());
		if (state.roomsLoading && state.phone && state.status?.c === 2) drawMessage("Loading\u2026", "", HEADER_H);
		else if (state.roomsOk && state.phone && !state.allRooms) {
			drawMessage("All caught up", "No unread rooms. Press Select to see all rooms.", HEADER_H);
			hit(0, HEADER_H, W, H - HEADER_H, () => setView(true));
		} else if (state.roomsOk && state.phone) drawMessage("No rooms", "", HEADER_H);
		else drawMessage(...statusInfo());
		return;
	}
	if (ROUND) drawRoomsRound();
	else drawRoomsRect();
	drawBanner();
}

const ROW_H = 46;
const LIST_TOP = 25;

function drawRoomsRect() {
	const { items } = listItems();
	const visible = Math.max(1, Math.floor((H - LIST_TOP) / ROW_H));
	state.sel = Math.min(state.sel, items.length - 1);
	if (state.sel < state.first) state.first = state.sel;
	if (state.sel >= state.first + visible) state.first = state.sel - visible + 1;
	state.first = Math.max(0, Math.min(state.first, Math.max(0, items.length - visible)));
	let y = LIST_TOP;
	for (let i = state.first; i < items.length && y < H; i++, y += ROW_H) {
		const item = items[i];
		const selected = i === state.sel;
		const fg = selected ? theme.selFg : theme.fg;
		const sub = selected ? theme.selSub : theme.sub;
		if (selected) g.fill(theme.selBg, 0, y, W, ROW_H);
		const index = i;
		hit(0, y, W, ROW_H, () => chooseRoom(index));
		if (item.act) {
			g.textCentered(item.n, fonts.b18, selected ? theme.selFg : theme.headerBg, CX, y + 13);
			continue;
		}
		const pill = roomPill(item);
		const pw = pill ? g.pillWidth(pill.label) : 0;
		if (pill) g.pill(pill.label, pill.color, W - 6 - pw, y + 5);
		g.text(g.truncate(item.n, fonts.b18, W - 12 - (pw ? pw + 6 : 0)), fonts.b18, fg, 6, y + 3);
		g.text(g.truncate(roomPreview(item), fonts.r18, W - 12), fonts.r18, sub, 6, y + 23);
		if (!selected && i + 1 !== state.sel) g.hline(theme.line, 6, y + ROW_H - 1, W - 12);
	}
	drawHeader(viewTitle());
}

// Round: the selected room sits large in the middle; its neighbours get
// smaller and follow the bezel inward.
const FOCUS_H = 68;
const SMALL_H = 34;

function drawRoomsRound() {
	const { items } = listItems();
	state.sel = Math.min(state.sel, items.length - 1);
	const top = CY - (FOCUS_H >> 1);
	const item = items[state.sel];
	g.fill(theme.selBg, 0, top, W, FOCUS_H);
	const selIndex = state.sel;
	hit(0, top, W, FOCUS_H, () => chooseRoom(selIndex));
	if (item.act) {
		g.textCentered(item.n, fonts.b24, theme.selFg, CX, top + 20);
	} else {
		const nameW = g.bandWidth(top + 6, 26, 14);
		g.textCentered(g.truncate(item.n, fonts.b24, nameW), fonts.b24, theme.selFg, CX, top + 6);
		const pill = roomPill(item);
		const pw = pill ? g.pillWidth(pill.label) : 0;
		const lineW = g.bandWidth(top + 40, 20, 18);
		const preview = g.truncate(roomPreview(item), fonts.r18, lineW - (pw ? pw + 6 : 0));
		const groupW = pw + (pw && preview ? 6 : 0) + g.textWidth(preview, fonts.r18);
		let x = CX - (groupW >> 1);
		if (pill) {
			g.pill(pill.label, pill.color, x, top + 42);
			x += pw + 6;
		}
		g.text(preview, fonts.r18, theme.selSub, x, top + 39);
	}

	let y = top;
	for (let i = state.sel - 1; i >= 0 && y > HEADER_H; i--) {
		y -= SMALL_H;
		drawSmallRoom(items[i], i, y, state.sel - i);
	}
	y = top + FOCUS_H;
	for (let i = state.sel + 1; i < items.length && y < H - 14; i++, y += SMALL_H) {
		drawSmallRoom(items[i], i, y, i - state.sel);
	}
	drawHeader(viewTitle());
}

function drawSmallRoom(item, index, y, distance) {
	const font = distance === 1 ? fonts.b18 : fonts.r18;
	const color = item.act ? theme.headerBg : distance === 1 ? theme.fg : theme.sub;
	const pill = item.act ? null : roomPill(item);
	const pw = pill ? g.pillWidth(pill.label) : 0;
	const avail = g.bandWidth(y + 6, 22, 16);
	if (avail < 40) return;
	const name = g.truncate(item.n, font, avail - (pw ? pw + 6 : 0));
	const groupW = g.textWidth(name, font) + (pw ? pw + 6 : 0);
	const x = CX - (groupW >> 1);
	g.text(name, font, color, x, y + 7);
	if (pill) g.pill(pill.label, pill.color, x + groupW - pw, y + 9);
	hit(0, y, W, SMALL_H, () => chooseRoom(index));
}

function moveRoom(delta) {
	const n = listItems().items.length;
	if (!n) return;
	state.sel = Math.max(0, Math.min(n - 1, state.sel + delta));
}

// ---- timeline ---------------------------------------------------------------

const TL = ROUND
	? { top: 42, bottom: H - 40, x: CX - 95, w: 190 }
	: { top: 25, bottom: H, x: 0, w: W };
const TEXT_X = TL.x + 8;
const TEXT_W = TL.w - (ROUND ? 10 : 13);
const VIEW_H = TL.bottom - TL.top;
const OLDER_H = 22;

function openRoom(room) {
	if (!room) return;
	state.tl = {
		k: room.k,
		name: room.n,
		msgs: [],
		focus: 0,
		sc: 0,
		more: false,
		loading: true,
		loadingOlder: false,
		error: "",
		unseen: false,
		readUpTo: 0,
	};
	state.screen = "timeline";
	link.send("open", { k: room.k }, true);
	draw();
}

function closeRoom() {
	state.tl = null;
	state.screen = "rooms";
	link.send("close", {}, true);
	draw();
}

function measure(m) {
	if (m._h) return;
	const timeW = g.textWidth(m.t, fonts.b14);
	m._name = g.truncate(m.me ? "You" : m.s, fonts.b14, TEXT_W - timeW - 8);
	m._lines = g.wrap(m.b, fonts.r18, TEXT_W, MAX_LINES);
	m._react = m.r ? g.truncate(m.r, fonts.r18, TEXT_W) : "";
	m._quote = m.q ? g.truncate(m.q, fonts.b14, TEXT_W - 8) : "";
	// Only the wrapped lines are drawn; don't keep a second copy of the text.
	m.b = m.r = m.s = m.q = undefined;
	m._h = 17 + (m._quote ? 18 : 0) + m._lines.length * 20 + (m._react ? 20 : 0) + 6;
}

function olderRow(tl) {
	return tl.loadingOlder || (tl.more && (tl.msgs.length >= MAX_MESSAGES || heapFree() <= 2 * LOW_HEAP)) ? OLDER_H : 0;
}

// Positions every message; returns the total content height.
function layout(tl) {
	let y = olderRow(tl);
	for (const m of tl.msgs) {
		measure(m);
		m._y = y;
		y += m._h;
	}
	return y;
}

function maxScroll(tl) {
	return Math.max(0, layout(tl) - VIEW_H);
}

function clampScroll(tl) {
	tl.sc = Math.max(0, Math.min(tl.sc, maxScroll(tl)));
}

function scrollToBottom(tl) {
	tl.sc = maxScroll(tl);
}

// Brings message i into view. A message taller than the screen is shown
// from its top ("top") or its bottom ("bottom").
function showMessage(tl, i, align) {
	layout(tl);
	const m = tl.msgs[i];
	if (!m) return;
	if (m._h > VIEW_H) tl.sc = align === "top" ? m._y : m._y + m._h - VIEW_H;
	else if (m._y < tl.sc) tl.sc = m._y;
	else if (m._y + m._h > tl.sc + VIEW_H) tl.sc = m._y + m._h - VIEW_H;
	clampScroll(tl);
}

function atBottom(tl) {
	return !tl.msgs.length || (tl.focus >= tl.msgs.length - 1 && tl.sc >= maxScroll(tl) - 2);
}

// Reading to the end of the room sends a read receipt (the phone skips it
// when there is nothing unread).
function maybeMarkRead(tl) {
	if (!tl.msgs.length || !atBottom(tl)) return;
	const newest = tl.msgs[tl.msgs.length - 1].i;
	if (tl.readUpTo === newest) return;
	tl.readUpTo = newest;
	tl.unseen = false;
	link.send("read", { k: tl.k });
}

function scrollTimeline(dir) {
	const tl = state.tl;
	if (!tl || !tl.msgs.length) return;
	layout(tl);
	const step = VIEW_H - 40;
	const m = tl.msgs[tl.focus];
	if (dir < 0) {
		if (m._y < tl.sc) tl.sc = Math.max(m._y, tl.sc - step);
		else if (tl.focus > 0) {
			tl.focus--;
			showMessage(tl, tl.focus, "bottom");
		} else if (tl.more && !tl.loadingOlder && tl.msgs.length < MAX_MESSAGES && heapFree() > 2 * LOW_HEAP) {
			tl.loadingOlder = true;
			tl.sc = 0;
			link.send("older", { k: tl.k }, true);
		} else {
			tl.sc = 0;
		}
	} else {
		const bottom = m._y + m._h;
		if (bottom > tl.sc + VIEW_H) tl.sc = Math.min(bottom - VIEW_H, tl.sc + step);
		else if (tl.focus < tl.msgs.length - 1) {
			tl.focus++;
			showMessage(tl, tl.focus, "top");
		} else {
			scrollToBottom(tl);
		}
	}
	clampScroll(tl);
	maybeMarkRead(tl);
}

// Free app heap below which the open room drops messages furthest from the
// one in focus. The compiled app itself is loaded into RAM, so the headroom
// for data is only a few tens of kB.
const LOW_HEAP = 8 * 1024;

function heapFree() {
	try {
		return typeof Natives !== "undefined" ? Natives.pm_heap_free() : 1e6;
	} catch (e) {
		return 1e6;
	}
}

function trimForMemory(tl) {
	let dropped = false;
	while (tl.msgs.length > 6 && heapFree() < LOW_HEAP) {
		layout(tl);
		if (tl.focus >= tl.msgs.length / 2) {
			const removed = tl.msgs.shift();
			tl.sc -= removed._h || 0;
			tl.focus--;
		} else {
			tl.msgs.pop();
		}
		dropped = true;
	}
	if (dropped) {
		tl.more = true;
		clampScroll(tl);
		logHeap("trimming to " + tl.msgs.length + " messages");
	}
}

function onTimeline(d) {
	const tl = state.tl;
	if (!tl || tl.k !== d.k) return;
	const msgs = Array.isArray(d.m) ? d.m : [];
	tl.loading = false;
	tl.error = "";
	tl.more = !!d.more;
	if (d.o === "r") {
		tl.msgs = msgs.slice(-MAX_MESSAGES);
		tl.focus = Math.max(0, tl.msgs.length - 1);
		scrollToBottom(tl);
		maybeMarkRead(tl);
	} else if (d.o === "o") {
		tl.loadingOlder = false;
		const room = MAX_MESSAGES - tl.msgs.length;
		const older = room > 0 ? msgs.slice(-room) : [];
		if (older.length) {
			const before = layout(tl);
			tl.msgs = older.concat(tl.msgs);
			tl.sc += layout(tl) - before;
			tl.focus += older.length - 1;
			showMessage(tl, tl.focus, "bottom");
		}
		clampScroll(tl);
	} else if (d.o === "n") {
		const follow = atBottom(tl);
		for (const m of msgs) {
			const at = tl.msgs.findIndex((x) => x.i === m.i);
			if (at >= 0) tl.msgs[at] = m;
			else tl.msgs.push(m);
		}
		while (tl.msgs.length > MAX_MESSAGES) {
			const removed = tl.msgs.shift();
			tl.sc -= removed._h || 0;
			tl.focus = Math.max(0, tl.focus - 1);
		}
		if (follow) {
			tl.focus = tl.msgs.length - 1;
			scrollToBottom(tl);
			maybeMarkRead(tl);
		} else {
			tl.unseen = true;
			clampScroll(tl);
		}
	}
	layout(tl);
	trimForMemory(tl);
	logHeap("timeline " + tl.msgs.length);
	requestDraw();
}

function onUpdate(d) {
	const tl = state.tl;
	if (!tl || tl.k !== d.k || !d.m) return;
	const at = tl.msgs.findIndex((x) => x.i === d.m.i);
	if (at < 0) return;
	const follow = atBottom(tl);
	layout(tl);
	const oldH = tl.msgs[at]._h;
	tl.msgs[at] = d.m;
	layout(tl);
	if (follow) scrollToBottom(tl);
	else if (at < tl.focus) tl.sc += d.m._h - oldH;
	clampScroll(tl);
	requestDraw();
}

function drawTimeline() {
	const tl = state.tl;
	const total = layout(tl);
	if (!tl.msgs.length) {
		drawHeader(tl.name);
		if (tl.loading) drawMessage("Loading\u2026", "", TL.top);
		else if (tl.error) drawMessage("Can't load", tl.error, TL.top);
		else drawMessage("No messages", "Nothing to show in this room yet.", TL.top);
		return;
	}
	if (olderRow(tl)) {
		const y = TL.top - tl.sc;
		const label = tl.loadingOlder ? "Loading older\u2026" : "Older messages: gomuks web";
		if (y + OLDER_H > TL.top) g.textCentered(label, fonts.b14, theme.sub, CX, y + 3);
	}
	for (let i = 0; i < tl.msgs.length; i++) {
		const m = tl.msgs[i];
		const y = TL.top + m._y - tl.sc;
		if (y + m._h < TL.top || y > TL.bottom) continue;
		drawMessageBlock(m, y, i === tl.focus);
	}
	if (ROUND) g.fill(theme.bg, 0, TL.bottom, W, H - TL.bottom);
	drawHeader(tl.name);
	if (tl.unseen && !atBottom(tl)) {
		const label = "New messages";
		const y = ROUND ? TL.bottom - 4 : H - 24;
		const w = g.textWidth(label, fonts.b14) + 16;
		g.roundRect(theme.unread, CX - (w >> 1), y, w, 20, 10);
		g.textCentered(label, fonts.b14, theme.white, CX, y + 2);
	}
	if (ROUND && total > VIEW_H) {
		// Scroll position as a dot on the right, inside the bezel.
		const f = tl.sc / Math.max(1, total - VIEW_H);
		const yy = TL.top + 10 + Math.round(f * (VIEW_H - 20));
		const xx = CX + g.halfChord(yy) - 10;
		g.dot(theme.sub, xx, yy, 3);
	}
	hit(0, TL.top, W, VIEW_H, openActions);
}

function drawMessageBlock(m, y, focused) {
	const color = g.senderColor(m.c);
	// On the round screen a line cut by the header looks like stray marks,
	// so only whole lines are drawn there.
	const minY = ROUND ? TL.top - 2 : TL.top - 20;
	const maxY = ROUND ? TL.bottom - 20 : TL.bottom;
	if (focused) {
		const top = Math.max(y + 2, ROUND ? TL.top : 0);
		g.fill(color, TL.x + 1, top, 4, Math.min(y + m._h - 6, TL.bottom) - top);
	}
	if (y >= minY && y <= maxY) {
		g.text(m._name, fonts.b14, color, TEXT_X, y);
		g.textRight(m.t, fonts.b14, theme.sub, TEXT_X + TEXT_W, y);
	}
	let ly = y + 17;
	if (m._quote) {
		// The message this one replies to: a bar in its sender's colour.
		if (ly >= minY && ly <= maxY) {
			g.fill(g.senderColor(m.qc), TEXT_X, ly + 1, 3, 14);
			g.text(m._quote, fonts.b14, theme.sub, TEXT_X + 7, ly);
		}
		ly += 18;
	}
	for (const line of m._lines) {
		if (ly >= minY && ly <= maxY) g.text(line, fonts.r18, theme.fg, TEXT_X, ly);
		ly += 20;
	}
	if (m._react && ly >= minY && ly <= maxY) g.text(m._react, fonts.r18, theme.sub, TEXT_X, ly);
}

// ---- menus ------------------------------------------------------------------

// The message in focus, the target of replies and reactions.
function focusedMessage() {
	const tl = state.tl;
	return tl ? tl.msgs[tl.focus] : null;
}

// Who a reply goes to, for menu titles.
function replyLabel(m) {
	return m.me ? "Reply to yourself" : "Reply to " + m._name;
}

// A send target: a reply to message `m`, or a new message when m is null.
function target(m) {
	return m ? { re: m.i, label: replyLabel(m), quote: (m.me ? "You" : m._name) + ": " + (m._lines[0] || ""), qc: m.c } : { re: null, label: "New message" };
}

function openActions() {
	const tl = state.tl;
	if (!tl) return;
	const m = focusedMessage();
	const items = [];
	if (m) items.push({ label: replyLabel(m), act: () => openCompose(target(m)) });
	items.push({ label: "New message", act: () => openCompose(target(null)) });
	if (m) items.push({ label: "React", act: openReactions });
	items.push({ label: "Mark as read", act: () => {
		closeMenu();
		link.send("read", { k: tl.k, force: 1 });
	} });
	state.menu = { title: tl.name, font: fonts.b18, sel: 0, items };
	state.screen = "menu";
	draw();
}

// What to send: dictation first, then the configured quick replies.
function openCompose(to) {
	state.menu = {
		title: to.label,
		font: fonts.b18,
		sel: 0,
		items: [{ label: "Speak\u2026", act: () => startVoice(to) }].concat(
			state.cfg.qr.map((text) => ({ label: text, act: () => sendText(text, to) }))),
	};
	draw();
}

function openReactions() {
	const tl = state.tl;
	const m = tl?.msgs[tl.focus];
	if (!m) {
		closeMenu();
		toast("Nothing to react to", "error");
		return;
	}
	state.menu = {
		title: "React to " + (m.me ? "your message" : m._name),
		font: fonts.r24,
		sel: 0,
		items: state.cfg.re.map((key) => ({ label: key, act: () => {
			closeMenu();
			toast("Reacting\u2026", "info", 10000);
			link.send("react", { k: tl.k, i: m.i, key });
		} })),
	};
	draw();
}

function closeMenu() {
	state.menu = null;
	state.screen = state.tl ? "timeline" : "rooms";
	draw();
}

function drawMenu() {
	const menu = state.menu;
	if (ROUND) drawMenuRound(menu);
	else drawMenuRect(menu);
}

const MENU_ROW = 44;

function drawMenuRect(menu) {
	const visible = Math.floor((H - LIST_TOP) / MENU_ROW);
	const first = Math.max(0, Math.min(menu.sel - visible + 1, menu.items.length - visible));
	let y = LIST_TOP;
	for (let i = Math.max(0, first); i < menu.items.length && y < H; i++, y += MENU_ROW) {
		const selected = i === menu.sel;
		if (selected) g.fill(theme.selBg, 0, y, W, MENU_ROW);
		else g.hline(theme.line, 8, y + MENU_ROW - 1, W - 16);
		const ty = y + ((MENU_ROW - g.lineHeight(menu.font)) >> 1);
		g.text(g.truncate(menu.items[i].label, menu.font, W - 20), menu.font, selected ? theme.selFg : theme.fg, 10, ty);
		const index = i;
		hit(0, y, W, MENU_ROW, () => chooseMenu(index));
	}
	drawHeader(menu.title);
}

function drawMenuRound(menu) {
	const top = CY - (MENU_ROW >> 1) - 4;
	const h = MENU_ROW + 8;
	g.fill(theme.selBg, 0, top, W, h);
	const font = menu.font;
	const fh = g.lineHeight(font);
	const item = menu.items[menu.sel];
	g.textCentered(g.truncate(item.label, font, g.bandWidth(top, h, 14)), font, theme.selFg, CX, top + ((h - fh) >> 1));
	const sel = menu.sel;
	hit(0, top, W, h, () => chooseMenu(sel));
	let y = top;
	for (let i = menu.sel - 1; i >= 0 && y > 44; i--) {
		y -= MENU_ROW;
		drawRoundItem(menu, i, y);
	}
	y = top + h;
	for (let i = menu.sel + 1; i < menu.items.length && y < H - 30; i++, y += MENU_ROW) {
		drawRoundItem(menu, i, y);
	}
	drawHeader(menu.title);
}

function drawRoundItem(menu, i, y) {
	const avail = g.bandWidth(y + 8, 26, 16);
	if (avail < 40) return;
	const fh = g.lineHeight(menu.font);
	g.textCentered(g.truncate(menu.items[i].label, menu.font, avail), menu.font, theme.fg, CX, y + ((MENU_ROW - fh) >> 1));
	hit(0, y, W, MENU_ROW, () => chooseMenu(i));
}

function chooseMenu(index) {
	const menu = state.menu;
	if (!menu || !menu.items[index]) return;
	menu.sel = index;
	menu.items[index].act();
}

// ---- sending ----------------------------------------------------------------

// Sends `text` as a new message, or as a reply when to.re is set.
function sendText(text, to) {
	const tl = state.tl;
	if (!tl) return;
	state.menu = null;
	state.voice = null;
	state.screen = "timeline";
	toast(to && to.re !== null && to.re !== undefined ? "Sending reply\u2026" : "Sending\u2026", "info", 15000);
	const data = { k: tl.k, text };
	if (to && to.re !== null && to.re !== undefined) data.re = to.re;
	link.send("send", data);
	draw();
}

function onResult(d) {
	if (d.ok) {
		const label = d.w === "react" ? "Reacted" : d.w === "read" ? "Marked as read" : "Sent";
		toast(label, "ok");
		if (d.w !== "read") {
			vibe("tick");
			tint(TINT_SENT);
		}
	} else {
		toast(d.m || "Failed", "error", 3500);
		vibe("error");
	}
}

// ---- voice reply ------------------------------------------------------------

let dictation = null;
let voiceTimer = 0;

let voiceTarget = null;

// Dictation for a reply (to.re set) or a new message.
function startVoice(to) {
	if (!state.tl) return;
	voiceTarget = to;
	state.menu = null;
	state.screen = "timeline";
	draw();
	try {
		if (!dictation) {
			dictation = new Dictation({
				byteLength: 512,
				onReadable() {
					const text = (this.read() || "").trim();
					if (text) showVoicePreview(text, voiceTarget);
					else requestDraw();
				},
				onError(status) {
					console.log("dictation error " + status);
					requestDraw();
				},
			});
			// Our own preview replaces the system confirmation screen.
			dictation.configure({ confirm: false, errorDialogs: true });
		}
		dictation.start();
	} catch (e) {
		console.log("dictation: " + e);
		toast("Dictation unavailable", "error");
	}
}

function showVoicePreview(text, to) {
	if (!state.tl) return;
	state.voice = { text, to, start: Date.now() };
	state.screen = "voice";
	if (voiceTimer) clearInterval(voiceTimer);
	voiceTimer = setInterval(() => {
		const v = state.voice;
		if (!v) {
			stopVoiceTimer();
			return;
		}
		if (Date.now() - v.start >= VOICE_DELAY) {
			stopVoiceTimer();
			sendText(v.text, v.to);
			return;
		}
		draw();
	}, 100);
	draw();
}

function stopVoiceTimer() {
	if (voiceTimer) clearInterval(voiceTimer);
	voiceTimer = 0;
}

function cancelVoice() {
	stopVoiceTimer();
	state.voice = null;
	state.screen = "timeline";
	toast("Cancelled");
	draw();
}

function drawVoice() {
	const v = state.voice;
	const f = Math.min(1, (Date.now() - v.start) / VOICE_DELAY);
	const width = ROUND ? 186 : W - 16;
	const to = v.to;
	const replying = to && to.re !== null && to.re !== undefined;
	const lines = g.wrap(v.text, fonts.r24, width, ROUND ? 3 : 4);
	let top = ROUND ? 48 : 34;
	// For a reply, show what is being replied to above the text.
	if (replying) {
		const qx = ROUND ? CX - 80 : 8;
		const qw = ROUND ? 160 : W - 16;
		g.fill(g.senderColor(to.qc), qx, top, 3, 16);
		g.text(g.truncate(to.quote, fonts.b14, qw - 8), fonts.b14, theme.sub, qx + 7, top);
		top += 24;
	}
	const bodyH = lines.length * 26;
	let y = ROUND ? Math.max(top, CY - (bodyH >> 1) - 10) : top;
	for (const line of lines) {
		if (ROUND) g.textCentered(line, fonts.r24, theme.fg, CX, y);
		else g.text(line, fonts.r24, theme.fg, 8, y);
		y += 26;
	}
	const barW = ROUND ? 150 : W - 16;
	const barX = CX - (barW >> 1);
	const barY = ROUND ? H - 64 : H - 38;
	g.fill(theme.line, barX, barY, barW, 4);
	g.fill(theme.ok, barX, barY, Math.round(barW * f), 4);
	g.textCentered("Back cancels \u2022 Select sends", fonts.b14, theme.sub, CX, barY + 10);
	const left = Math.max(1, Math.ceil((VOICE_DELAY - (Date.now() - v.start)) / 1000));
	drawHeader((replying ? "Reply in " : "Sending in ") + left + "\u2026");
	hit(0, 0, W, H, () => {
		stopVoiceTimer();
		sendText(v.text, v.to);
	});
}

// ---- input ------------------------------------------------------------------

function press(button) {
	switch (state.screen) {
		case "rooms":
			if (button === "up") moveRoom(-1);
			else if (button === "down") moveRoom(1);
			else if (button === "select") {
				if (listItems().items.length) chooseRoom(state.sel);
				else if (state.roomsOk && !state.allRooms) setView(true);
				else requestRooms();
				return;
			} else if (button === "back") {
				if (typeof watch.exit === "function") watch.exit();
				return;
			}
			break;
		case "timeline":
			if (button === "up") scrollTimeline(-1);
			else if (button === "down") scrollTimeline(1);
			else if (button === "select") {
				openActions();
				return;
			} else if (button === "back") {
				closeRoom();
				return;
			}
			break;
		case "menu": {
			const menu = state.menu;
			if (button === "up") menu.sel = Math.max(0, menu.sel - 1);
			else if (button === "down") menu.sel = Math.min(menu.items.length - 1, menu.sel + 1);
			else if (button === "select") {
				chooseMenu(menu.sel);
				return;
			} else if (button === "back") {
				closeMenu();
				return;
			}
			break;
		}
		case "voice":
			if (button === "select") {
				stopVoiceTimer();
				sendText(state.voice.text, state.voice.to);
				return;
			}
			if (button === "back") {
				cancelVoice();
				return;
			}
			break;
	}
	draw();
}

new Button({
	types: ["up", "down"],
	single: { repeat: 150 },
	onPush(down, type) {
		if (down) press(type);
	},
});

new Button({
	type: "select",
	single: true,
	long: { delay: 600 },
	onPush(down, type, recognizer) {
		if (!down) return;
		if (recognizer === "long") {
			// Hold Select in a room to start a voice reply right away; in the
			// room list it switches between unread and all rooms.
			if (state.screen === "timeline") startVoice(target(focusedMessage()));
			else if (state.screen === "rooms") setView(!state.allRooms);
			return;
		}
		press("select");
	},
});

new Button({
	type: "back",
	single: true,
	onPush(down) {
		if (down) press("back");
	},
});

// Touch: tap = select the thing under the finger, vertical swipe = scroll,
// swipe right = back.
let touchStart = null;

function onTap(x, y) {
	for (let i = state.hits.length - 1; i >= 0; i--) {
		const h = state.hits[i];
		if (x >= h.x && x < h.x + h.w && y >= h.y && y < h.y + h.h) {
			h.action();
			return;
		}
	}
}

function onSwipe(dx, dy) {
	if (dx > 60 && Math.abs(dy) < 40) {
		press("back");
		return;
	}
	if (Math.abs(dy) < 25 || Math.abs(dy) < Math.abs(dx)) return;
	const steps = Math.max(1, Math.min(5, Math.round(Math.abs(dy) / 50)));
	// Finger moving up shows what is further down.
	const button = dy < 0 ? "down" : "up";
	for (let i = 0; i < steps; i++) press(button);
}

try {
	if (device.sensor.Touch) {
		new device.sensor.Touch({
			onSample() {
				const points = this.sample();
				if (!points) return;
				if (!points.length) {
					const t = touchStart;
					touchStart = null;
					if (!t) return;
					const dx = t.x - t.x0;
					const dy = t.y - t.y0;
					if (Math.abs(dx) < 12 && Math.abs(dy) < 12) onTap(t.x0, t.y0);
					else onSwipe(dx, dy);
					return;
				}
				const { x, y } = points[0];
				if (!touchStart) touchStart = { x0: x, y0: y, x, y };
				else {
					touchStart.x = x;
					touchStart.y = y;
				}
			},
		});
	}
} catch (e) {
	console.log("touch: " + e);
}

// ---- phone messages ---------------------------------------------------------

// Greets a (new) PebbleKit JS session with what the watch wants to show.
function sayHello() {
	link.lastSeq = -1;
	link.send("hi", { in: link.inbox, all: state.allRooms ? 1 : 0, off: state.roomOffset }, true);
}

// Older versions cached the room list on the watch; the phone keeps it now.
try {
	localStorage.removeItem("pm.rooms");
} catch (e) {
	// nothing stored
}

function onRooms(d) {
	const list = Array.isArray(d.m) ? d.m : [];
	// A list for the other view arrived after the user switched: ignore it.
	if (!!d.all !== state.allRooms) return;
	state.roomsLoading = false;
	state.moreRooms = !!d.more;
	if (state.allRooms && typeof d.off === "number") state.roomOffset = d.off;
	// Before its first sync the phone may have nothing; keep showing the
	// rooms cached from the last session until it does.
	if (!d.ok && !list.length && state.rooms.length) {
		requestDraw();
		return;
	}
	const prevKey = listItems().items[state.sel]?.k;
	state.rooms = list;
	state.roomsOk = !!d.ok;
	const at = state.rooms.findIndex((r) => r.k === prevKey);
	const { items, first } = listItems();
	if (at >= 0) state.sel = first + at;
	else if (state.pageDir) state.sel = state.pageDir > 0 ? first : first + state.rooms.length - 1;
	state.pageDir = 0;
	state.sel = Math.max(0, Math.min(state.sel, items.length - 1));
	logHeap("rooms " + state.rooms.length);
	if (state.roomsOk) {
		if (!state.flashed) {
			state.flashed = true;
			if (state.rooms.some((r) => r.h > 0)) tint(TINT_MENTION);
		}
	}
	if (state.tl) {
		const room = state.rooms.find((r) => r.k === state.tl.k);
		if (room) state.tl.name = room.n;
	}
	requestDraw();
}

function onAlert(d) {
	const tl = state.tl;
	if (tl && tl.k === d.k && state.screen === "timeline" && atBottom(tl)) return;
	vibe("mention");
	tint(TINT_MENTION);
	toast("Mention: " + d.n, "mention", 3000);
}

function onStatus(d) {
	const wasLive = state.status?.c === 2;
	state.status = d;
	const tl = state.tl;
	// A room that failed to open while offline loads once gomuks is back.
	if (d.c === 2 && !wasLive && tl && !tl.msgs.length && tl.error) {
		tl.error = "";
		tl.loading = true;
		link.send("open", { k: tl.k }, true);
	}
	requestDraw();
}

function onConfig(d) {
	state.cfg = {
		theme: d.theme === "light" ? "light" : "dark",
		vibe: d.vibe !== false,
		tint: d.tint !== false,
		qr: Array.isArray(d.qr) && d.qr.length ? d.qr : DEFAULT_CFG.qr,
		re: Array.isArray(d.re) && d.re.length ? d.re : DEFAULT_CFG.re,
	};
	g.setTheme(state.cfg.theme);
	saveJSON("pm.cfg", state.cfg);
	requestDraw();
}

link.start({
	onReady() {
		sayHello();
		if (state.tl) link.send("open", { k: state.tl.k }, true);
	},
	onMessage(type, d) {
		switch (type) {
			case "cfg": onConfig(d); break;
			case "st": onStatus(d); break;
			case "rooms": onRooms(d); break;
			case "tl": onTimeline(d); break;
			case "upd": onUpdate(d); break;
			case "tle":
				if (state.tl && state.tl.k === d.k) {
					state.tl.loading = false;
					state.tl.loadingOlder = false;
					state.tl.error = d.m || "Error";
					if (state.tl.msgs.length) toast(state.tl.error, "error", 3000);
					requestDraw();
				}
				break;
			case "res": onResult(d); break;
			case "alert": onAlert(d); break;
		}
	},
});

watch.addEventListener("connected", () => {
	const was = state.phone;
	state.phone = !!watch.connected.pebblekit;
	// A reconnect starts a fresh PebbleKit JS on the phone, which needs to
	// hear from the watch again.
	if (state.phone && !was) {
		sayHello();
		if (state.tl) link.send("open", { k: state.tl.k }, true);
	}
	requestDraw();
});

watch.addEventListener("didFocus", (inFocus) => {
	if (inFocus) draw();
});

draw();
