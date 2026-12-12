import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { openDatabase } from '../src/database.ts';
import { home } from '../src/home.ts';
import { Store } from '../src/store.ts';

test('home uses selected facilities and types, with stable 10-item pages independent of push conditions', () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'sample', name: '테스트', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', reservationTypes: ['general', 'resident'], staleAfterMs: 5000, checkedAt: 1 });
    store.saveSettings('user', { selections: [{ facilityId: 'test', types: ['general'] }], openAlerts: false,
      vacancyAlerts: true, rules: [{ facilityId: 'test', weekdays: [1] }] }, 1);
    database.prepare('INSERT INTO facility_checks VALUES (?, ?, ?, ?)').run('test', 1000, 1000, null);
    const insert = database.prepare('INSERT INTO slots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 13; i++) {
      insert.run(createHash('sha256').update(String(i)).digest('hex'), 'test', String(i), i === 12 ? 'resident' : 'general',
        100_000, 200_000, 1, 1000, null, null, null);
    }
    const first = home(store, 'user', 2000);
    const second = home(store, 'user', 2000, first.nextCursor!);
    assert.equal(first.slots.length, 10);
    assert.equal(second.slots.length, 2);
    assert.equal(new Set([...first.slots, ...second.slots].map((slot) => slot.id)).size, 12);
    assert.equal(second.nextCursor, null);
    assert.equal(home(store, 'other', 2000).slots.length, 0);
    assert.throws(() => home(store, 'user', 2000, 'invalid'));
    const stale = home(store, 'user', 6001);
    assert.equal(stale.slots.length, 0);
    assert.equal(stale.facilityStates[0].status, 'delayed');
    database.prepare('UPDATE facilities SET support_mode = ? WHERE id = ?').run('open_only', 'test');
    assert.equal(home(store, 'user', 2000).slots.length, 0);
    assert.equal(home(store, 'user', 2000).facilityStates[0].status, 'open_only');
  } finally { database.close(); }
});

test('failed checks hide even fresh slots until a successful recovery', () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'sample', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', reservationTypes: ['general'], staleAfterMs: 5000, checkedAt: 1000 });
    store.saveSettings('user', { selections: [{ facilityId: 'test', types: ['general'] }],
      openAlerts: true, vacancyAlerts: true, rules: [] }, 1);
    database.prepare('INSERT INTO facility_checks VALUES (?, ?, ?, ?)').run('test', 1000, 1000, null);
    database.prepare('INSERT INTO slots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('slot', 'test', '1', 'general', 100_000, 200_000, 1, 1000, null, null, null);
    assert.equal(home(store, 'user', 1500).slots.length, 1);
    database.prepare('UPDATE facility_checks SET last_attempt_at = ?, error = ? WHERE facility_id = ?')
      .run(1600, 'failed', 'test');
    const delayed = home(store, 'user', 1600);
    assert.equal(delayed.facilityStates[0].status, 'delayed');
    assert.equal(delayed.facilityStates[0].checkedAt, 1000);
    assert.deepEqual(delayed.slots, []);
    assert.deepEqual(home(store, 'other', 1600).slots, []);
    database.prepare('UPDATE facility_checks SET last_success_at = ?, last_attempt_at = ?, error = NULL WHERE facility_id = ?')
      .run(1700, 1700, 'test');
    database.prepare('UPDATE slots SET observed_at = ? WHERE id = ?').run(1700, 'slot');
    const recovered = home(store, 'user', 1700);
    assert.equal(recovered.facilityStates[0].status, 'current');
    assert.equal(recovered.slots.length, 1);
    assert.deepEqual(home(store, 'user', 6701).slots, []);
    database.prepare('UPDATE facilities SET support_mode = ? WHERE id = ?').run('open_only', 'test');
    assert.equal(home(store, 'user', 1700).facilityStates[0].status, 'open_only');
    assert.deepEqual(home(store, 'user', 1700).slots, []);
  } finally { database.close(); }
});

test('Gwangmyeong remains open-only even for a legacy collection-enabled catalog row', () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'gmuc-city', provider: 'gmuc', name: 'Gwangmyeong', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', reservationTypes: ['general'], staleAfterMs: 5000, checkedAt: 1000 });
    store.saveSettings('user', { selections: [{ facilityId: 'gmuc-city', types: ['general'] }],
      openAlerts: true, vacancyAlerts: true, rules: [] }, 1);
    database.prepare('INSERT INTO facility_checks VALUES (?, ?, ?, ?)').run('gmuc-city', 1000, 1000, null);
    database.prepare('INSERT INTO slots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('slot', 'gmuc-city', '8', 'general', 100_000, 200_000, 1, 1000, null, null, null);
    const result = home(store, 'user', 2000);
    assert.equal(result.facilities[0].supportMode, 'open_only');
    assert.equal(result.facilityStates[0].status, 'open_only');
    assert.deepEqual(result.slots, []);
    assert.equal(database.prepare('SELECT support_mode FROM facilities WHERE id = ?').get('gmuc-city')?.support_mode, 'public_page');
  } finally { database.close(); }
});
