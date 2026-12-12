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
    const apply = (observation: Observation, attempt = observation.status === 'success' ? observation.sequence : 0) =>
      recordObservation(store, 'test', 'day', attempt, observation);
    assert.deepEqual(apply(snapshot(1, ['occupied', 'occupied'])).transitions, []);
    database.close();
    database = openDatabase(path);
    store = new Store(database);
    assert.deepEqual(apply(snapshot(2, ['available', 'occupied'])).transitions, ['court-0']);
    assert.equal(apply(snapshot(2, ['available', 'occupied'])).status, 'ignored');
    assert.deepEqual(apply(snapshot(3, ['occupied'])).transitions, []);
    assert.deepEqual(apply(snapshot(4, ['available', 'occupied'])).transitions, []);
    assert.deepEqual(apply({ status: 'failed' }, 5).transitions, []);
    assert.deepEqual(apply(snapshot(6, ['occupied', 'occupied'])).transitions, []);
    assert.deepEqual(apply({ status: 'incomplete' }, 7).transitions, []);
    assert.deepEqual(apply(snapshot(8, ['available', 'occupied'])).transitions, []);
    const duplicate = { ...snapshot(9, ['occupied', 'occupied']), slots: [
      { id: 'duplicate', state: 'occupied' }, { id: 'duplicate', state: 'available' },
    ] } as Observation;
    assert.equal(apply(duplicate).status, 'incomplete');
    assert.equal(database.prepare('SELECT sequence FROM observation_snapshots WHERE facility_id = ?').get('test')?.sequence, 8);
    assert.throws(() => recordObservation(store, 'other', 'day', 1, { status: 'failed' }), /collection_not_supported/);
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
    recordObservation(store, 'test', 'day', 1, success);
    database.exec("CREATE TRIGGER fail_snapshot BEFORE UPDATE ON observation_snapshots BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    assert.throws(() => recordObservation(store, 'test', 'day', 2, { ...success, sequence: 2 }), /test failure/);
    assert.equal(database.prepare('SELECT sequence FROM observation_snapshots').get()?.sequence, 1);
  } finally { database.close(); }
});

test('late failures and duplicate attempts cannot supersede newer successes', () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', reservationTypes: ['general'], checkedAt: null });
    const observation = (sequence: number, state: 'occupied' | 'available'): Observation => ({
      status: 'success', complete: true, facilityId: 'test', scope: 'day', sequence, slots: [{ id: 'court', state }],
    });
    recordObservation(store, 'test', 'day', 10, observation(10, 'occupied'));
    assert.equal(recordObservation(store, 'test', 'day', 9, { status: 'incomplete' }).status, 'ignored');
    assert.equal(recordObservation(store, 'test', 'day', 10, { status: 'failed' }).status, 'ignored');
    assert.deepEqual(recordObservation(store, 'test', 'day', 11, observation(11, 'available')).transitions, ['court']);
    assert.equal(recordObservation(store, 'test', 'day', 12, { status: 'failed' }).status, 'failed');
    assert.equal(recordObservation(store, 'test', 'day', 11, observation(11, 'occupied')).status, 'ignored');
    assert.deepEqual(recordObservation(store, 'test', 'day', 13, observation(13, 'occupied')).transitions, []);
    assert.throws(() => recordObservation(store, 'test', ' day', 14, { status: 'failed' }), /invalid_observation_scope/);
    assert.equal(recordObservation(store, 'test', 'day', 14, { ...observation(14, 'available'),
      slots: [{ id: ' x', state: 'available' }] } as Observation).status, 'incomplete');
  } finally { database.close(); }
});

test('validated slot metadata survives persistence and malformed or changed identities fail closed', () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', reservationTypes: ['general'], checkedAt: null });
    const slot = { id: 'court', state: 'occupied' as const, startsAt: 1800000000000, endsAt: 1800003600000,
      reservationType: 'general' as const, extra: 'discard' };
    const input = (sequence: number, value: object) => ({ status: 'success', complete: true, facilityId: 'test',
      scope: 'day', sequence, slots: [value] } as Observation);
    assert.equal(recordObservation(store, 'test', 'day', 1, input(1, slot), 100).status, 'success');
    const saved = JSON.parse(database.prepare('SELECT slots FROM observation_snapshots').get()?.slots as string);
    assert.deepEqual(saved, [{ id: 'court', state: 'occupied', startsAt: slot.startsAt, endsAt: slot.endsAt, reservationType: 'general' }]);
    assert.deepEqual(recordObservation(store, 'test', 'day', 2, input(2, { ...slot, state: 'available' }), 101).transitions, ['court']);
    assert.equal(recordObservation(store, 'test', 'day', 3, input(3, { ...slot, endsAt: slot.startsAt }), 102).status, 'incomplete');
    assert.deepEqual(recordObservation(store, 'test', 'day', 4, input(4, slot), 103).transitions, []);
    assert.deepEqual(recordObservation(store, 'test', 'day', 5, input(5, { ...slot, state: 'available', startsAt: slot.startsAt + 1 }), 104).transitions, []);
    assert.equal(recordObservation(store, 'test', 'day', 6, input(6, { ...slot, reservationType: undefined }), 105).status, 'incomplete');
  } finally { database.close(); }
});
