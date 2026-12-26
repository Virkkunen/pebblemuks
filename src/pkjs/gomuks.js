// Client for the gomuks backend RPC API (pkg/gomuks in the gomuks repo).
//
//  - Preflight: POST /_gomuks/exec/get_state with HTTP Basic Auth. This tells
//    a wrong password apart from an unreachable server before connecting.
//  - Events and RPC: GET /_gomuks/websocket. Requests carry a positive
//    request_id and get exactly one "response" or "error" back; backend
//    events have negative ids.
//  - Keepalive: a ping every 15 s that also acknowledges the last event; the
//    backend drops connections that are silent for 60 s.
//  - Resume: on reconnect within a session, run_id + last_received_event let
//    gomuks replay only missed events. Otherwise last_server_ts asks for a
//    catch-up sync (room list changes only) instead of a full initial sync.
//
// The WebSocket carries the Authorization header through the non-standard
// third constructor argument of the Pebble Android app's PKJS WebSocket
// (`new WebSocket(url, protocols, {headers})`). Browsers and the SDK
// emulator ignore that argument.

var PING_INTERVAL = 15000;
var SILENCE_TIMEOUT = 45000;
var REQUEST_TIMEOUT = 20000;
var HTTP_TIMEOUT = 15000;
var BACKOFF = [1000, 2000, 5000, 10000, 20000, 30000];

var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function utf8Bytes(str) {
  var out = [];
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      var low = str.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (low - 0xdc00);
        i++;
      }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

// btoa() only takes Latin-1, so encode UTF-8 by hand (passwords may contain
// any character).
function base64(str) {
  var bytes = utf8Bytes(str);
  var out = "";
  for (var i = 0; i < bytes.length; i += 3) {
    var a = bytes[i];
    var b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    var c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64.charAt(a >> 2) + B64.charAt(((a & 3) << 4) | (b >> 4)) +
      (i + 1 < bytes.length ? B64.charAt(((b & 15) << 2) | (c >> 6)) : "=") +
      (i + 2 < bytes.length ? B64.charAt(c & 63) : "=");
  }
  return out;
}

function basicAuth(username, password) {
  return "Basic " + base64(username + ":" + password);
}

function websocketUrl(baseUrl, params) {
  var url = baseUrl.replace(/^http/i, "ws") + "/_gomuks/websocket";
  var query = [];
  Object.keys(params).forEach(function (k) {
    if (params[k]) query.push(encodeURIComponent(k) + "=" + encodeURIComponent(params[k]));
  });
  return query.length ? url + "?" + query.join("&") : url;
}

// opts: {
//   baseUrl, username, password,
//   WebSocket, XMLHttpRequest, timers: {setTimeout, clearTimeout, setInterval, clearInterval},
//   log(msg), onEvent(command, data), onStatus(status, detail),
//   resumeParams() -> {last_server_ts} for the next connection
// }
// Status values: "connecting", "syncing", "live", "reconnecting",
// "auth_error", "network_error", "server_error", "not_logged_in", "not_verified".
function GomuksClient(opts) {
  this.baseUrl = opts.baseUrl;
  this.auth = basicAuth(opts.username, opts.password);
  this.WebSocket = opts.WebSocket;
  this.XMLHttpRequest = opts.XMLHttpRequest;
  var t = opts.timers || {};
  this.setTimeout = t.setTimeout || setTimeout;
  this.clearTimeout = t.clearTimeout || clearTimeout;
  this.setInterval = t.setInterval || setInterval;
  this.clearInterval = t.clearInterval || clearInterval;
  this.log = opts.log || function () {};
  this.onEvent = opts.onEvent || function () {};
  this.onStatus = opts.onStatus || function () {};
  this.resumeParams = opts.resumeParams || function () {
    return {};
  };
  this.ws = null;
  this.stopped = true;
  this.attempt = 0;
  this.nextId = 1;
  this.pending = {};
  this.runId = "";
  this.listenerId = 0;
  this.lastEventId = 0;
  this.canResume = false;
  this.lastData = 0;
  this.pingTimer = null;
  this.retryTimer = null;
  this.status = "";
  this.userId = "";
}

GomuksClient.prototype._setStatus = function (status, detail) {
  this.status = status;
  this.onStatus(status, detail || "");
};

GomuksClient.prototype.start = function () {
  if (!this.stopped) return;
  this.stopped = false;
  this.attempt = 0;
  this._setStatus("connecting");
  this._cycle();
};

