import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { openDatabase } from '../src/database.ts';
import { Store } from '../src/store.ts';

test('concurrent database connections allocate different attempts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'allocator-race-'));
  const path = join(directory, 'db.sqlite');
  const database = openDatabase(path);
  new Store(database).saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
    supportMode: 'public_page', reservationTypes: ['general'], checkedAt: null });
  database.close();
  const gate = new SharedArrayBuffer(4);
  const workers: Worker[] = [];
  try {
    const script = `const {parentPort, workerData} = require('node:worker_threads');
      (async () => {
        const {openDatabase} = await import(workerData.db);
        const {Store} = await import(workerData.store);
        const {allocateAttempt} = await import(workerData.collector);
        const db = openDatabase(workerData.path);
        parentPort.postMessage('ready');
        Atomics.wait(new Int32Array(workerData.gate), 0, 0);
        const result = allocateAttempt(new Store(db), 'test', 'day');
        db.close(); parentPort.postMessage(result);
      })().catch(error => { throw error; });`;
    const jobs = [1, 2].map(() => {
      const worker = new Worker(script, { eval: true, workerData: { path, gate,
        db: new URL('../src/database.ts', import.meta.url).href,
        store: new URL('../src/store.ts', import.meta.url).href,
        collector: new URL('../src/collector.ts', import.meta.url).href } });
      workers.push(worker);
      let ready!: () => void;
      const initialized = new Promise<void>((resolve) => { ready = resolve; });
      const done = new Promise<number>((resolve, reject) => {
        worker.on('error', reject);
        worker.on('message', (value) => value === 'ready' ? ready() : resolve(value));
      });
      return { initialized, done };
    });
    await Promise.all(jobs.map((job) => job.initialized));
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
    assert.deepEqual((await Promise.all(jobs.map((job) => job.done))).sort(), [0, 1]);
    const verify = openDatabase(path);
    try { assert.equal(verify.prepare('SELECT last_allocated FROM observation_attempts').get()?.last_allocated, 1); }
    finally { verify.close(); }
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  }
});
