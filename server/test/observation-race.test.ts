import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { openDatabase } from '../src/database.ts';
import { Store } from '../src/store.ts';

test('concurrent attempts serialize and retain the newest outcome', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'observation-race-'));
  const path = join(directory, 'test.sqlite');
  const database = openDatabase(path);
  new Store(database).saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
    supportMode: 'public_page', reservationTypes: ['general'], checkedAt: null });
  database.close();
  const gate = new SharedArrayBuffer(4);
  const workers: Worker[] = [];
  try {
    const script = `const {parentPort,workerData} = require('node:worker_threads');
      (async () => {
        const {openDatabase} = await import(workerData.db);
        const {Store} = await import(workerData.store);
        const {recordObservation} = await import(workerData.observations);
        const db = openDatabase(workerData.path);
        parentPort.postMessage('ready');
        Atomics.wait(new Int32Array(workerData.gate), 0, 0);
        const result = recordObservation(new Store(db), 'test', 'day', workerData.attempt, {status:'failed'});
        db.close(); parentPort.postMessage(result.status);
      })().catch(error => {throw error});`;
    const jobs = [9, 10].map((attempt) => {
      const worker = new Worker(script, { eval: true, workerData: { path, gate, attempt,
        db: new URL('../src/database.ts', import.meta.url).href,
        store: new URL('../src/store.ts', import.meta.url).href,
        observations: new URL('../src/observation-store.ts', import.meta.url).href } });
      workers.push(worker);
      let ready!: () => void;
      const initialized = new Promise<void>((resolve) => { ready = resolve; });
      const done = new Promise<string>((resolve, reject) => {
        worker.on('error', reject);
        worker.on('message', (value) => value === 'ready' ? ready() : resolve(value));
      });
      return { initialized, done };
    });
    await Promise.all(jobs.map((job) => job.initialized));
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
    await Promise.all(jobs.map((job) => job.done));
    const verify = openDatabase(path);
    try { assert.equal(verify.prepare('SELECT attempt_sequence FROM observation_snapshots').get()?.attempt_sequence, 10); }
    finally { verify.close(); }
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  }
});
