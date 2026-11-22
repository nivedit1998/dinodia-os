#!/usr/bin/node
"use strict";
// Disposable-container stand-in for systemctl: runs the REAL Hub server and the REAL updater
// service as separate detached processes, like two systemd units. Only used inside the e2e container.
const fs = require("node:fs");
const { spawn, spawnSync } = require("node:child_process");

const RUN = "/run/e2e";
fs.mkdirSync(RUN, { recursive: true });
const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith("-"));
const [verb, ...rest] = args.filter((a) => !a.startsWith("-") || a === "--now").filter((a) => a !== "--now");
const now = args.includes("--now");
const service = rest.find((a) => a.endsWith(".service")) || null;
const pidFile = (svc) => `${RUN}/${svc}.pid`;
const enabledFile = (svc) => `${RUN}/${svc}.enabled`;
const alive = (pid) => { try { process.kill(pid, 0); return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };
const pidOf = (svc) => { try { const pid = Number(fs.readFileSync(pidFile(svc), "utf8")); return alive(pid) ? pid : null; } catch { return null; } };

function launch(svc) {
  if (pidOf(svc)) return;
  const log = fs.openSync(`${RUN}/${svc}.${Date.now()}.log`, "a");
  let child;
  if (svc === "dinodia-os.service") {
    child = spawn("/usr/sbin/runuser", ["-u", "dinodia", "--", "/usr/bin/env", "-i", "PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/var/lib/dinodia-os", "DINODIA_DATA_DIR=/var/lib/dinodia-os",
      "NODE_ENV=development", "DINODIA_NATIVE_API_PORT=8123", "DINODIA_NATIVE_API_HOST=127.0.0.1", "/usr/bin/node", "/opt/dinodia-os/src/server.js"],
    { cwd: "/opt/dinodia-os", detached: true, stdio: ["ignore", log, log] });
  } else if (svc === "dinodia-os-updater.service") {
    fs.mkdirSync("/run/dinodia-os-updater", { recursive: true, mode: 0o750 });
    spawnSync("chown", ["root:dinodia", "/run/dinodia-os-updater"]);
    fs.chmodSync("/run/dinodia-os-updater", 0o750);
    const unit = fs.readFileSync("/etc/systemd/system/dinodia-os-updater.service", "utf8");
    const exec = /^ExecStart=(.*)$/m.exec(unit)[1].split(" ");
    child = spawn(exec[0], exec.slice(1), { detached: true, stdio: ["ignore", log, log], env: { ...process.env, PATH: "/usr/local/bin:/usr/bin:/bin", ...(fs.existsSync("/root/origin.pem") ? { NODE_EXTRA_CA_CERTS: "/root/origin.pem" } : {}) } });
  } else process.exit(1);
  child.unref();
  fs.writeFileSync(pidFile(svc), String(child.pid));
}

function halt(svc) {
  const pid = pidOf(svc);
  if (!pid) return;
  try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} }
  const deadline = Date.now() + 10_000;
  while (alive(pid) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  if (alive(pid)) { try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} } }
  try { fs.unlinkSync(pidFile(svc)); } catch {}
}

switch (verb) {
  case "daemon-reload": break;
  case "enable": fs.writeFileSync(enabledFile(service), ""); if (now) launch(service); break;
  case "disable": try { fs.unlinkSync(enabledFile(service)); } catch {} break;
  case "is-enabled": process.exit(fs.existsSync(enabledFile(service)) ? 0 : 1);
  case "is-active": process.exit(pidOf(service) ? 0 : 3);
  case "start": launch(service); break;
  case "stop": halt(service); break;
  case "restart": halt(service); launch(service); break;
  case "show": {
    const up = Boolean(pidOf(service));
    const wanted = rest.filter((a) => a.startsWith("ActiveState") || a.startsWith("SubState") || a.startsWith("NRestarts"));
    const props = { ActiveState: up ? "active" : "failed", SubState: up ? "running" : "failed", NRestarts: "0" };
    const asked = [];
    for (let i = 0; i < args.length; i += 1) if (args[i] === "-p") asked.push(args[i + 1]);
    for (const key of (asked.length ? asked : Object.keys(props))) process.stdout.write(`${key}=${props[key]}\n`);
    void wanted;
    break;
  }
  default: process.exit(1);
}
