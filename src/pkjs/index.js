// PebbleKit JS entry point. Runs on the phone while pebblemuks is open on the
// watch; see app.js for what it does.

var createApp = require("./app").createApp;

var app = createApp({
  Pebble: Pebble,
  localStorage: localStorage,
  WebSocket: WebSocket,
  XMLHttpRequest: XMLHttpRequest,
  timers: {
    setTimeout: function (fn, ms) {
      return setTimeout(fn, ms);
    },
    clearTimeout: function (id) {
      clearTimeout(id);
    },
    setInterval: function (fn, ms) {
      return setInterval(fn, ms);
    },
    clearInterval: function (id) {
      clearInterval(id);
    },
  },
});

Pebble.addEventListener("ready", app.onReady);
Pebble.addEventListener("appmessage", app.onAppMessage);
Pebble.addEventListener("showConfiguration", app.onShowConfiguration);
Pebble.addEventListener("webviewclosed", app.onWebviewClosed);
