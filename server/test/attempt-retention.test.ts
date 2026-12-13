import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { allocateAttempt } from '../src/collector.ts';
import { openDatabase } from '../src/database.ts';
import { recordObservation } from '../src/observation-store.ts';
import { Store } from '../src/store.ts';

test('watermark cleanup retains newer and other-scope attempts across restart and late results', () => {
  const directory = mkdtempSync(join(tmpdir(), 'attempt-retention-'));
  const path = join(directory, 'test.sqlite');
  let database = openDatabase(path);
  try {
    let store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', staleAfterMs: 1000, reservationTypes: ['general'], checkedAt: null });
    const first = allocateAttempt(store, 'test', 'day');
    const second = allocateAttempt(store, 'test', 'day');
    const third = allocateAttempt(store, 'test', 'day');
    allocateAttempt(store, 'test', 'other');
    assert.deepEqual([first, second, third], [0, 1, 2]);
    assert.equal(recordObservation(store, 'test', 'day', second, { status: 'failed' }, 100).status, 'failed');
    assert.deepEqual(database.prepare('SELECT scope, attempt FROM observation_attempt_epochs ORDER BY scope, attempt').all()
      .map((row) => [row.scope, row.attempt]), [['day', 2], ['other', 0]]);
    database.close();
    database = openDatabase(path);
    store = new Store(database);
    assert.equal(recordObservation(store, 'test', 'day', first, { status: 'incomplete' }, 101).status, 'ignored');
    assert.equal(database.prepare("SELECT count(*) AS n FROM observation_attempt_epochs WHERE scope = 'day'").get()?.n, 1);
    assert.equal(recordObservation(store, 'test', 'day', third, { status: 'incomplete' }, 102).status, 'incomplete');
    assert.equal(database.prepare("SELECT count(*) AS n FROM observation_attempt_epochs WHERE scope = 'day'").get()?.n, 0);
    assert.equal(database.prepare("SELECT count(*) AS n FROM observation_attempt_epochs WHERE scope = 'other'").get()?.n, 1);
  } finally {
    if (database.isOpen) database.close();
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  }
});

test('concurrent completed attempts preserve a newer in-flight epoch', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'attempt-race-'));
  const path = join(directory, 'test.sqlite');
  const initial = openDatabase(path);
  const store = new Store(initial);
  store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
    supportMode: 'public_page', staleAfterMs: 1000, reservationTypes: ['general'], checkedAt: null });
  for (let i = 0; i < 3; i++) allocateAttempt(store, 'test', 'day');
  initial.close();
  const gate = new SharedArrayBuffer(4);
  const workers: Worker[] = [];
  try {
    const script = `const {parentPort,workerData} = require('node:worker_threads');
      (async () => {
        const {openDatabase} = await import(workerData.db);
        const {Store} = await import(workerData.store);
        const {recordObservation} = await import(workerData.observations);
        const db = openDatabase(workerData.path); parentPort.postMessage('ready');
        Atomics.wait(new Int32Array(workerData.gate), 0, 0);
        const result = recordObservation(new Store(db), 'test', 'day', workerData.attempt, {status:'failed'}, 100);
        db.close(); parentPort.postMessage(result.status);
      })().catch(error => {throw error});`;
    const jobs = [0, 1].map((attempt) => {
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
    try {
      assert.equal(verify.prepare('SELECT attempt_sequence FROM observation_snapshots').get()?.attempt_sequence, 1);
      assert.deepEqual(verify.prepare('SELECT attempt FROM observation_attempt_epochs').all().map((row) => row.attempt), [2]);
    } finally { verify.close(); }
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  }
});

test('cleanup failure rolls back snapshot and event and retains the attempt epoch', () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', staleAfterMs: 1000, reservationTypes: ['general'], checkedAt: null });
    const input = (sequence: number, state: 'occupied' | 'available') => ({ status: 'success' as const, complete: true as const,
      facilityId: 'test', scope: 'day', sequence, slots: [{ id: 'court', state, startsAt: 1_800_000_000_000,
        endsAt: 1_800_003_600_000, reservationType: 'general' as const }] });
    const first = allocateAttempt(store, 'test', 'day');
    recordObservation(store, 'test', 'day', first, input(first, 'occupied'), 100, 100);
    const settings = { selections: [{ facilityId: 'test', types: ['general'] }], openAlerts: false, vacancyAlerts: true, rules: [] };
    store.saveSettings('user', settings, 100);
    const second = allocateAttempt(store, 'test', 'day');
    store.saveSettings('user', settings, 100);
    database.exec("CREATE TRIGGER fail_cleanup BEFORE DELETE ON observation_attempt_epochs BEGIN SELECT RAISE(ABORT, 'cleanup failure'); END");
    assert.throws(() => recordObservation(store, 'test', 'day', second, input(second, 'available'), 101, 101), /cleanup failure/);
    assert.equal(database.prepare('SELECT sequence FROM observation_snapshots').get()?.sequence, first);
    assert.equal(database.prepare('SELECT count(*) AS n FROM transition_outbox').get()?.n, 0);
    assert.equal(database.prepare('SELECT count(*) AS n FROM observation_attempt_epochs').get()?.n, 1);
    database.exec('DROP TRIGGER fail_cleanup');
    assert.deepEqual(recordObservation(store, 'test', 'day', second, input(second, 'available'), 101, 101).transitions, ['court']);
    assert.equal(database.prepare('SELECT settings_epoch FROM transition_metadata').get()?.settings_epoch, 1);
    assert.equal(database.prepare('SELECT count(*) AS n FROM observation_attempt_epochs').get()?.n, 0);
  } finally { database.close(); }
});
