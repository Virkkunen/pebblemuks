// Settings stored on the phone in PebbleKit JS localStorage.
//
// The password stays on the phone: it is used for HTTP Basic Auth against
// gomuks and is never sent to the watch or embedded in the config page.
//
// PebbleKit JS is bundled by webpack 1 (ES2015 syntax only), so this file
// avoids async/await, object spread and optional chaining.

var STORAGE_KEY = "pm.settings";

var LIMITS = {
  listItems: 8,
  listItemChars: 60,
  minRooms: 5,
  maxRooms: 20,
};

var DEFAULTS = {
  server: "",
  username: "",
  password: "",
  quickReplies: ["On my way", "\uD83D\uDC4D", "Will check later", "Can't talk now, will reply soon", "Thanks!"],
  reactions: ["\uD83D\uDC4D", "\u2764\uFE0F", "\uD83D\uDE02", "\u2705", "\uD83D\uDC40", "\uD83C\uDF89"],
  // Rooms whose only unreads are silent (muted or mentions-only rooms).
  showSilent: false,
  showLowPriority: false,
  showFavourites: true,
  maxRooms: 15,
  theme: "dark",
  vibe: true,
  tint: true,
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// Accepts "gomuks.example.com", "https://example.com/gomuks/",
// "https://host/_gomuks/websocket" and returns the base URL that the
// "/_gomuks/..." API paths are appended to.
function normalizeServer(input) {
  var url = String(input == null ? "" : input).trim();
  if (!url) {
    return { ok: false, url: "", error: "Server URL is empty" };
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    url = "https://" + url;
  }
  var scheme = url.slice(0, url.indexOf(":")).toLowerCase();
  if (scheme === "ws") {
    url = "http" + url.slice(2);
    scheme = "http";
  } else if (scheme === "wss") {
    url = "https" + url.slice(3);
    scheme = "https";
  }
  if (scheme !== "http" && scheme !== "https") {
    return { ok: false, url: "", error: "Server URL must start with http:// or https://" };
  }
  url = url.replace(/[?#].*$/, "");
  var apiIndex = url.indexOf("/_gomuks");
  if (apiIndex !== -1) {
    url = url.slice(0, apiIndex);
  }
  url = url.replace(/\/+$/, "");
  var rest = url.slice(scheme.length + 3);
  var host = rest.split("/")[0];
  if (!host || /[\s@]/.test(host)) {
    return { ok: false, url: "", error: "Server URL has no valid host name" };
  }
  return { ok: true, url: scheme + "://" + rest, error: "" };
}

// One entry per line (or an array); blank lines are dropped.
function parseList(input, fallback) {
  var items = Array.isArray(input) ? input : String(input == null ? "" : input).split(/\r?\n/);
  var out = [];
  for (var i = 0; i < items.length && out.length < LIMITS.listItems; i++) {
    var item = String(items[i] == null ? "" : items[i]).replace(/\s+/g, " ").trim();
    if (!item) continue;
    if (item.length > LIMITS.listItemChars) item = item.slice(0, LIMITS.listItemChars);
    if (out.indexOf(item) === -1) out.push(item);
  }
  return out.length ? out : clone(fallback);
}

function toBool(value, fallback) {
  if (value === true || value === "true" || value === 1 || value === "1" || value === "on") return true;
  if (value === false || value === "false" || value === 0 || value === "0" || value === "off") return false;
  return fallback;
}

function toRoomLimit(value, fallback) {
  var n = parseInt(value, 10);
  if (isNaN(n)) return fallback;
  return Math.max(LIMITS.minRooms, Math.min(LIMITS.maxRooms, n));
}

// Builds a complete, valid settings object from untrusted input (the config
// page response or a stored value), using `base` for anything missing.
function sanitize(input, base) {
  base = base || DEFAULTS;
  input = input || {};
  var out = clone(base);
  if (input.server !== undefined) {
    var server = normalizeServer(input.server);
    out.server = server.ok ? server.url : "";
  }
  if (input.username !== undefined) {
    out.username = String(input.username).trim();
  }
  // An empty password field on the config page means "keep the current one".
  if (typeof input.password === "string" && input.password !== "") {
    out.password = input.password;
  }
  if (input.quickReplies !== undefined) out.quickReplies = parseList(input.quickReplies, DEFAULTS.quickReplies);
  if (input.reactions !== undefined) out.reactions = parseList(input.reactions, DEFAULTS.reactions);
  out.showSilent = toBool(input.showSilent, out.showSilent);
  out.showLowPriority = toBool(input.showLowPriority, out.showLowPriority);
  out.showFavourites = toBool(input.showFavourites, out.showFavourites);
  out.maxRooms = toRoomLimit(input.maxRooms, out.maxRooms);
  if (input.theme === "dark" || input.theme === "light") out.theme = input.theme;
  out.vibe = toBool(input.vibe, out.vibe);
  out.tint = toBool(input.tint, out.tint);
  return out;
}

// Applies a config page response on top of the current settings and reports
// what kind of restart is needed.
function applyConfigResponse(current, response) {
  var next = sanitize(response, current);
  var errors = [];
  if (response && response.server !== undefined && String(response.server).trim() !== "") {
    var server = normalizeServer(response.server);
    if (!server.ok) errors.push(server.error);
  }
  var accountChanged = next.server !== current.server ||
    next.username !== current.username ||
    next.password !== current.password;
  var filterChanged = next.showSilent !== current.showSilent ||
    next.showLowPriority !== current.showLowPriority ||
    next.showFavourites !== current.showFavourites ||
    next.maxRooms !== current.maxRooms;
  return { settings: next, errors: errors, accountChanged: accountChanged, filterChanged: filterChanged };
}

function isConfigured(settings) {
  return !!(settings.server && settings.username && settings.password);
}

function load(storage) {
  var raw = null;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch (e) {
    raw = null;
  }
  if (!raw) return clone(DEFAULTS);
  try {
    return sanitize(JSON.parse(raw), DEFAULTS);
  } catch (e) {
    return clone(DEFAULTS);
  }
}

function save(storage, settings) {
  storage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

// The part of the settings the watch needs. Never includes credentials.
function watchConfig(settings) {
  return {
    theme: settings.theme,
    vibe: settings.vibe,
    tint: settings.tint,
    qr: settings.quickReplies,
    re: settings.reactions,
  };
}

module.exports = {
  STORAGE_KEY: STORAGE_KEY,
  DEFAULTS: DEFAULTS,
  LIMITS: LIMITS,
  normalizeServer: normalizeServer,
  parseList: parseList,
  sanitize: sanitize,
  applyConfigResponse: applyConfigResponse,
  isConfigured: isConfigured,
  load: load,
  save: save,
  watchConfig: watchConfig,
};
