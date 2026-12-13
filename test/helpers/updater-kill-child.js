"use strict";

// One update in its own process, which SIGKILLs itself right after a chosen state is durably written.
// UPDATER_DIR selects the updater code, so state can be left behind by an older release.
const fs = require("node:fs");
const path = require("node:path");

if (require.main === module && process.argv[2]) (async () => {
  const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const { NativeReleaseExecutor } = require(path.join(config.updaterDir, "executor.js"));
  const executor = new NativeReleaseExecutor({
    ...executorOptions(config),
    onPersist: (phase) => { if (phase === config.killAt) { process.stdout.write(`killed-at ${phase}\n`); process.kill(process.pid, "SIGKILL"); } },
  });
  const result = await executor.execute(config.envelope, {});
  process.stdout.write(`finished ${JSON.stringify(result)}\n`);
})();

function executorOptions(c) {
  const bytes = fs.readFileSync(c.artifact);
  const running = () => JSON.parse(fs.readFileSync(path.join(fs.realpathSync(c.currentLink), "BUILD.json"), "utf8"));
  return {
    policy: c.policy, releaseRoot: c.releaseRoot, currentLink: c.currentLink, statePath: c.statePath, envPath: c.envPath, dataFile: c.dataFile,
    now: () => c.now, monotonicNow: () => c.now, hubSerial: () => c.hub, authorizeOffline: true, sleep: async () => {},
    limits: { healthAttempts: 1, healthDelayMs: 0, probationChecks: 2, probationDelayMs: 0, archiveBytes: 4 * 1024 * 1024, expandedBytes: 8 * 1024 * 1024 },
    fetchImpl: async (url) => ({ ok: true, status: 200, url, headers: { get: (name) => (name.toLowerCase() === "content-length" ? String(bytes.length) : null) },
      body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(bytes)); controller.close(); } }) }),
    preflight: async (dir, payload) => payload.releaseId,
    storePreflight: async () => ({ ok: true }),
    rollbackStoreCheck: async () => ({ ok: true }),
    stabilityCheck: async () => ({ ok: true, restarts: 0 }),
    stopService: async () => {}, startService: async () => {},
    healthCheck: async (expected) => {
      const build = running();
      // While the candidate is live the household keeps writing.
      const store = JSON.parse(fs.readFileSync(c.dataFile, "utf8"));
      const tag = `written-under-${build.buildId.slice(-3)}`;
      if (build.buildId !== c.oldId && !store.revocations.includes(tag)) {
        store.revocations.push(tag); store.commands.push(`cmd-${tag}`); store.events = [...(store.events || []), `event-${tag}`];
        fs.writeFileSync(c.dataFile, `${JSON.stringify(store)}\n`);
      }
      return { ok: build.buildId === expected && !c.unhealthy.includes(expected), mode: build.mode, buildId: build.buildId };
    },
  };
}
module.exports = { executorOptions };
