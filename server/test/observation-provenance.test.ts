import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { collect } from '../src/collector.ts';
import { openDatabase } from '../src/database.ts';
import { recordObservation } from '../src/observation-store.ts';
import { snapshotFresh } from '../src/snapshot-freshness.ts';
import { Store } from '../src/store.ts';

test('trusted collection start and immutable transition metadata survive restart and fail closed on clock anomalies', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'provenance-'));
  const path = join(directory, 'db.sqlite');
  let database = openDatabase(path);
  try {
    let store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', staleAfterMs: 100, reservationTypes: ['general'], checkedAt: null });
    const fake = (state: 'occupied' | 'available') => async () => ({ status: 'success' as const, complete: true as const,
      slots: [{ id: 'court', state, startsAt: 1_800_000_000_000, endsAt: 1_800_003_600_000, reservationType: 'general' as const }] });
    let time = 1000;
    await collect(store, 'test', 'day', fake('occupied'), () => time, () => time);
    assert.equal(snapshotFresh(store, 'test', 'day', 999, () => 999), false);
    assert.equal(snapshotFresh(store, 'test', 'day', 1100, () => 1100), true);
    assert.equal(snapshotFresh(store, 'test', 'day', 1101, () => 1101), false);
    time = 1050;
    await collect(store, 'test', 'day', fake('available'), () => time, () => time);
    const metadata = database.prepare('SELECT observed_at, starts_at, ends_at, reservation_type FROM transition_metadata').get();
    assert.deepEqual({ ...metadata }, { observed_at: 1050, starts_at: 1_800_000_000_000, ends_at: 1_800_003_600_000, reservation_type: 'general' });
    assert.throws(() => database.prepare('UPDATE transition_metadata SET observed_at = 1').run(), /immutable/);
    database.close();
    database = openDatabase(path);
    store = new Store(database);
    assert.equal(snapshotFresh(store, 'test', 'day', 1100), false);
    assert.equal(snapshotFresh(store, 'test', 'day', 1100, () => 1100), true);
    const ticks = [1100, 1099];
    assert.equal((await collect(store, 'test', 'day', fake('occupied'), () => ticks.shift()!, () => 1100)).status, 'incomplete');
    assert.equal(snapshotFresh(store, 'test', 'day', 1100, () => 1100), false);
    assert.equal((await collect(store, 'test', 'day', fake('occupied'), () => 1049, () => 1049)).status, 'incomplete');
    assert.equal(database.prepare('SELECT count(*) AS n FROM transition_metadata').get()?.n, 1);
  } finally {
    if (database.isOpen) database.close();
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  }
});

test('legacy data is not fresh and metadata insertion failure rolls back the snapshot and event', () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', staleAfterMs: 100, reservationTypes: ['general'], checkedAt: null });
    const input = (sequence: number, state: 'occupied' | 'available') => ({ status: 'success' as const, complete: true as const,
      facilityId: 'test', scope: 'day', sequence, slots: [{ id: 'court', state, startsAt: 1_800_000_000_000,
        endsAt: 1_800_003_600_000, reservationType: 'general' as const }] });
    recordObservation(store, 'test', 'day', 1, input(1, 'occupied'), 10);
    assert.equal(snapshotFresh(store, 'test', 'day', 10), false);
    recordObservation(store, 'test', 'day', 2, input(2, 'occupied'), 20, 20);
    database.exec("CREATE TRIGGER fail_metadata BEFORE INSERT ON transition_metadata BEGIN SELECT RAISE(ABORT, 'metadata failure'); END");
    assert.throws(() => recordObservation(store, 'test', 'day', 3, input(3, 'available'), 30, 30), /metadata failure/);
    assert.equal(database.prepare('SELECT sequence FROM observation_snapshots').get()?.sequence, 2);
    assert.equal(database.prepare('SELECT observed_at FROM snapshot_times').get()?.observed_at, 20);
    assert.equal(database.prepare('SELECT count(*) AS n FROM transition_outbox').get()?.n, 0);
  } finally { database.close(); }
});

test('independent clock gate rejects rollback and forward poisoning across restart and permits recovery', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'clock-gate-'));
  const path = join(directory, 'db.sqlite');
  let database = openDatabase(path);
  try {
    let store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', staleAfterMs: 100, reservationTypes: ['general'], checkedAt: null });
    const provider = async () => ({ status: 'success' as const, complete: true as const, slots: [] });
    await collect(store, 'test', 'day', provider, () => 1000, () => 1000);
    assert.equal(snapshotFresh(store, 'test', 'day', 5000, () => 5000), false);
    assert.equal(snapshotFresh(store, 'test', 'day', 1050, () => 5000), false);
    assert.equal((await collect(store, 'test', 'day', provider, () => 1_000_000, () => 5000)).status, 'incomplete');
    assert.equal(database.prepare('SELECT observed_at FROM snapshot_times').get()?.observed_at, 1000);
    database.close();
    database = openDatabase(path);
    store = new Store(database);
    assert.equal(snapshotFresh(store, 'test', 'day', 5000), false);
    assert.equal(snapshotFresh(store, 'test', 'day', 5000, () => 5000), false);
    assert.equal((await collect(store, 'test', 'day', provider, () => 5000, () => 5000)).status, 'success');
    assert.equal(snapshotFresh(store, 'test', 'day', 5000, () => 5000), true);
    assert.equal(snapshotFresh(store, 'test', 'day', 5000, () => { throw new Error('unavailable'); }), false);
  } finally {
    if (database.isOpen) database.close();
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  }
});