GomuksClient.prototype.stop = function () {
  this.stopped = true;
  this._clearTimers();
  if (this.retryTimer) {
    this.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
  this._closeSocket(1000);
  this._failPending("client stopped");
};

// Marks that gomuks has finished the initial sync, so a reconnect may resume
// the event stream instead of starting over.
GomuksClient.prototype.setResumable = function (value) {
  this.canResume = !!value;
};

GomuksClient.prototype._clearTimers = function () {
  if (this.pingTimer) {
    this.clearInterval(this.pingTimer);
    this.pingTimer = null;
  }
};

GomuksClient.prototype._closeSocket = function (code) {
  var ws = this.ws;
  this.ws = null;
  if (!ws) return;
  ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
  try {
    ws.close(code || 1000);
  } catch (e) {
    // already closed
  }
};

GomuksClient.prototype._failPending = function (reason) {
  var self = this;
  Object.keys(this.pending).forEach(function (id) {
    var p = self.pending[id];
    delete self.pending[id];
    self.clearTimeout(p.timer);
    p.reject(new Error(reason));
  });
};

GomuksClient.prototype._scheduleRetry = function (status, detail) {
  if (this.stopped) return;
  var delay = BACKOFF[Math.min(this.attempt, BACKOFF.length - 1)];
  this.attempt++;
  this._setStatus(status, detail);
  var self = this;
  this.retryTimer = this.setTimeout(function () {
    self.retryTimer = null;
    self._cycle();
  }, delay);
};

// HTTP request with Basic Auth. cb(err, status, bodyText)
GomuksClient.prototype.http = function (method, path, body, cb) {
  var self = this;
  var xhr = new this.XMLHttpRequest();
  var finished = false;
  var timer = this.setTimeout(function () {
    if (finished) return;
    finished = true;
    try {
      xhr.abort();
    } catch (e) {
      // ignore
    }
    cb(new Error("timeout"), 0, "");
  }, HTTP_TIMEOUT);
  function finish(err) {
    if (finished) return;
    finished = true;
    self.clearTimeout(timer);
    cb(err, xhr.status, err ? "" : xhr.responseText);
  }
  xhr.onload = function () {
    finish(null);
  };
  xhr.onerror = function () {
    finish(new Error("network error"));
  };
  xhr.open(method, this.baseUrl + path, true);
  xhr.setRequestHeader("Authorization", this.auth);
  if (body != null) xhr.setRequestHeader("Content-Type", "application/json");
  xhr.send(body == null ? null : body);
};

// Checks credentials and the gomuks client state.
// cb(errorStatus | null, detail, clientState)
GomuksClient.prototype.preflight = function (cb) {
  this.http("POST", "/_gomuks/exec/get_state", "{}", function (err, status, text) {
    if (err || !status) return cb("network_error", err ? err.message : "no response");
    if (status === 401 || status === 403) return cb("auth_error", "HTTP " + status);
    if (status !== 200) return cb("server_error", "HTTP " + status);
    var state;
    try {
      state = JSON.parse(text);
    } catch (e) {
      return cb("server_error", "not a gomuks server");
    }
    if (!state || typeof state !== "object" || state.is_logged_in === undefined) {
      return cb("server_error", "not a gomuks server");
    }
    if (!state.is_logged_in) return cb("not_logged_in", "", state);
    if (!state.is_verified) return cb("not_verified", "", state);
    cb(null, "", state);
  });
};

GomuksClient.prototype._cycle = function () {
  var self = this;
  if (this.stopped) return;
  this.preflight(function (err, detail, state) {
    if (self.stopped) return;
    if (err === "auth_error") {
      // Retrying a wrong password only risks a lockout; wait for new settings.
      self._setStatus("auth_error", detail);
      return;
    }
    if (err) {
      self._scheduleRetry(err, detail);
      return;
    }
    self.userId = state.user_id || "";
    self._connect();
  });
};

GomuksClient.prototype._connect = function () {
  var self = this;
  var params = {};
  if (this.canResume && this.runId) {
    params.run_id = this.runId;
    params.last_received_event = this.lastEventId ? String(this.lastEventId) : "";
    params.prev_listener_id = this.listenerId ? String(this.listenerId) : "";
  }
  var extra = this.resumeParams() || {};
  if (extra.last_server_ts) params.last_server_ts = String(extra.last_server_ts);
  var url = websocketUrl(this.baseUrl, params);
  this.log("connecting to " + url.replace(/\?.*$/, ""));
  var ws;
  try {
    ws = new this.WebSocket(url, undefined, { headers: { Authorization: this.auth } });
  } catch (e) {
    this._scheduleRetry("network_error", String(e && e.message || e));
    return;
  }
  this.ws = ws;
  var opened = false;
  ws.onopen = function () {
    opened = true;
    self.attempt = 0;
    self.lastData = Date.now();
    self._setStatus("syncing");
    self._startPings();
  };
  ws.onmessage = function (evt) {
    self.lastData = Date.now();
    self._handleFrame(evt.data);
  };
  ws.onerror = function () {
    self.log("websocket error");
  };
  ws.onclose = function (evt) {
    var code = evt && evt.code;
    self.log("websocket closed " + code + (opened ? "" : " before opening"));
    self.ws = null;
    self._clearTimers();
    self._failPending("connection closed");
    self._scheduleRetry(opened ? "reconnecting" : "network_error", "closed " + code);
  };
};

GomuksClient.prototype._startPings = function () {
  var self = this;
  this._clearTimers();
  this.pingTimer = this.setInterval(function () {
    if (!self.ws) return;
    if (Date.now() - self.lastData > SILENCE_TIMEOUT) {
      self.log("no data from gomuks, reconnecting");
      self._closeSocket(4002);
      self._clearTimers();
      self._failPending("ping timeout");
      self._scheduleRetry("reconnecting", "ping timeout");
      return;
    }
    self._write({ command: "ping", request_id: self.nextId++, data: { last_received_id: self.lastEventId } });
  }, PING_INTERVAL);
};

GomuksClient.prototype._write = function (msg) {
  if (!this.ws) return false;
  try {
    this.ws.send(JSON.stringify(msg));
    return true;
  } catch (e) {
    this.log("websocket send failed: " + e);
    return false;
  }
};

GomuksClient.prototype._handleFrame = function (data) {
  if (typeof data !== "string") {
    this.log("ignoring binary websocket frame");
    return;
  }
  var parts = data.indexOf("\n") !== -1 ? data.split("\n") : [data];
  for (var i = 0; i < parts.length; i++) {
    if (!parts[i].trim()) continue;
    var msg;
    try {
      msg = JSON.parse(parts[i]);
    } catch (e) {
      this.log("bad JSON from gomuks");
      continue;
    }
    this._handleMessage(msg);
  }
};

GomuksClient.prototype._handleMessage = function (msg) {
  if (!msg || typeof msg !== "object") return;
  var id = msg.request_id || 0;
  if (id > 0) {
    var p = this.pending[id];
    if (!p) return;
    delete this.pending[id];
    this.clearTimeout(p.timer);
    if (msg.command === "error") p.reject(new Error(typeof msg.data === "string" ? msg.data : "request failed"));
    else p.resolve(msg.data);
    return;
  }
  if (id < 0) this.lastEventId = id;
  if (msg.command === "run_id" && msg.data) {
    this.runId = msg.data.run_id || "";
    this.listenerId = msg.data.listener_id || 0;
  } else if (msg.command === "init_complete") {
    this._setStatus("live");
  } else if (msg.command === "client_state" && msg.data && msg.data.user_id) {
    this.userId = msg.data.user_id;
  }
  this.onEvent(msg.command, msg.data);
};

// Sends an RPC command over the websocket. Returns a Promise.
GomuksClient.prototype.request = function (command, data, timeoutMs) {
  var self = this;
  return new Promise(function (resolve, reject) {
    if (!self.ws || self.status === "connecting") {
      reject(new Error("not connected"));
      return;
    }
    var id = self.nextId++;
    var timer = self.setTimeout(function () {
      if (!self.pending[id]) return;
      delete self.pending[id];
      self._write({ command: "cancel", request_id: self.nextId++, data: { request_id: id, reason: "timeout" } });
      reject(new Error("timeout"));
    }, timeoutMs || REQUEST_TIMEOUT);
    self.pending[id] = { resolve: resolve, reject: reject, timer: timer };
    if (!self._write({ command: command, request_id: id, data: data || {} })) {
      delete self.pending[id];
      self.clearTimeout(timer);
      reject(new Error("not connected"));
    }
  });
};

GomuksClient.prototype.isOpen = function () {
  return !!this.ws && (this.status === "syncing" || this.status === "live");
};

module.exports = {
  GomuksClient: GomuksClient,
  base64: base64,
  basicAuth: basicAuth,
  websocketUrl: websocketUrl,
  PING_INTERVAL: PING_INTERVAL,
};
