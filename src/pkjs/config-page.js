// Builds the settings page that the Pebble mobile app opens when the user taps
// the gear icon. The page is a data: URL, so it needs no hosting; it returns
// its result by navigating to pebblejs://close#<json> (or to the emulator's
// return_to URL when one is given).
//
// The saved password is never written into the page. Leaving the field empty
// keeps the stored password.

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function checkbox(id, label, checked, hint) {
  return '<label class="check"><input type="checkbox" id="' + id + '"' + (checked ? " checked" : "") + ">" +
    "<span>" + escapeHtml(label) + (hint ? '<small>' + escapeHtml(hint) + "</small>" : "") + "</span></label>";
}

var STYLE = [
  "*{box-sizing:border-box}",
  "body{margin:0;padding:16px;font:16px/1.4 -apple-system,Roboto,sans-serif;background:#111;color:#eee}",
  "h1{font-size:22px;margin:0 0 4px}",
  "h2{font-size:15px;text-transform:uppercase;letter-spacing:.05em;color:#8ab4ff;margin:24px 0 8px}",
  "p.lead{margin:0 0 8px;color:#bbb}",
  "label.field{display:block;margin:12px 0 4px;font-weight:600}",
  "input[type=text],input[type=url],input[type=password],input[type=number],textarea,select{width:100%;padding:10px;border:1px solid #444;border-radius:8px;background:#1c1c1c;color:#fff;font:inherit}",
  "textarea{min-height:120px}",
  "small{display:block;color:#999;font-weight:400}",
  "label.check{display:flex;gap:10px;align-items:flex-start;margin:10px 0}",
  "label.check input{width:22px;height:22px;margin-top:2px}",
  ".err{background:#5a1010;border:1px solid #c33;padding:10px;border-radius:8px;margin:12px 0}",
  "button{display:block;width:100%;margin:24px 0 8px;padding:14px;border:0;border-radius:10px;background:#2f6fe0;color:#fff;font:inherit;font-weight:700}",
  "button.secondary{background:#333;margin-top:0}",
].join("");

var SCRIPT = [
  "(function(){",
  "function v(id){return document.getElementById(id).value;}",
  "function c(id){return document.getElementById(id).checked;}",
  "function target(){var m=/[?&]return_to=([^&]*)/.exec(location.search);return m?decodeURIComponent(m[1]):'pebblejs://close#';}",
  "document.getElementById('save').addEventListener('click',function(){",
  "var out={server:v('server'),username:v('username'),password:v('password'),",
  "quickReplies:v('quickReplies'),reactions:v('reactions'),",
  "showSilent:c('showSilent'),showLowPriority:c('showLowPriority'),showFavourites:c('showFavourites'),",
  "maxRooms:v('maxRooms'),theme:v('theme'),vibe:c('vibe'),tint:c('tint')};",
  "location.href=target()+encodeURIComponent(JSON.stringify(out));",
  "});",
  "document.getElementById('cancel').addEventListener('click',function(){location.href=target();});",
  "})();",
].join("");

// settings: current settings. errors: messages from the previous save, shown at the top.
function buildConfigHtml(settings, errors) {
  var hasPassword = !!settings.password;
  var errorHtml = (errors || []).map(function (e) {
    return '<div class="err">' + escapeHtml(e) + "</div>";
  }).join("");
  return "<!DOCTYPE html><html><head><meta charset=\"utf-8\">" +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    "<title>pebblemuks</title><style>" + STYLE + "</style></head><body>" +
    "<h1>pebblemuks</h1>" +
    '<p class="lead">Connects your watch to your own gomuks backend. Your password stays on this phone.</p>' +
    errorHtml +
    "<h2>gomuks server</h2>" +
    '<label class="field" for="server">Server URL<small>The address you open gomuks web at, e.g. https://gomuks.example.com</small></label>' +
    '<input type="url" id="server" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="https://gomuks.example.com" value="' + escapeHtml(settings.server) + '">' +
    '<label class="field" for="username">Username<small>The gomuks web login, not your Matrix ID</small></label>' +
    '<input type="text" id="username" autocapitalize="off" autocorrect="off" spellcheck="false" value="' + escapeHtml(settings.username) + '">' +
    '<label class="field" for="password">Password' + (hasPassword ? "<small>Leave empty to keep the saved password</small>" : "") + "</label>" +
    '<input type="password" id="password" autocomplete="off" placeholder="' + (hasPassword ? "\u2022\u2022\u2022\u2022\u2022\u2022 (unchanged)" : "") + '" value="">' +
    "<h2>Room list</h2>" +
    checkbox("showFavourites", "Always show favourites", settings.showFavourites, "Rooms tagged as favourite appear even without unreads") +
    checkbox("showSilent", "Show muted rooms", settings.showSilent, "Rooms whose unread messages don't notify you (muted or mentions-only)") +
    checkbox("showLowPriority", "Show low priority rooms", settings.showLowPriority, "Low priority rooms always appear when they mention you") +
    '<label class="field" for="maxRooms">Maximum rooms on the watch</label>' +
    '<input type="number" id="maxRooms" min="5" max="20" value="' + escapeHtml(settings.maxRooms) + '">' +
    "<h2>Replies</h2>" +
    '<label class="field" for="quickReplies">Quick replies<small>One per line, up to 8</small></label>' +
    '<textarea id="quickReplies">' + escapeHtml(settings.quickReplies.join("\n")) + "</textarea>" +
    '<label class="field" for="reactions">Reactions<small>One emoji per line, up to 8</small></label>' +
    '<textarea id="reactions">' + escapeHtml(settings.reactions.join("\n")) + "</textarea>" +
    "<h2>Watch</h2>" +
    '<label class="field" for="theme">Theme</label>' +
    '<select id="theme"><option value="dark"' + (settings.theme === "dark" ? " selected" : "") + ">Dark</option>" +
    '<option value="light"' + (settings.theme === "light" ? " selected" : "") + ">Light</option></select>" +
    checkbox("vibe", "Vibrate on send and mentions", settings.vibe) +
    checkbox("tint", "Tint the backlight (Pebble Time 2)", settings.tint, "Red for mentions, green when a message is sent") +
    '<button id="save" type="button">Save</button>' +
    '<button id="cancel" class="secondary" type="button">Cancel</button>' +
    "<script>" + SCRIPT + "</script></body></html>";
}

function buildConfigUrl(settings, errors) {
  return "data:text/html;charset=utf-8," + encodeURIComponent(buildConfigHtml(settings, errors));
}

// The response arrives percent-decoded once on Android; the emulator passes
// the raw query string. Accept both.
function parseConfigResponse(response) {
  if (!response) return null;
  var text = String(response);
  try {
    return JSON.parse(text);
  } catch (e) {
    // fall through
  }
  try {
    return JSON.parse(decodeURIComponent(text));
  } catch (e) {
    return null;
  }
}

module.exports = {
  escapeHtml: escapeHtml,
  buildConfigHtml: buildConfigHtml,
  buildConfigUrl: buildConfigUrl,
  parseConfigResponse: parseConfigResponse,
};
