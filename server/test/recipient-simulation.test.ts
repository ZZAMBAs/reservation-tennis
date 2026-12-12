import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../src/database.ts';
import { recordObservation } from '../src/observation-store.ts';
import { materializeRecipients, simulateRecipient } from '../src/recipient-simulation.ts';
import { Store } from '../src/store.ts';

test('recipient simulation deduplicates accounts and revalidates state, consent, freshness, expiry and device', async () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', staleAfterMs: 100_000, reservationTypes: ['general'], checkedAt: null });
    const settings = (vacancyAlerts: boolean) => ({ selections: [{ facilityId: 'test', types: ['general'] }],
      openAlerts: false, vacancyAlerts, rules: [] });
    for (const uid of ['first', 'second']) {
      store.saveSettings(uid, settings(true), 1);
      store.saveDevice(uid, `install-${uid}`, `target-${uid}`, true, 1);
    }
    const input = (sequence: number, state: 'occupied' | 'available') => ({ status: 'success' as const, complete: true as const,
      facilityId: 'test', scope: 'day', sequence, slots: [{ id: 'court', state, startsAt: 1_800_000_000_000,
        endsAt: 1_800_003_600_000, reservationType: 'general' as const }] });
    recordObservation(store, 'test', 'day', 1, input(1, 'occupied'), 1000, 1000);
    recordObservation(store, 'test', 'day', 2, input(2, 'available'), 1001, 1001);
    const key = { facilityId: 'test', scope: 'day', sequence: 2, slotId: 'court' };
    const ref = () => 1001;
    const verify = () => true;
    assert.equal(materializeRecipients(store, key, 1001), 0);
    assert.equal(materializeRecipients(store, key, 1001, ref), 0);
    assert.equal(materializeRecipients(store, key, 1001, ref, verify), 2);
    store.saveSettings('late', settings(true), 1002);
    store.saveDevice('late', 'install-late', 'target-late', true, 1002);
    assert.equal(materializeRecipients(store, key, 1001, ref, verify), 0);
    assert.equal(database.prepare('SELECT count(*) AS n FROM recipient_events').get()?.n, 2);
    assert.equal(await simulateRecipient(store, key, 'late', () => 1001, async () => {}, ref, verify), false);
    let calls = 0;
    const send = async () => { calls++; };
    assert.equal(await simulateRecipient(store, key, 'first', () => 101_002, send, () => 101_002, verify), false);
    database.prepare('UPDATE facilities SET support_mode = ? WHERE id = ?').run('open_only', 'test');
    assert.equal(await simulateRecipient(store, key, 'first', () => 1001, send, ref, verify), false);
    database.prepare('UPDATE facilities SET support_mode = ? WHERE id = ?').run('public_page', 'test');
    store.saveSettings('first', settings(false), 2);
    assert.equal(await simulateRecipient(store, key, 'first', () => 1001, send, ref, verify), false);
    assert.equal(await simulateRecipient(store, key, 'second', () => 1001, send, ref), false);
    assert.equal(await simulateRecipient(store, key, 'second', () => 1001, async () => { calls++; throw new Error('fake'); }, ref, verify), true);
    assert.equal(await simulateRecipient(store, key, 'second', () => 1002, send, () => 1002, verify), false);
    assert.equal(await simulateRecipient(store, key, 'second', () => 31_001, send, () => 31_001, verify), true);
    assert.equal(calls, 2);
    store.saveSettings('first', settings(true), 3);
    store.removeDevice('first', 'install-first');
    assert.equal(await simulateRecipient(store, key, 'first', () => 31_001, send, () => 31_001, verify), false);
    store.saveDevice('first', 'install-first', 'target-first', true, 4);
    recordObservation(store, 'test', 'day', 3, { ...input(3, 'occupied'), slots: [] }, 31_002, 31_002);
    assert.equal(await simulateRecipient(store, key, 'first', () => 31_002, send, () => 31_002, verify), false);
    assert.equal(await simulateRecipient(store, key, 'first', () => 301_001, send, () => 301_001, verify), false);
    assert.equal(calls, 2);
  } finally { database.close(); }
});

test('recipient creation rolls back all accounts on database failure', () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', staleAfterMs: 1000, reservationTypes: ['general'], checkedAt: null });
    for (const uid of ['first', 'second']) {
      store.saveSettings(uid, { selections: [{ facilityId: 'test', types: ['general'] }], openAlerts: false, vacancyAlerts: true, rules: [] }, 1);
      store.saveDevice(uid, uid, `target-${uid}`, true, 1);
    }
    const input = (sequence: number, state: 'occupied' | 'available') => ({ status: 'success' as const, complete: true as const,
      facilityId: 'test', scope: 'day', sequence, slots: [{ id: 'court', state, startsAt: 1_800_000_000_000,
        endsAt: 1_800_003_600_000, reservationType: 'general' as const }] });
    recordObservation(store, 'test', 'day', 1, input(1, 'occupied'), 10, 10);
    recordObservation(store, 'test', 'day', 2, input(2, 'available'), 11, 11);
    database.exec("CREATE TRIGGER fail_recipient BEFORE INSERT ON recipient_events WHEN NEW.uid = 'second' BEGIN SELECT RAISE(ABORT, 'failure'); END");
    assert.throws(() => materializeRecipients(store, { facilityId: 'test', scope: 'day', sequence: 2, slotId: 'court' }, 11, () => 11, () => true), /failure/);
    assert.equal(database.prepare('SELECT count(*) AS n FROM recipient_events').get()?.n, 0);
    assert.equal(database.prepare('SELECT count(*) AS n FROM recipient_materializations').get()?.n, 0);
  } finally { database.close(); }
});
