import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/database.ts';
import { recordObservation } from '../src/observation-store.ts';
import type { Observation } from '../src/observations.ts';
import { Store } from '../src/store.ts';
import { simulateOutbox } from '../src/transition-outbox.ts';

test('snapshot and deduplicated transitions survive restart, retry and expire', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'transition-outbox-'));
  const path = join(directory, 'db.sqlite');
  let database = openDatabase(path);
  try {
    let store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', reservationTypes: ['general'], checkedAt: null });
    const apply = (sequence: number, state: 'occupied' | 'available') => {
      const observation: Observation = { status: 'success', complete: true, facilityId: 'test', scope: 'day', sequence,
        slots: [{ id: 'court', state }] };
      return recordObservation(store, 'test', 'day', sequence, observation, 1000);
    };
    apply(1, 'occupied');
    apply(2, 'available');
    assert.equal(apply(2, 'available').status, 'ignored');
    assert.equal(database.prepare('SELECT count(*) AS n FROM transition_outbox').get()?.n, 1);
    database.close();
    database = openDatabase(path);
    store = new Store(database);
    let calls = 0;
    assert.equal(await simulateOutbox(store, () => 1000, async () => { calls++; throw new Error('fake'); }), true);
    assert.equal(await simulateOutbox(store, () => 1001, async () => { calls++; }), false);
    let release!: () => void;
    const stalled = simulateOutbox(store, () => 31_000, async () => {
      calls++;
      await new Promise<void>((resolve) => { release = resolve; });
      throw new Error('late failure');
    });
    assert.equal(await simulateOutbox(store, () => 31_001, async () => { calls++; }), false);
    assert.equal(await simulateOutbox(store, () => 61_000, async () => { calls++; }), true);
    release();
    await stalled;
    assert.equal(calls, 3);
    assert.equal(await simulateOutbox(store, () => 62_000, async () => { calls++; }), false);
    apply(3, 'occupied');
    apply(4, 'available');
    assert.equal(await simulateOutbox(store, () => 301_000, async () => { calls++; }), false);
    assert.equal(calls, 3);
  } finally {
    if (database.isOpen) database.close();
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  }
});

test('slow failure backoff starts at completion and stale success cannot override a current failure', async () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', reservationTypes: ['general'], checkedAt: null });
    const observation = (sequence: number, state: 'occupied' | 'available'): Observation => ({ status: 'success',
      complete: true, facilityId: 'test', scope: 'day', sequence, slots: [{ id: 'court', state }] });
    recordObservation(store, 'test', 'day', 1, observation(1, 'occupied'), 0);
    recordObservation(store, 'test', 'day', 2, observation(2, 'available'), 0);
    let clock = 0;
    await simulateOutbox(store, () => clock, async () => { clock = 20_000; throw new Error('slow fake failure'); });
    assert.equal(await simulateOutbox(store, () => 49_999, async () => {}), false);
    let release!: () => void;
    const stale = simulateOutbox(store, () => 50_000, async () => {
      await new Promise<void>((resolve) => { release = resolve; });
    });
    await simulateOutbox(store, () => 80_000, async () => { throw new Error('current failure'); });
    release();
    await stale;
    const row = database.prepare('SELECT delivered, next_attempt_at FROM transition_outbox').get();
    assert.equal(row?.delivered, 0);
    assert.equal(row?.next_attempt_at, 110_000);
    assert.equal(await simulateOutbox(store, () => 109_999, async () => {}), false);
    assert.equal(await simulateOutbox(store, () => 110_000, async () => {}), true);
  } finally { database.close(); }
});

test('outbox insert failure rolls back the snapshot', () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', reservationTypes: ['general'], checkedAt: null });
    const snapshot = (sequence: number, state: 'occupied' | 'available'): Observation => ({ status: 'success',
      complete: true, facilityId: 'test', scope: 'day', sequence, slots: [{ id: 'court', state }] });
    recordObservation(store, 'test', 'day', 1, snapshot(1, 'occupied'), 1);
    database.exec("CREATE TRIGGER fail_outbox BEFORE INSERT ON transition_outbox BEGIN SELECT RAISE(ABORT, 'outbox failure'); END");
    assert.throws(() => recordObservation(store, 'test', 'day', 2, snapshot(2, 'available'), 2), /outbox failure/);
    assert.equal(database.prepare('SELECT sequence FROM observation_snapshots').get()?.sequence, 1);
  } finally { database.close(); }
});
