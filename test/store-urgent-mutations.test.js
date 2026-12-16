const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Store } = require("../src/store");

test("a tap's change runs ahead of routine saves already waiting, one at a time", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-urgent-"));
  try {
    const store = new Store(path.join(directory, "dinodia.json"));
    await store.load();
    const order = [];
    const change = (name) => store.mutateAtomically(() => { order.push(name); });
    const routine = ["r1", "r2", "r3", "r4"].map(change);
    const tap = store.urgently(() => change("tap"));
    await Promise.all([...routine, tap]);
    assert.ok(order.indexOf("tap") <= 1, `tap waited behind routine saves: ${order}`);
    assert.deepEqual(order.filter((name) => name !== "tap"), ["r1", "r2", "r3", "r4"]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a failed change rejects its own caller and the queue carries on", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dinodia-urgent-"));
  try {
    const store = new Store(path.join(directory, "dinodia.json"));
    await store.load();
    const failed = store.mutateAtomically(() => { throw new Error("no"); });
    const next = store.urgently(() => store.mutateAtomically((state) => { state.security = { ...(state.security || {}), kept: true }; }));
    await assert.rejects(() => failed, /no/);
    await next;
    assert.equal(store.snapshot().security.kept, true);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
