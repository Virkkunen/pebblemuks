#!/usr/bin/env node
// Lets the Pebble emulator reach a password-protected gomuks.
//
// On a real phone, pebblemuks sends the gomuks Basic Auth header on its
// WebSocket. The emulator's PebbleKit JS runtime (pypkjs) drops WebSocket
// headers, so gomuks rejects the connection. This relay sits between the
// emulator and gomuks on 127.0.0.1:
//
//  - HTTP requests are passed through unchanged (they already carry the
//    Authorization header).
//  - A WebSocket upgrade without an Authorization header gets the one from
//    the most recent HTTP request. pebblemuks always checks the password over
//    HTTP right before it opens the WebSocket, so that is the same login.
//  - The Origin header is removed from upgrades; gomuks would reject the
//    emulator's "http://localhost:<port>" origin.
//
// The relay stores nothing on disk and never prints credentials.
//
// Usage:
//   node tools/emulator-relay.mjs https://gomuks.example.com [--port 29330]
// then enter http://localhost:29330 as the server in the pebblemuks settings
// (`pebble emu-app-config`). Not needed on a real watch and phone.

import http from "node:http";
import https from "node:https";

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith("--"));
const portArg = args.indexOf("--port");
const port = portArg >= 0 ? Number(args[portArg + 1]) : 29330;

if (!target || !/^https?:\/\//.test(target) || !(port > 0)) {
  console.error("usage: node tools/emulator-relay.mjs https://your-gomuks-server [--port 29330]");
  process.exit(2);
}

const upstream = new URL(target);
const basePath = upstream.pathname.replace(/\/+$/, "");
const client = upstream.protocol === "https:" ? https : http;
let lastAuth = null;

function upstreamOptions(req, extraHeaders) {
  const headers = { ...req.headers, ...extraHeaders, host: upstream.host };
  delete headers.origin;
  return {
    protocol: upstream.protocol,
    hostname: upstream.hostname,
    port: upstream.port || undefined,
    method: req.method,
    path: basePath + req.url,
    headers,
  };
}

const server = http.createServer((req, res) => {
  if (req.headers.authorization) lastAuth = req.headers.authorization;
  const forward = client.request(upstreamOptions(req, {}), (up) => {
    res.writeHead(up.statusCode, up.statusMessage, up.headers);
    up.pipe(res);
  });
  forward.on("error", (err) => {
    console.log(`${req.method} ${req.url} -> ${err.code || err.message}`);
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
    res.end("relay: can't reach gomuks");
  });
  req.pipe(forward);
  forward.on("response", (up) => console.log(`${req.method} ${req.url.replace(/\?.*/, "")} -> ${up.statusCode}`));
});

server.on("upgrade", (req, socket, head) => {
  const extra = {};
  if (!req.headers.authorization && lastAuth) extra.authorization = lastAuth;
  const forward = client.request(upstreamOptions(req, extra));
  forward.on("upgrade", (up, upSocket, upHead) => {
    console.log(`websocket ${req.url.replace(/\?.*/, "")} -> ${up.statusCode}`);
    let head = `HTTP/1.1 ${up.statusCode} ${up.statusMessage}\r\n`;
    for (let i = 0; i < up.rawHeaders.length; i += 2) head += `${up.rawHeaders[i]}: ${up.rawHeaders[i + 1]}\r\n`;
    socket.write(head + "\r\n");
    if (upHead.length) socket.write(upHead);
    if (headBuf.length) upSocket.write(headBuf);
    upSocket.pipe(socket);
    socket.pipe(upSocket);
    const close = () => {
      socket.destroy();
      upSocket.destroy();
    };
    upSocket.on("error", close);
    socket.on("error", close);
    upSocket.on("close", close);
    socket.on("close", close);
  });
  forward.on("response", (up) => {
    // gomuks refused the upgrade (wrong password, bad origin, ...).
    console.log(`websocket ${req.url.replace(/\?.*/, "")} -> ${up.statusCode} (refused)`);
    let head = `HTTP/1.1 ${up.statusCode} ${up.statusMessage}\r\n`;
    for (let i = 0; i < up.rawHeaders.length; i += 2) head += `${up.rawHeaders[i]}: ${up.rawHeaders[i + 1]}\r\n`;
    socket.write(head + "\r\n");
    up.pipe(socket);
  });
  forward.on("error", (err) => {
    console.log(`websocket -> ${err.code || err.message}`);
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  const headBuf = head;
  forward.end();
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Relaying http://localhost:${port} -> ${upstream.origin}${basePath}`);
  console.log(`In the pebblemuks settings (pebble emu-app-config), use http://localhost:${port} as the server.`);
});
