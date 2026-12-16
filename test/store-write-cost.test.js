const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { persistStoreJson } = require('../src/durableStoreFile');
const { Store } = require('../src/store');

const temp = () => fs.mkdtemp(path.join(os.tmpdir(), 'dinodia-write-cost-'));
async function reads(file, work) {
  const original = fsSync.readFileSync;
  let count = 0;
  fsSync.readFileSync = (target, ...rest) => { if (target === file) count += 1; return original.call(fsSync, target, ...rest); };
  try { await work(); } finally { fsSync.readFileSync = original; }
  return count;
}

test('the current Store is validated before rotating the recovery generation', async () => {
  const directory = await temp();
  const file = path.join(directory, 'dinodia.json');
  try {
    await persistStoreJson(file, '{"a":1}');
    assert.equal(await reads(file, () => persistStoreJson(file, '{"a":2}')), 1);
    await fs.writeFile(file, '{"a":3}');
    assert.equal(await reads(file, () => persistStoreJson(file, '{"a":4}')), 1, 'an outside change is re-read');
    await fs.writeFile(file, 'damaged');
    await assert.rejects(() => persistStoreJson(file, '{"a":5}'), { code: 'store_existing_invalid' });
    assert.equal(await fs.readFile(file, 'utf8'), 'damaged', 'damaged evidence is kept');
    await assert.rejects(() => persistStoreJson(file, '{"a":5}'), { code: 'store_existing_invalid' });
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('event cursors and incident timestamps persist immediately; duration can wait', async () => {
  const directory = await temp();
  const file = path.join(directory, 'dinodia.json');
  const store = new Store(file);
  try {
    await store.load();
    await store.saveHeatingDemandControllerRuntime({ status: 'ready_to_control', lastEvaluationDurationMs: 1 });
    let writes = 0;
    const persist = store.persist.bind(store);
    store.persist = (...args) => { writes += 1; return persist(...args); };
    await store.saveSecurity({ nativeEventSequence: 7, nativeEvents: [{ sequence: 7 }] });
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).security.nativeEventSequence, 7);
    await store.saveHeatingDemandControllerRuntime({ status: 'ready_to_control', lastEvaluationDurationMs: 9 });
    assert.equal(writes, 1);
    const lastEvaluationAt = new Date().toISOString();
    await store.saveHeatingDemandControllerRuntime({ lastEvaluationAt });
    assert.equal(writes, 2, 'incident timestamp is durable');
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).heatingDemandController.runtime.lastEvaluationAt, lastEvaluationAt);
    await store.saveHeatingDemandControllerRuntime({ commandPending: { mode: 'heat' } });
    assert.equal(writes, 3, 'a heating decision is written immediately');
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(saved.security.nativeEventSequence, 7);
    assert.equal(saved.heatingDemandController.runtime.lastEvaluationDurationMs, 9);
  } finally { await store.flushPersist(); await fs.rm(directory, { recursive: true, force: true }); }
});
