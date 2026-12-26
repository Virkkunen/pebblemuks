// Room list state built from gomuks `sync_complete` payloads.
//
// gomuks has no "list rooms" RPC: the room list only arrives through the
// event stream (a full initial sync, a catch-up sync, or live syncs). The
// store keeps one small record per joined room and can be saved to
// localStorage, so the next launch can ask gomuks for a catch-up sync
// (`last_server_ts`) that only contains rooms changed since then.

var timeline = require("./timeline");

var CACHE_VERSION = 1;
var MAX_CACHED_ROOMS = 3000;

// Room types gomuks web shows in its room list (see showTypeInRoomList in
// web/src/api/statestore/main.ts). Spaces and other special rooms are skipped.
var LISTED_TYPES = {
  "": true,
  "m.policy": true,
  "support.feline.policy.lists.msc.v1": true,
  "org.matrix.msc3417.call": true,
  "fi.mau.msc2545.image_pack": true,
};

var FLAG_FAVOURITE = 1;
var FLAG_DM = 2;
var FLAG_SILENT = 4;
var FLAG_LOW = 8;

function RoomStore() {
  this.rooms = {};
  this.names = {};
  this.ownUserId = "";
  this.lastServerTs = 0;
  this.version = 0; // bumps on every change, for change detection
}

RoomStore.prototype.clear = function () {
  this.rooms = {};
  this.names = {};
  this.lastServerTs = 0;
  this.version++;
};

RoomStore.prototype.get = function (roomId) {
  return this.rooms[roomId] || null;
};

function newRoom(roomId) {
  return {
    id: roomId,
    name: "",
    listed: true,
    dm: false,
    ts: 0,
    hl: 0, // unread highlights (mentions)
    nt: 0, // unread notifications
    msg: 0, // unread messages
    mu: false, // marked unread
    fav: false,
    favOrder: 0,
    low: false,
    tombstone: "",
    previewRowId: 0,
    preview: "",
  };
}

function applyMeta(room, meta) {
  var type = (meta.creation_content && meta.creation_content.type) || "";
  room.listed = LISTED_TYPES[type] === true;
  room.name = meta.name || room.name || meta.canonical_alias || "Unnamed room";
  room.dm = !!meta.dm_user_id;
  room.ts = meta.sorting_timestamp || 0;
  room.hl = meta.unread_highlights || 0;
  room.nt = meta.unread_notifications || 0;
  room.msg = meta.unread_messages || 0;
  room.mu = !!meta.marked_unread;
  room.tombstone = (meta.tombstone && meta.tombstone.replacement_room) || "";
  room.previewRowId = meta.preview_event_rowid || 0;
}

function applyTags(room, accountData) {
  var tagEvent = accountData && accountData["m.tag"];
  if (!tagEvent) return;
  var tags = (tagEvent.content && tagEvent.content.tags) || {};
  var fav = tags["m.favourite"];
  room.fav = !!fav;
  room.favOrder = fav && typeof fav.order === "number" ? fav.order : 0;
  room.low = !!tags["m.lowpriority"];
}

// Applies one `sync_complete` payload. Returns the ids of rooms that changed.
RoomStore.prototype.applySync = function (sync) {
  var changed = [];
  if (!sync) return changed;
  if (sync.clear_state) {
    this.rooms = {};
    this.names = {};
  }
  if (sync.server_timestamp) {
    this.lastServerTs = Math.max(this.lastServerTs, sync.server_timestamp);
  }
  var left = sync.left_rooms || [];
  for (var l = 0; l < left.length; l++) {
    if (this.rooms[left[l]]) {
      delete this.rooms[left[l]];
      changed.push(left[l]);
    }
  }
  var rooms = sync.rooms || {};
  var ids = Object.keys(rooms);
  for (var i = 0; i < ids.length; i++) {
    var id = ids[i];
    var data = rooms[id] || {};
    var room = this.rooms[id];
    if (!room) {
      // Account data alone (from a catch-up sync) for a room we have never
      // seen gives us no name or unread counts, so wait for its meta.
      if (!data.meta) continue;
      room = newRoom(id);
      this.rooms[id] = room;
    }
    if (data.meta) applyMeta(room, data.meta);
    applyTags(room, data.account_data);
    this._applyPreview(room, data.events || []);
    changed.push(id);
  }
  if (changed.length || sync.clear_state) this.version++;
  return changed;
};

