import assert from 'node:assert/strict';
import test from 'node:test';
import { allocateAttempt, collect } from '../src/collector.ts';
import { openDatabase } from '../src/database.ts';
import { Store } from '../src/store.ts';

test('fake collector uses server allocated attempts and fails closed across crashes and out-of-order responses', async () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    for (const [id, supportMode] of [['test', 'public_page'], ['only', 'open_only']] as const) {
      store.saveFacility({ id, provider: 'fake', name: id, reservationUrl: 'https://example.com/', supportMode,
        reservationTypes: ['general'], checkedAt: null });
    }
    const slots = (state: 'occupied' | 'available') => ({ status: 'success' as const, complete: true as const,
      slots: [{ id: 'court', state }] });
    assert.deepEqual((await collect(store, 'test', 'day', async () => slots('occupied'))).transitions, []);
    assert.deepEqual((await collect(store, 'test', 'day', async () => slots('available'))).transitions, ['court']);
    assert.equal(allocateAttempt(store, 'test', 'day'), 2); // Process crashes before completion.
    assert.deepEqual((await collect(store, 'test', 'day', async () => slots('occupied'))).transitions, []);
    let release!: () => void;
    const pending = collect(store, 'test', 'day', async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      throw new Error('fake failure');
    });
    const later = await collect(store, 'test', 'day', async () => slots('available'));
    assert.deepEqual(later.transitions, []);
    release();
    assert.equal((await pending).status, 'ignored');
    assert.equal((await collect(store, 'test', 'day', async () => { throw new Error('fake failure'); })).status, 'failed');
    assert.deepEqual((await collect(store, 'test', 'day', async () => slots('occupied'))).transitions, []);
    let called = false;
    await assert.rejects(collect(store, 'only', 'day', async () => { called = true; return slots('available'); }), /collection_not_supported/);
    assert.equal(called, false);
  } finally { database.close(); }
});

test('allocation upgrades from a previously stored attempt and rejects unsafe scopes', () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', reservationTypes: ['general'], checkedAt: null });
    database.prepare("INSERT INTO observation_snapshots VALUES ('test', 'day', 40, 41, '[]', 'failed')").run();
    assert.equal(allocateAttempt(store, 'test', 'day'), 42);
    assert.equal(allocateAttempt(store, 'test', 'day'), 43);
    assert.throws(() => allocateAttempt(store, 'test', ' day'), /invalid_observation_scope/);
  } finally { database.close(); }
});
