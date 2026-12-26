// The phone half of pebblemuks. It owns the gomuks connection and turns
// gomuks data into small records for the watch, so the watch never parses
// Matrix payloads and Bluetooth only carries what is on screen.
//
// Phone -> watch message types (TYPE key; DATA is JSON):
//   cfg    {theme, vibe, tint, qr: [quick replies], re: [reactions]}
//   st     {c: 0 offline | 1 syncing | 2 live, m: text, e: "setup"|"auth"|"server"|""}
//   rooms  batch of room records (see rooms.toWatchRoom); ok: first sync done,
//          all: 1 for the all-rooms view, off: index of the first room sent,
//          more: there are rooms after this page
//   tl     batch of messages for room k; o: "r" replace, "o" older, "n" new; more: has older
//   upd    {k, m: message} replaces message m.i
//   tle    {k, m: error text} the timeline couldn't load
//   res    {w: "send"|"react"|"read", ok, m: error text}
//   alert  {k, n: room name} a new mention arrived
// Watch -> phone:
//   hi {in: inbox bytes, all, off}, open {k}, close {}, older {k},
//   read {k, force}, send {k, text, re: rowid to reply to}, react {k, i, key},
//   rooms {all, off},
//   k {SEQ} acknowledges a phone message

var Settings = require("./settings");
var ConfigPage = require("./config-page");
var rooms = require("./rooms");
var timeline = require("./timeline");
var GomuksClient = require("./gomuks").GomuksClient;
var WatchLink = require("./watchlink").WatchLink;

var CACHE_KEY = "pm.cache";
var READY_KEY = "15025"; // Alloy's PebbleKit JS ready handshake (pebble/message)
// The all-rooms view is sent one page at a time; the watch never holds more.
var ALL_PAGE = 15;
var PAGE_LIMIT = 20;
var MIN_MESSAGES = 8;
var MAX_PAGES = 3;
// The watch keeps few messages in memory: the newest 15 on open, 10 more per
// "older" request.
var OPEN_MESSAGES = 15;
var OLDER_MESSAGES = 10;
var SEND_TIMEOUT = 30000;
var ROOMS_DEBOUNCE = 300;
var CACHE_DEBOUNCE = 3000;

var STATUS_TEXT = {
  connecting: [1, "Connecting\u2026", ""],
  syncing: [1, "Syncing\u2026", ""],
  live: [2, "", ""],
  reconnecting: [0, "Reconnecting\u2026", ""],
  network_error: [0, "Can't reach gomuks. Retrying\u2026", "net"],
  auth_error: [0, "Wrong gomuks username or password. Fix it in the settings on your phone.", "auth"],
  server_error: [0, "That server didn't answer like gomuks. Retrying\u2026", "server"],
  not_logged_in: [0, "gomuks isn't logged in to Matrix yet. Log in with gomuks web first.", "server"],
  not_verified: [0, "Verify this gomuks session in gomuks web first.", "server"],
};

