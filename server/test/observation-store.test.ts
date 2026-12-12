import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/database.ts';
import { recordObservation } from '../src/observation-store.ts';
import type { Observation } from '../src/observations.ts';
import { Store } from '../src/store.ts';

test('fake collection persists complete snapshots and fails closed across outages and missing courts', () => {
  const directory = mkdtempSync(join(tmpdir(), 'observations-'));
  const path = join(directory, 'test.sqlite');
  let database = openDatabase(path);
  try {
    let store = new Store(database);
    for (const [id, mode] of [['test', 'public_page'], ['other', 'open_only']] as const) {
      store.saveFacility({ id, provider: 'fake', name: id, reservationUrl: 'https://example.com/',
        supportMode: mode, reservationTypes: ['general'], checkedAt: null });
    }
    const snapshot = (sequence: number, states: ('occupied' | 'available')[]): Observation => ({
      status: 'success', complete: true, facilityId: 'test', scope: 'day', sequence,
      slots: states.map((state, i) => ({ id: `court-${i}`, state })),
    });
    const apply = (observation: Observation) => recordObservation(store, 'test', 'day', observation);
    assert.deepEqual(apply(snapshot(1, ['occupied', 'occupied'])).transitions, []);
    database.close();
    database = openDatabase(path);
    store = new Store(database);
    assert.deepEqual(apply(snapshot(2, ['available', 'occupied'])).transitions, ['court-0']);
    assert.equal(apply(snapshot(2, ['available', 'occupied'])).status, 'ignored');
    assert.deepEqual(apply(snapshot(3, ['occupied'])).transitions, []);
    assert.deepEqual(apply(snapshot(4, ['available', 'occupied'])).transitions, []);
    assert.deepEqual(apply({ status: 'failed' }).transitions, []);
    assert.deepEqual(apply(snapshot(5, ['occupied', 'occupied'])).transitions, []);
    assert.deepEqual(apply({ status: 'incomplete' }).transitions, []);
    assert.deepEqual(apply(snapshot(6, ['available', 'occupied'])).transitions, []);
    const duplicate = { ...snapshot(7, ['occupied', 'occupied']), slots: [
      { id: 'duplicate', state: 'occupied' }, { id: 'duplicate', state: 'available' },
    ] } as Observation;
    assert.equal(apply(duplicate).status, 'incomplete');
    assert.equal(database.prepare('SELECT sequence FROM observation_snapshots WHERE facility_id = ?').get('test')?.sequence, 6);
    assert.throws(() => recordObservation(store, 'other', 'day', { status: 'failed' }), /collection_not_supported/);
    assert.equal(database.prepare('SELECT count(*) AS n FROM observation_snapshots').get()?.n, 1);
  } finally {
    if (database.isOpen) database.close();
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  }
});

test('a failed database write rolls back the previous snapshot', () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', reservationTypes: ['general'], checkedAt: null });
    const success: Observation = { status: 'success', complete: true, facilityId: 'test', scope: 'day', sequence: 1,
      slots: [{ id: 'court', state: 'occupied' }] };
    recordObservation(store, 'test', 'day', success);
    database.exec("CREATE TRIGGER fail_snapshot BEFORE UPDATE ON observation_snapshots BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    assert.throws(() => recordObservation(store, 'test', 'day', { ...success, sequence: 2 }), /test failure/);
    assert.equal(database.prepare('SELECT sequence FROM observation_snapshots').get()?.sequence, 1);
  } finally { database.close(); }
});
