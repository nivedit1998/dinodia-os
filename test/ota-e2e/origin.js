"use strict";
// Real HTTPS artifact origin (range requests, one-shot cut-off, redirect mode) with a disposable CA.
const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");

function startOrigin({ root, key, cert, port = 443 }) {
  const state = { cutAfter: null, redirect: false, requests: [] };
  const server = https.createServer({ key, cert }, (req, res) => {
    const record = { url: req.url, range: req.headers.range || null, at: Date.now() };
    state.requests.push(record);
    if (state.redirect) { res.writeHead(302, { Location: "https://evil.example.invalid/x" }); return res.end(); }
    const match = /^\/blobs\/([a-f0-9]{64})\.tar\.gz$/.exec(req.url);
    if (!match) { res.writeHead(404); return res.end(); }
    const file = path.join(root, "blobs", `${match[1]}.tar.gz`);
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    const total = fs.statSync(file).size;
    let start = 0;
    const range = /^bytes=(\d+)-$/.exec(req.headers.range || "");
    if (range) start = Number(range[1]);
    const headers = { "Content-Type": "application/gzip", "Content-Length": String(total - start), "Accept-Ranges": "bytes" };
    if (range) { headers["Content-Range"] = `bytes ${start}-${total - 1}/${total}`; res.writeHead(206, headers); } else res.writeHead(200, headers);
    const stream = fs.createReadStream(file, { start });
    let sent = 0;
    const cut = state.cutAfter;
    stream.on("data", (chunk) => {
      sent += chunk.length;
      if (cut !== null && sent >= cut) { state.cutAfter = null; stream.destroy(); res.destroy(); return; }
      res.write(chunk);
    });
    stream.on("end", () => res.end());
  });
  return new Promise((resolve) => server.listen(port, "0.0.0.0", () => resolve({ server, state })));
}
module.exports = { startOrigin };
