import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { openDatabase } from '../src/database.ts';

test('simultaneous connections cannot claim the same installation with different secrets', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'device-race-'));
  const path = join(directory, 'test.sqlite');
  const initial = openDatabase(path);
  initial.close();
  const gate = new SharedArrayBuffer(4);
  const workers: Worker[] = [];
  try {
    const script = `
      const { parentPort, workerData } = require('node:worker_threads');
      (async () => {
        const { openDatabase } = await import(workerData.database);
        const { Store } = await import(workerData.store);
        const db = openDatabase(workerData.path);
        const gate = new Int32Array(workerData.gate);
        parentPort.postMessage('ready');
        Atomics.wait(gate, 0, 0);
        try { parentPort.postMessage({ active: new Store(db).saveDevice(workerData.uid, 'same', 'target', true, 1, workerData.secret) }); }
        finally { db.close(); }
      })().catch(error => { throw error; });`;
    const jobs = ['A', 'B'].map((letter) => {
      const worker = new Worker(script, { eval: true, workerData: {
        path, gate, uid: letter, secret: letter.repeat(43),
        database: new URL('../src/database.ts', import.meta.url).href,
        store: new URL('../src/store.ts', import.meta.url).href,
      } });
      workers.push(worker);
      let ready!: () => void;
      const initialized = new Promise<void>((resolve) => { ready = resolve; });
      const result = new Promise<boolean>((resolve, reject) => {
        worker.on('error', reject);
        worker.on('message', (message) => {
          if (message === 'ready') ready();
          else resolve(message.active);
        });
      });
      return { initialized, result };
    });
    await Promise.all(jobs.map((job) => job.initialized));
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
    assert.deepEqual((await Promise.all(jobs.map((job) => job.result))).sort(), [false, true]);
    const verify = openDatabase(path);
    try { assert.equal(verify.prepare('SELECT count(*) AS n FROM devices').get()?.n, 1); }
    finally { verify.close(); }
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  }
});