function createApp(env) {
  var Pebble = env.Pebble;
  var storage = env.localStorage;
  var timers = env.timers || {};
  var setTimeout_ = timers.setTimeout || setTimeout;
  var clearTimeout_ = timers.clearTimeout || clearTimeout;
  var log = env.log || function (m) {
    console.log("pebblemuks: " + m);
  };
  var now = env.now || function () {
    return Date.now();
  };

  var settings = Settings.load(storage);
  var configErrors = [];
  var store = new rooms.RoomStore();
  var consistent = false; // the store matches gomuks (after init_complete)
  var live = false;
  var client = null;
  var clientStatus = "";
  var syncStatus = "ok";
  var watchReady = false;
  var keys = { byRoom: {}, byKey: {}, next: 1 };
  var open = null;
  var pendingSends = {}; // rowid -> {kind, timer, key}
  var finishedSends = {}; // rowid -> error text or "" (send_complete before the response)
  var lastRoomsJson = "";
  // Which room list the watch shows: unread rooms (+ favourites) or one
  // page of all rooms, starting at `offset`.
  var view = { all: false, offset: 0 };
  var roomsTimer = null;
  var cacheTimer = null;
  var lastHighlights = {};

  var link = new WatchLink({
    sendAppMessage: function (dict, ok, fail) {
      Pebble.sendAppMessage(dict, ok, fail);
    },
    setTimeout: setTimeout_,
    clearTimeout: clearTimeout_,
    log: log,
  });

  function accountKey() {
    return settings.server + "|" + settings.username;
  }

  function keyFor(roomId) {
    var k = keys.byRoom[roomId];
    if (!k) {
      k = keys.next++;
      keys.byRoom[roomId] = k;
      keys.byKey[k] = roomId;
    }
    return k;
  }

  function roomFor(k) {
    return keys.byKey[k] || null;
  }

  // ---- watch status -------------------------------------------------------

  function currentStatus() {
    if (!Settings.isConfigured(settings)) {
      return { c: 0, m: "Open the pebblemuks settings in the Pebble app on your phone.", e: "setup" };
    }
    var s = STATUS_TEXT[clientStatus] || STATUS_TEXT.connecting;
    var out = { c: s[0], m: s[1], e: s[2] };
    if (clientStatus === "live" && syncStatus !== "ok") {
      out = { c: 1, m: syncStatus === "waiting" ? "gomuks is waiting for the homeserver" : "gomuks can't reach the homeserver", e: "" };
    }
    return out;
  }

  function sendStatus() {
    if (watchReady) link.send("st", currentStatus(), { key: "st" });
  }

  function sendConfig() {
    if (watchReady) link.send("cfg", Settings.watchConfig(settings), { key: "cfg" });
  }

  // ---- room list ----------------------------------------------------------

  function roomList() {
    var result = view.all ? store.allRooms(view.offset, ALL_PAGE) : { rooms: store.visibleRooms(settings), offset: 0, more: false };
    view.offset = result.offset;
    return {
      more: result.more,
      offset: result.offset,
      items: result.rooms.map(function (room) {
        return rooms.toWatchRoom(room, keyFor(room.id));
      }),
    };
  }

  function setView(data) {
    if (data.all !== undefined) view.all = !!data.all;
    var offset = parseInt(data.off, 10);
    view.offset = isNaN(offset) || offset < 0 ? 0 : offset;
  }

  // Before the first sync finishes the list may be incomplete, so it is only
  // sent when the watch asks for it (force); the watch then shows "Syncing".
  function pushRooms(force) {
    if (!watchReady) return;
    if (!consistent && !force) return;
    var list = roomList();
    var json = (consistent ? "1" : "0") + (view.all ? "a" + list.offset : "u") + (list.more ? "+" : "") + JSON.stringify(list.items);
    if (!force && json === lastRoomsJson) return;
    lastRoomsJson = json;
    // ok: 0 while the first sync is still running, so an empty list isn't
    // shown as "all caught up".
    link.sendBatch("rooms", { ok: consistent ? 1 : 0, all: view.all ? 1 : 0, off: list.offset, more: list.more ? 1 : 0 }, list.items, { key: "rooms" });
  }

  function scheduleRooms() {
    if (roomsTimer) return;
    roomsTimer = setTimeout_(function () {
      roomsTimer = null;
      pushRooms(false);
    }, ROOMS_DEBOUNCE);
  }

  function saveCache() {
    if (!consistent) return;
    try {
      // Keep the room keys of rooms that still exist, so the room list the
      // watch cached last time still points at the right rooms.
      var savedKeys = {};
      Object.keys(keys.byRoom).forEach(function (id) {
        if (store.rooms[id]) savedKeys[id] = keys.byRoom[id];
      });
      storage.setItem(CACHE_KEY, JSON.stringify({
        acct: accountKey(),
        store: store.serialize(),
        keys: savedKeys,
        next: keys.next,
      }));
    } catch (e) {
      log("cache save failed: " + e);
    }
  }

  function scheduleCache() {
    if (cacheTimer) return;
    cacheTimer = setTimeout_(function () {
      cacheTimer = null;
      saveCache();
    }, CACHE_DEBOUNCE);
  }

  function restoreCache() {
    var raw = null;
    try {
      raw = storage.getItem(CACHE_KEY);
    } catch (e) {
      raw = null;
    }
    if (!raw) return false;
    try {
      var data = JSON.parse(raw);
      if (data.acct !== accountKey()) return false;
      if (!store.restore(data.store)) return false;
      keys = { byRoom: {}, byKey: {}, next: data.next || 1 };
      Object.keys(data.keys || {}).forEach(function (id) {
        var k = data.keys[id];
        keys.byRoom[id] = k;
        keys.byKey[k] = id;
        if (k >= keys.next) keys.next = k + 1;
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  function dropCache() {
    try {
      storage.removeItem(CACHE_KEY);
    } catch (e) {
      // ignore
    }
    store.clear();
    keys = { byRoom: {}, byKey: {}, next: 1 };
    consistent = false;
    lastRoomsJson = "";
  }

  // Mentions that arrive while the app is open buzz the watch.
  function detectMentions(changed) {
    changed.forEach(function (id) {
      var room = store.get(id);
      var before = lastHighlights[id] || 0;
      var after = room ? room.hl : 0;
      lastHighlights[id] = after;
      if (room && after > before && watchReady) {
        link.send("alert", { k: keyFor(id), n: timeline.clip(room.name, 40) });
      }
    });
  }

  function snapshotHighlights() {
    lastHighlights = {};
    Object.keys(store.rooms).forEach(function (id) {
      lastHighlights[id] = store.rooms[id].hl;
    });
  }

  // Previews from live syncs name senders by user ID until their member
  // events are fetched.
  var namesTimer = null;
  function scheduleNameLookup() {
    if (namesTimer) return;
    namesTimer = setTimeout_(function () {
      namesTimer = null;
      if (!client || !client.isOpen()) return;
      var wanted = store.missingPreviewNames().slice(0, 50);
      if (!wanted.length) return;
      client.request("get_specific_room_state", { keys: wanted }).then(function (evts) {
        (evts || []).forEach(function (evt) {
          var name = timeline.memberName(evt);
          if (name && evt.state_key && evt.room_id) store.namesFor(evt.room_id)[evt.state_key] = name;
        });
        if (store.refreshPreviews()) scheduleRooms();
      }, function (err) {
        log("name lookup failed: " + err.message);
      });
    }, 200);
  }

  // ---- open room timeline -------------------------------------------------

  // Finds an event of the open room by event ID: loaded timeline events and
  // the reply targets gomuks sends along with a page (related_events).
  function lookupEvent(eventId) {
    if (!open || !eventId) return null;
    var row = open.rowByEventId[eventId];
    if (row !== undefined && open.events[row]) return open.events[row].event;
    var keys = Object.keys(open.related);
    for (var i = 0; i < keys.length; i++) {
      var evt = open.related[keys[i]];
      if (evt && evt.event_id === eventId) return evt;
    }
    return null;
  }

  function convertContext() {
    return {
      ownUserId: store.ownUserId,
      names: open ? open.names : {},
      related: open ? open.related : {},
      lookup: lookupEvent,
      now: now(),
    };
  }

  function rememberEvent(evt) {
    if (!open) return;
    open.events[evt.rowid] = {
      event: evt,
      eventId: evt.event_id,
      reactions: Object.assign({}, evt.reactions || {}),
      shown: false,
    };
    if (evt.event_id) open.rowByEventId[evt.event_id] = evt.rowid;
  }

  function trackNewest(evt) {
    if (!open || !evt.event_id || evt.event_id.charAt(0) !== "$") return;
    if (!open.newestTs || evt.timestamp >= open.newestTs) {
      open.newestTs = evt.timestamp;
      open.newestEventId = evt.event_id;
    }
  }

  function fetchNames(roomId, events) {
    var names = store.namesFor(roomId);
    var wanted = {};
    events.forEach(function (evt) {
      if (evt.sender && !names[evt.sender]) wanted[evt.sender] = true;
    });
    var senders = Object.keys(wanted);
    if (!senders.length) return Promise.resolve(names);
    return client.request("get_specific_room_state", {
      keys: senders.map(function (s) {
        return { room_id: roomId, type: "m.room.member", state_key: s };
      }),
    }).then(function (evts) {
      (evts || []).forEach(function (evt) {
        var name = timeline.memberName(evt);
        if (name && evt.state_key) names[evt.state_key] = name;
      });
      return names;
    }, function (err) {
      log("member lookup failed: " + err.message);
      return names;
    });
  }

  // Loads pages until there are enough messages to show (state events and
  // reactions are skipped, so one page can hold few messages).
  function loadPages(roomId, maxTimelineId) {
    var collected = [];
    var related = {};
    var hasMore = true;
    var oldest = maxTimelineId || 0;
    var pages = 0;
    function step() {
      pages++;
      var params = { room_id: roomId, limit: PAGE_LIMIT };
      if (oldest) params.max_timeline_id = oldest;
      return client.request("paginate", params).then(function (resp) {
        var events = (resp && resp.events) || [];
        (resp && resp.related_events || []).forEach(function (evt) {
          related[evt.rowid] = evt;
        });
        events.forEach(function (evt) {
          collected.push(evt);
          if (evt.timeline_rowid && (!oldest || evt.timeline_rowid < oldest)) oldest = evt.timeline_rowid;
        });
        hasMore = !!(resp && resp.has_more) && events.length > 0;
        var shown = collected.filter(function (evt) {
          return timeline.eventText(evt, "", related) !== null;
        }).length;
        if (hasMore && shown < MIN_MESSAGES && pages < MAX_PAGES) return step();
        return { events: collected, related: related, hasMore: hasMore, oldest: oldest };
      });
    }
    return step();
  }

  // Converts a page (newest first) to watch messages, oldest first, keeping
  // only the newest `max`. Returns {msgs, oldest, cut}: oldest is the timeline
  // position to continue from, cut is true when messages were left out.
  function convertPage(page, max) {
    Object.keys(page.related).forEach(function (rowid) {
      open.related[rowid] = page.related[rowid];
    });
    // Edits usually arrive in the same page as the message they change.
    page.events.forEach(function (evt) {
      open.related[evt.rowid] = evt;
    });
    var ctx = convertContext();
    var msgs = [];
    var oldest = page.oldest;
    var cut = false;
    for (var i = 0; i < page.events.length; i++) {
      var evt = page.events[i];
      trackNewest(evt);
      var msg = timeline.toWatchMessage(evt, ctx);
      if (!msg) continue;
      if (msgs.length >= max) {
        cut = true;
        break;
      }
      rememberEvent(evt);
      open.events[evt.rowid].shown = true;
      msgs.push(msg);
      if (evt.timeline_rowid) oldest = evt.timeline_rowid;
    }
    msgs.reverse();
    return { msgs: msgs, oldest: cut ? oldest : page.oldest, cut: cut };
  }

  function openRoom(k) {
    var roomId = roomFor(k);
    if (!roomId || !client || !client.isOpen()) {
      link.send("tle", { k: k, m: roomId ? "Offline. Waiting for gomuks\u2026" : "Room not found" });
      return;
    }
    open = {
      roomId: roomId,
      key: k,
      events: {},
      rowByEventId: {},
      related: {},
      names: store.namesFor(roomId),
      newestEventId: "",
      newestTs: 0,
      oldest: 0,
      hasMore: true,
      ownRows: {},
      generation: (open ? open.generation : 0) + 1,
    };
    var gen = open.generation;
    loadPages(roomId, 0).then(function (page) {
      if (!open || open.generation !== gen) return null;
      return fetchNames(roomId, page.events).then(function () {
        return page;
      });
    }).then(function (page) {
      if (!page || !open || open.generation !== gen) return;
      var res = convertPage(page, OPEN_MESSAGES);
      open.oldest = res.oldest;
      open.hasMore = page.hasMore || res.cut;
      link.sendBatch("tl", { k: k, o: "r", more: open.hasMore ? 1 : 0 }, res.msgs, { key: "tl" });
    }).catch(function (err) {
      log("open room failed: " + err.message);
      if (open && open.generation === gen) link.send("tle", { k: k, m: "Couldn't load messages" });
    });
  }

  function loadOlder(k) {
    if (!open || open.key !== k || !open.hasMore || open.loadingOlder) {
      if (open && open.key === k && !open.hasMore) link.sendBatch("tl", { k: k, o: "o", more: 0 }, []);
      return;
    }
    open.loadingOlder = true;
    var gen = open.generation;
    var roomId = open.roomId;
    loadPages(roomId, open.oldest).then(function (page) {
      return fetchNames(roomId, page.events).then(function () {
        return page;
      });
    }).then(function (page) {
      if (!open || open.generation !== gen) return;
      open.loadingOlder = false;
      var res = convertPage(page, OLDER_MESSAGES);
      open.oldest = res.oldest;
      open.hasMore = page.hasMore || res.cut;
      link.sendBatch("tl", { k: k, o: "o", more: open.hasMore ? 1 : 0 }, res.msgs);
    }).catch(function (err) {
      if (open && open.generation === gen) open.loadingOlder = false;
      log("load older failed: " + err.message);
      link.send("tle", { k: k, m: "Couldn't load older messages" });
    });
  }

  function updateShown(rowid) {
    var meta = open.events[rowid];
    if (!meta || !meta.shown) return;
    var evt = meta.event;
    if (!evt) return;
    evt.reactions = meta.reactions;
    var msg = timeline.toWatchMessage(evt, convertContext());
    if (msg) link.send("upd", { k: open.key, m: msg });
  }

  function applyLiveTimeline(data) {
    if (!open) return;
    if (data.reset) {
      openRoom(open.key);
      return;
    }
    var byRowId = {};
    (data.events || []).forEach(function (evt) {
      byRowId[evt.rowid] = evt;
      if (evt.type === "m.room.member" && evt.state_key) {
        var name = timeline.memberName(evt);
        if (name) open.names[evt.state_key] = name;
      }
      open.related[evt.rowid] = evt;
    });
    var added = [];
    (data.timeline || []).forEach(function (tuple) {
      var evt = byRowId[tuple.event_rowid];
      if (!evt) return;
      trackNewest(evt);
      var type = timeline.eventType(evt);
      var content = timeline.eventContent(evt);
      var rel = timeline.relationOf(content);
      var targetRow = rel.event_id ? open.rowByEventId[rel.event_id] : undefined;
      if (type === "m.reaction" && rel.rel_type === "m.annotation") {
        var own = open.ownRows[evt.rowid] || (evt.transaction_id && open.ownRows[evt.transaction_id]);
        if (targetRow !== undefined && rel.key && !own && !evt.redacted_by) {
          var r = open.events[targetRow].reactions;
          r[rel.key] = (r[rel.key] || 0) + 1;
          updateShown(targetRow);
        }
        return;
      }
      if (timeline.isEdit(evt)) {
        if (targetRow !== undefined && open.events[targetRow].event) {
          open.events[targetRow].event.last_edit_rowid = evt.rowid;
          updateShown(targetRow);
        }
        return;
      }
      if (type === "m.room.redaction") {
        var redacted = content.redacts || evt.redacts;
        var row = redacted ? open.rowByEventId[redacted] : undefined;
        if (row !== undefined && open.events[row].shown) {
          var base = open.events[row].event;
          link.send("upd", {
            k: open.key,
            m: { i: row, s: base ? (open.names[base.sender] || timeline.localpart(base.sender)) : "", c: base ? timeline.userColorIndex(base.sender) : 0,
              t: base ? timeline.formatTime(base.timestamp, now()) : "", b: "[deleted]" },
          });
        }
        return;
      }
      if (open.events[evt.rowid] && open.events[evt.rowid].shown) {
        // Our own local echo coming back from the server.
        open.events[evt.rowid].eventId = evt.event_id;
        if (evt.event_id) open.rowByEventId[evt.event_id] = evt.rowid;
        return;
      }
      rememberEvent(evt);
      var msg = timeline.toWatchMessage(evt, convertContext());
      if (msg) {
        open.events[evt.rowid].shown = true;
        added.push(msg);
      }
    });
    if (added.length) link.sendBatch("tl", { k: open.key, o: "n", more: open.hasMore ? 1 : 0 }, added);
  }

  function applyDecrypted(data) {
    if (!open || data.room_id !== open.roomId) return;
    (data.events || []).forEach(function (evt) {
      var meta = open.events[evt.rowid];
      if (!meta) return;
      meta.event = evt;
      meta.reactions = Object.assign({}, evt.reactions || meta.reactions);
      var msg = timeline.toWatchMessage(evt, convertContext());
      if (msg && meta.shown) link.send("upd", { k: open.key, m: msg });
    });
  }

  // ---- actions ------------------------------------------------------------

  function reply(kind, ok, message) {
    link.send("res", { w: kind, ok: ok ? 1 : 0, m: message || "" });
  }

  function trackSend(kind, evt, k) {
    if (!evt || !evt.rowid) {
      reply(kind, false, "No response from gomuks");
      return;
    }
    if (Object.prototype.hasOwnProperty.call(finishedSends, evt.rowid)) {
      var err = finishedSends[evt.rowid];
      delete finishedSends[evt.rowid];
      reply(kind, !err, err);
      return;
    }
    var timer = setTimeout_(function () {
      if (!pendingSends[evt.rowid]) return;
      delete pendingSends[evt.rowid];
      reply(kind, false, "Timed out");
    }, SEND_TIMEOUT);
    pendingSends[evt.rowid] = { kind: kind, timer: timer, key: k };
  }

  // gomuks sends `send_complete` when the homeserver answered. `error` is
  // null on success; `event.send_error` still reads "not sent" at that point
  // (it is cleared when the event comes back through sync), so the event ID
  // is what shows success: "$..." from the server instead of the local "~...".
  function onSendComplete(data) {
    var evt = data && data.event;
    if (!evt) return;
    var realId = typeof evt.event_id === "string" && evt.event_id.charAt(0) === "$";
    var failed = !!data.error || !realId;
    var message = failed ? (evt.send_error && evt.send_error !== "not sent" ? evt.send_error : "Send failed") : "";
    if (!failed && open && open.events[evt.rowid]) {
      open.events[evt.rowid].eventId = evt.event_id;
      open.rowByEventId[evt.event_id] = evt.rowid;
      trackNewest(evt);
    }
    var pending = pendingSends[evt.rowid];
    if (!pending) {
      finishedSends[evt.rowid] = message;
      setTimeout_(function () {
        delete finishedSends[evt.rowid];
      }, SEND_TIMEOUT);
      return;
    }
    delete pendingSends[evt.rowid];
    clearTimeout_(pending.timer);
    reply(pending.kind, !failed, timeline.clip(message, 60));
  }

  function requireOnline(kind) {
    if (client && client.isOpen()) return true;
    reply(kind, false, "Offline");
    return false;
  }

  // Rich reply fields for a reply to event `rowid`, built like gomuks web's
  // composer: m.in_reply_to, the replied-to sender in m.mentions, and the
  // thread relation when the target is in a thread. Returns null when the
  // target can't be replied to (not loaded, or not sent yet).
  function replyFields(rowid) {
    var meta = open && open.events[rowid];
    var target = meta && meta.event;
    if (!target || !meta.eventId || meta.eventId.charAt(0) !== "$") return null;
    var relatesTo = { "m.in_reply_to": { event_id: meta.eventId } };
    var root = timeline.threadRoot(target);
    if (root) {
      relatesTo.rel_type = "m.thread";
      relatesTo.event_id = root;
      relatesTo.is_falling_back = true;
    }
    var mentions = { user_ids: [] };
    if (target.sender && target.sender !== store.ownUserId && !root) mentions.user_ids.push(target.sender);
    return { relates_to: relatesTo, mentions: mentions };
  }

  // Sends `text`; with `replyTo` (an event rowid) as a reply to that message.
  function sendText(k, text, replyTo) {
    var roomId = roomFor(k);
    text = String(text || "").trim();
    if (!roomId || !text) {
      reply("send", false, roomId ? "Empty message" : "Room not found");
      return;
    }
    if (!requireOnline("send")) return;
    var params = { room_id: roomId, text: text };
    if (replyTo !== undefined && replyTo !== null) {
      var fields = open && open.roomId === roomId ? replyFields(replyTo) : null;
      if (!fields) {
        reply("send", false, "Can't reply to that message");
        return;
      }
      params.relates_to = fields.relates_to;
      params.mentions = fields.mentions;
    }
    client.request("send_message", params).then(function (evt) {
      if (open && open.roomId === roomId && evt && evt.rowid) {
        rememberEvent(evt);
        open.events[evt.rowid].shown = true;
        var msg = timeline.toWatchMessage(evt, convertContext());
        if (msg) link.sendBatch("tl", { k: k, o: "n", more: open.hasMore ? 1 : 0 }, [msg]);
      }
      trackSend("send", evt, k);
    }, function (err) {
      reply("send", false, timeline.clip(err.message, 60));
    });
  }

  function react(k, rowid, key) {
    var roomId = roomFor(k);
    var meta = open && open.roomId === roomId ? open.events[rowid] : null;
    if (!meta || !meta.eventId || meta.eventId.charAt(0) !== "$" || !key) {
      reply("react", false, "Can't react to that message");
      return;
    }
    if (!requireOnline("react")) return;
    client.request("send_event", {
      room_id: roomId,
      type: "m.reaction",
      content: { "m.relates_to": { rel_type: "m.annotation", event_id: meta.eventId, key: key } },
    }).then(function (evt) {
      if (open && open.roomId === roomId) {
        if (evt && evt.rowid) open.ownRows[evt.rowid] = true;
        if (evt && evt.transaction_id) open.ownRows[evt.transaction_id] = true;
        meta.reactions[key] = (meta.reactions[key] || 0) + 1;
        updateShown(rowid);
      }
      trackSend("react", evt, k);
    }, function (err) {
      reply("react", false, timeline.clip(err.message, 60));
    });
  }

  function newestEventId(roomId) {
    if (open && open.roomId === roomId && open.newestEventId) return Promise.resolve(open.newestEventId);
    return client.request("paginate", { room_id: roomId, limit: 5 }).then(function (resp) {
      var events = (resp && resp.events) || [];
      for (var i = 0; i < events.length; i++) {
        if (events[i].event_id && events[i].event_id.charAt(0) === "$") return events[i].event_id;
      }
      throw new Error("no events");
    });
  }

  function markRead(k, force) {
    var roomId = roomFor(k);
    var room = roomId && store.get(roomId);
    if (!room) {
      if (force) reply("read", false, "Room not found");
      return;
    }
    var unread = room.hl || room.nt || room.msg || room.mu;
    if (!unread && !force) return;
    if (!client || !client.isOpen()) {
      if (force) reply("read", false, "Offline");
      return;
    }
    newestEventId(roomId).then(function (eventId) {
      return client.request("mark_read", { room_id: roomId, event_id: eventId, receipt_type: "m.read" });
    }).then(function () {
      store.markReadLocally(roomId);
      lastHighlights[roomId] = 0;
      scheduleRooms();
      scheduleCache();
      if (force) reply("read", true);
    }, function (err) {
      log("mark read failed: " + err.message);
      if (force) reply("read", false, "Couldn't mark as read");
    });
  }

  // ---- gomuks events ------------------------------------------------------

  function onEvent(command, data) {
    switch (command) {
      case "client_state":
        if (data && data.user_id) {
          if (store.ownUserId && store.ownUserId !== data.user_id) {
            log("account changed, dropping cache");
            dropCache();
          }
          store.ownUserId = data.user_id;
        }
        break;
      case "sync_status":
        syncStatus = (data && data.type) || "ok";
        sendStatus();
        break;
      case "sync_complete": {
        if (!data) break;
        if (data.clear_state) {
          consistent = false;
          live = false;
        }
        var changed = store.applySync(data);
        if (open && data.rooms && data.rooms[open.roomId]) applyLiveTimeline(data.rooms[open.roomId]);
        if (live && !data.catchup && !data.clear_state) detectMentions(changed);
        if (consistent) {
          scheduleRooms();
          scheduleCache();
          scheduleNameLookup();
        }
        break;
      }
      case "init_complete":
        consistent = true;
        live = true;
        client.setResumable(true);
        snapshotHighlights();
        saveCache();
        pushRooms(false);
        break;
      case "send_complete":
        onSendComplete(data);
        break;
      case "events_decrypted":
        if (store.applyEventsDecrypted(data)) scheduleRooms();
        applyDecrypted(data);
        break;
      default:
        break;
    }
  }

  function onStatus(status) {
    clientStatus = status;
    if (status !== "live") live = false;
    sendStatus();
  }

  function startClient() {
    if (client) client.stop();
    client = null;
    clientStatus = "";
    syncStatus = "ok";
    if (!Settings.isConfigured(settings)) {
      sendStatus();
      return;
    }
    client = new GomuksClient({
      baseUrl: settings.server,
      username: settings.username,
      password: settings.password,
      WebSocket: env.WebSocket,
      XMLHttpRequest: env.XMLHttpRequest,
      timers: timers,
      log: log,
      onEvent: onEvent,
      onStatus: onStatus,
      resumeParams: function () {
        return { last_server_ts: consistent ? store.lastServerTs : 0 };
      },
    });
    client.start();
  }

  // ---- watch messages -----------------------------------------------------

  function parseData(payload) {
    var raw = payload.DATA;
    if (typeof raw !== "string" || !raw) return {};
    try {
      return JSON.parse(raw) || {};
    } catch (e) {
      return {};
    }
  }

  function onWatchMessage(payload) {
    if (!payload) return;
    if (payload[READY_KEY] !== undefined) {
      link.sendRaw({ "15025": 0 });
      return;
    }
    var type = payload.TYPE;
    if (type === "k") {
      link.onAck(payload.SEQ);
      return;
    }
    var data = parseData(payload);
    switch (type) {
      case "hi":
        watchReady = true;
        open = null;
        link.reset();
        link.setInboxSize(data.in);
        setView(data);
        lastRoomsJson = "";
        sendConfig();
        sendStatus();
        pushRooms(true);
        break;
      case "open":
        openRoom(data.k);
        break;
      case "close":
        open = null;
        pushRooms(false);
        break;
      case "older":
        loadOlder(data.k);
        break;
      case "read":
        markRead(data.k, !!data.force);
        break;
      case "send":
        sendText(data.k, data.text, data.re);
        break;
      case "react":
        react(data.k, data.i, data.key);
        break;
      case "rooms":
        setView(data);
        pushRooms(true);
        break;
      default:
        log("unknown watch message " + type);
    }
  }

  // ---- configuration ------------------------------------------------------

  function onShowConfiguration() {
    Pebble.openURL(ConfigPage.buildConfigUrl(settings, configErrors));
  }

  function onConfigClosed(response) {
    var parsed = ConfigPage.parseConfigResponse(response);
    if (!parsed) return; // cancelled
    var result = Settings.applyConfigResponse(settings, parsed);
    settings = result.settings;
    configErrors = result.errors;
    Settings.save(storage, settings);
    sendConfig();
    if (result.accountChanged) {
      dropCache();
      startClient();
    } else if (result.filterChanged) {
      pushRooms(true);
    }
    if (typeof Pebble.showToast === "function") {
      Pebble.showToast(result.errors.length ? "pebblemuks: " + result.errors[0] : "pebblemuks settings saved");
    }
  }

  function onReady() {
    log("PebbleKit JS ready");
    link.sendRaw({ "15025": 0 });
    if (restoreCache()) {
      consistent = true;
      snapshotHighlights();
      log("restored " + Object.keys(store.rooms).length + " cached rooms");
    }
    startClient();
  }

  return {
    onReady: onReady,
    onAppMessage: function (e) {
      onWatchMessage(e && e.payload);
    },
    onShowConfiguration: onShowConfiguration,
    onWebviewClosed: function (e) {
      onConfigClosed(e && e.response);
    },
  };
}

module.exports = { createApp: createApp, CACHE_KEY: CACHE_KEY };