// Display names seen in syncs, per room (not persisted). Live syncs only
// carry a member event when it changes, so later previews look names up here.
RoomStore.prototype.namesFor = function (roomId) {
  if (!this.names[roomId]) this.names[roomId] = {};
  return this.names[roomId];
};

RoomStore.prototype._applyPreview = function (room, events) {
  if (!events.length) return;
  var byRowId = {};
  var names = this.namesFor(room.id);
  for (var i = 0; i < events.length; i++) {
    var evt = events[i];
    byRowId[evt.rowid] = evt;
    if (evt.type === "m.room.member" && evt.state_key) {
      var name = timeline.memberName(evt);
      if (name) names[evt.state_key] = name;
    }
  }
  var preview = room.previewRowId ? byRowId[room.previewRowId] : null;
  if (!preview) return;
  this._renderPreview(room, preview, byRowId);
};

RoomStore.prototype._renderPreview = function (room, preview, related) {
  var names = this.namesFor(room.id);
  var known = names[preview.sender];
  var sender = known || timeline.localpart(preview.sender);
  room.preview = timeline.previewText(preview, sender, related, this.ownUserId);
  // Live syncs carry no member event, so the display name may be unknown.
  if (!known && preview.sender !== this.ownUserId) {
    room.pendingPreview = { evt: preview, related: related };
  } else {
    delete room.pendingPreview;
  }
};

// Member state keys needed to name the senders of current previews.
RoomStore.prototype.missingPreviewNames = function () {
  var self = this;
  var out = [];
  Object.keys(this.rooms).forEach(function (id) {
    var p = self.rooms[id].pendingPreview;
    if (p && !p.asked) {
      p.asked = true;
      out.push({ room_id: id, type: "m.room.member", state_key: p.evt.sender });
    }
  });
  return out;
};

// Re-renders previews whose sender names are now known.
RoomStore.prototype.refreshPreviews = function () {
  var self = this;
  var changed = false;
  Object.keys(this.rooms).forEach(function (id) {
    var room = self.rooms[id];
    var p = room.pendingPreview;
    if (!p || !self.namesFor(id)[p.evt.sender]) return;
    var before = room.preview;
    self._renderPreview(room, p.evt, p.related);
    if (room.preview !== before) changed = true;
  });
  if (changed) this.version++;
  return changed;
};

// After the user reads a room on the watch, before gomuks confirms it.
RoomStore.prototype.markReadLocally = function (roomId) {
  var room = this.rooms[roomId];
  if (!room) return;
  room.hl = 0;
  room.nt = 0;
  room.msg = 0;
  room.mu = false;
  this.version++;
};

// gomuks sends `events_decrypted` when keys for encrypted events arrive
// late. Returns true if the room's preview changed.
RoomStore.prototype.applyEventsDecrypted = function (data) {
  var room = data && this.rooms[data.room_id];
  if (!room) return false;
  if (data.preview_event_rowid) room.previewRowId = data.preview_event_rowid;
  if (data.sorting_timestamp) room.ts = data.sorting_timestamp;
  var before = room.preview;
  this._applyPreview(room, data.events || []);
  if (room.preview !== before) {
    this.version++;
    return true;
  }
  return false;
};

function isSilent(room) {
  return room.hl === 0 && room.nt === 0 && room.msg > 0 && !room.mu;
}

function hasUnread(room, settings) {
  if (room.hl > 0 || room.nt > 0 || room.mu) return true;
  return settings.showSilent && room.msg > 0;
}

