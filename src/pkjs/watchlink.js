// Phone -> watch messaging over AppMessage.
//
// Every message has a TYPE (short string), DATA (JSON text) and SEQ (number).
// Only one message is outstanding at a time: the next one goes out after the
// watch app has read the previous one and answered {TYPE: "k", SEQ}. Waiting
// for the Bluetooth ACK alone is not enough, because the watch keeps a single
// unread inbox message and the firmware ACKs before the app has read it, so
// a fast sender overwrites messages (seen in the emulator).
//
// Lists that don't fit in one message (rooms, timeline pages) are sent as a
// batch of chunks: {b: batch id, p: part, n: parts, ...header, m: [items]}.

var DEFAULT_MAX_BYTES = 1800;
var MIN_MAX_BYTES = 256;
var RETRY_DELAYS = [250, 750, 2000];
var ACK_TIMEOUT = 3000;
var ACK_TRIES = 3;

function utf8Length(str) {
  var bytes = 0;
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

function copyHead(head) {
  var out = {};
  Object.keys(head || {}).forEach(function (k) {
    out[k] = head[k];
  });
  return out;
}

// Splits `items` into chunks whose JSON stays within maxBytes. An item that
// is too big on its own still goes out alone.
function chunkItems(head, items, maxBytes, batchId) {
  var base = copyHead(head);
  base.b = batchId;
  base.p = 999;
  base.n = 999;
  base.m = [];
  var baseBytes = utf8Length(JSON.stringify(base));
  var chunks = [];
  var current = [];
  var bytes = baseBytes;
  for (var i = 0; i < items.length; i++) {
    var itemBytes = utf8Length(JSON.stringify(items[i])) + 1;
    if (current.length && bytes + itemBytes > maxBytes) {
      chunks.push(current);
      current = [];
      bytes = baseBytes;
    }
    current.push(items[i]);
    bytes += itemBytes;
  }
  if (current.length || !chunks.length) chunks.push(current);
  return chunks.map(function (part, p) {
    var msg = copyHead(head);
    msg.b = batchId;
    msg.p = p;
    msg.n = chunks.length;
    msg.m = part;
    return msg;
  });
}

function WatchLink(opts) {
  this.sendAppMessage = opts.sendAppMessage;
  this.setTimeout = opts.setTimeout || setTimeout;
  this.clearTimeout = opts.clearTimeout || clearTimeout;
  this.log = opts.log || function () {};
  this.maxBytes = opts.maxBytes || DEFAULT_MAX_BYTES;
  this.queue = [];
  this.inFlight = null;
  this.batchId = 0;
  this.seq = 0;
}

// The watch reports its inbox size in its "hi" message.
WatchLink.prototype.setInboxSize = function (bytes) {
  if (!bytes || bytes < MIN_MAX_BYTES) return;
  // Leave room for the dictionary header and the TYPE and SEQ tuples.
  this.maxBytes = Math.max(MIN_MAX_BYTES, Math.min(DEFAULT_MAX_BYTES, bytes - 64));
};

WatchLink.prototype._dropKey = function (key) {
  if (!key) return;
  this.queue = this.queue.filter(function (e) {
    return e.key !== key;
  });
};

// Sends a raw AppMessage dictionary that the watch app never reads (the
// Alloy ready handshake), so no acknowledgement is expected.
WatchLink.prototype.sendRaw = function (dict) {
  this.queue.push({ dict: dict, label: "raw", raw: true, tries: 0, acks: 0 });
  this._pump();
};

// Queues one message. With opts.key, a newer message with the same key
// replaces an older one that hasn't been sent yet.
WatchLink.prototype.send = function (type, data, opts) {
  var key = opts && opts.key;
  this._dropKey(key);
  this.queue.push({ type: type, data: JSON.stringify(data == null ? {} : data), label: type, key: key || null, tries: 0, acks: 0 });
  this._pump();
};

WatchLink.prototype.sendBatch = function (type, head, items, opts) {
  var key = opts && opts.key;
  var self = this;
  this.batchId = (this.batchId + 1) % 10000;
  var chunks = chunkItems(head, items, this.maxBytes, this.batchId);
  this._dropKey(key);
  chunks.forEach(function (chunk) {
    self.queue.push({ type: type, data: JSON.stringify(chunk), label: type, key: key || null, tries: 0, acks: 0 });
  });
  this._pump();
  return chunks.length;
};

// A new watch session: forget everything queued for the old one.
WatchLink.prototype.reset = function () {
  this.queue = [];
  if (this.inFlight && this.inFlight.ackTimer) {
    this.clearTimeout(this.inFlight.ackTimer);
    this.inFlight = null;
  }
};

WatchLink.prototype._finish = function () {
  var entry = this.inFlight;
  if (entry && entry.ackTimer) this.clearTimeout(entry.ackTimer);
  this.inFlight = null;
  this._pump();
};

// The watch read message `seq`.
WatchLink.prototype.onAck = function (seq) {
  var entry = this.inFlight;
  if (!entry || entry.raw || entry.seq !== seq) return;
  entry.done = true;
  this._finish();
};

WatchLink.prototype._pump = function () {
  if (this.inFlight || !this.queue.length) return;
  var self = this;
  var entry = this.queue.shift();
  var dict = entry.dict;
  if (!entry.raw) {
    if (!entry.seq) {
      this.seq = this.seq % 30000 + 1;
      entry.seq = this.seq;
    }
    dict = { TYPE: entry.type, DATA: entry.data, SEQ: entry.seq };
  }
  this.inFlight = entry;
  var settled = false;
  this.sendAppMessage(dict, function () {
    if (settled) return;
    settled = true;
    if (entry.raw || entry.done) {
      if (self.inFlight === entry) self._finish();
      return;
    }
    // Delivered; now wait for the watch app to read it.
    entry.ackTimer = self.setTimeout(function () {
      if (self.inFlight !== entry || entry.done) return;
      entry.ackTimer = null;
      self.inFlight = null;
      entry.acks++;
      if (entry.acks < ACK_TRIES) {
        self.log("no ack for " + entry.label + " #" + entry.seq + ", resending");
        self.queue.unshift(entry);
      } else {
        self.log("watch never read " + entry.label + " #" + entry.seq);
      }
      self._pump();
    }, ACK_TIMEOUT);
  }, function (err) {
    if (settled) return;
    settled = true;
    if (self.inFlight !== entry) return;
    if (entry.done) {
      self._finish();
      return;
    }
    if (entry.tries < RETRY_DELAYS.length) {
      var delay = RETRY_DELAYS[entry.tries];
      entry.tries++;
      self.log("watch send failed (" + entry.label + "), retry in " + delay + "ms: " + JSON.stringify(err));
      // Keep the slot so nothing queued later overtakes the retry.
      self.setTimeout(function () {
        if (self.inFlight !== entry) return;
        self.inFlight = null;
        self.queue.unshift(entry);
        self._pump();
      }, delay);
    } else {
      self.log("watch send dropped (" + entry.label + ")");
      self.inFlight = null;
      self._pump();
    }
  });
};

module.exports = {
  WatchLink: WatchLink,
  chunkItems: chunkItems,
  utf8Length: utf8Length,
  DEFAULT_MAX_BYTES: DEFAULT_MAX_BYTES,
};