// The rooms shown on the watch: unread first (mentions on top), then
// favourites, newest activity first within each group.
RoomStore.prototype.visibleRooms = function (settings) {
  var self = this;
  var out = [];
  Object.keys(this.rooms).forEach(function (id) {
    var room = self.rooms[id];
    if (!room.listed) return;
    if (room.tombstone && self.rooms[room.tombstone]) return;
    var unread = hasUnread(room, settings);
    if (room.low && !settings.showLowPriority && room.hl === 0) return;
    if (!unread && !(settings.showFavourites && room.fav)) return;
    out.push(room);
  });
  function group(room) {
    if (room.hl > 0) return 0;
    if (hasUnread(room, settings)) return 1;
    return 2;
  }
  out.sort(function (a, b) {
    var ga = group(a);
    var gb = group(b);
    if (ga !== gb) return ga - gb;
    if (ga === 2 && a.favOrder !== b.favOrder) return a.favOrder - b.favOrder;
    if (a.ts !== b.ts) return b.ts - a.ts;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return out.slice(0, settings.maxRooms);
};

// Every joined room, most recent activity first, low priority rooms last.
// Returns one page so the watch never holds more than `count` rooms.
RoomStore.prototype.allRooms = function (offset, count) {
  var self = this;
  var out = [];
  Object.keys(this.rooms).forEach(function (id) {
    var room = self.rooms[id];
    if (!room.listed) return;
    if (room.tombstone && self.rooms[room.tombstone]) return;
    out.push(room);
  });
  out.sort(function (a, b) {
    if (a.low !== b.low) return a.low ? 1 : -1;
    if (a.ts !== b.ts) return b.ts - a.ts;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  // Rooms may have gone away since the watch asked for this page.
  if (offset >= out.length) offset = Math.max(0, out.length - count);
  return { rooms: out.slice(offset, offset + count), offset: offset, more: out.length > offset + count };
};

function flagsOf(room) {
  return (room.fav ? FLAG_FAVOURITE : 0) |
    (room.dm ? FLAG_DM : 0) |
    (isSilent(room) ? FLAG_SILENT : 0) |
    (room.low ? FLAG_LOW : 0);
}

// Compact record for the watch. `key` is the short id the watch refers to
// the room by.
function toWatchRoom(room, key) {
  var count = room.nt > 0 ? room.nt : room.msg;
  var out = {
    k: key,
    n: timeline.clip(room.name, 32),
    u: Math.min(count, 999),
    h: Math.min(room.hl, 999),
    m: Math.min(room.msg, 999),
    f: flagsOf(room),
  };
  if (room.mu) out.x = 1;
  if (room.preview) out.p = timeline.clip(room.preview, 48);
  return out;
}

RoomStore.prototype.serialize = function () {
  var self = this;
  var ids = Object.keys(this.rooms).slice(0, MAX_CACHED_ROOMS);
  return JSON.stringify({
    v: CACHE_VERSION,
    user: this.ownUserId,
    ts: this.lastServerTs,
    rooms: ids.map(function (id) {
      var r = self.rooms[id];
      return [r.id, r.name, r.listed ? 1 : 0, r.dm ? 1 : 0, r.ts, r.hl, r.nt, r.msg, r.mu ? 1 : 0,
        r.fav ? 1 : 0, r.favOrder, r.low ? 1 : 0, r.tombstone, r.previewRowId, r.preview];
    }),
  });
};

// Returns false (and leaves the store empty) if the cache is missing,
// corrupt, or belongs to another account.
RoomStore.prototype.restore = function (raw, expectedUser) {
  if (!raw) return false;
  var data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return false;
  }
  if (!data || data.v !== CACHE_VERSION || !Array.isArray(data.rooms)) return false;
  if (expectedUser && data.user && data.user !== expectedUser) return false;
  var rooms = {};
  for (var i = 0; i < data.rooms.length; i++) {
    var a = data.rooms[i];
    if (!Array.isArray(a) || typeof a[0] !== "string") continue;
    rooms[a[0]] = {
      id: a[0], name: a[1] || "", listed: !!a[2], dm: !!a[3], ts: a[4] || 0, hl: a[5] || 0, nt: a[6] || 0,
      msg: a[7] || 0, mu: !!a[8], fav: !!a[9], favOrder: a[10] || 0, low: !!a[11], tombstone: a[12] || "",
      previewRowId: a[13] || 0, preview: a[14] || "",
    };
  }
  this.rooms = rooms;
  this.ownUserId = data.user || this.ownUserId;
  this.lastServerTs = data.ts || 0;
  this.version++;
  return true;
};

module.exports = {
  RoomStore: RoomStore,
  toWatchRoom: toWatchRoom,
  isSilent: isSilent,
  FLAG_FAVOURITE: FLAG_FAVOURITE,
  FLAG_DM: FLAG_DM,
  FLAG_SILENT: FLAG_SILENT,
  FLAG_LOW: FLAG_LOW,
};
