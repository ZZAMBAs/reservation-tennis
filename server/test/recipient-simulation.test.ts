import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/database.ts';
import { recordObservation as persistObservation } from '../src/observation-store.ts';
import { collect } from '../src/collector.ts';
import { materializeRecipients, claimRecipientSimulation, finishRecipientSimulation } from '../src/recipient-simulation.ts';
import { Store } from '../src/store.ts';

// Existing fixtures provide attempts directly; production allocation captures this before collection.
function recordObservation(...args: Parameters<typeof persistObservation>) {
  const [store, facilityId, scope, attempt] = args;
  store.database.prepare(`INSERT OR IGNORE INTO observation_attempt_epochs
    SELECT ?, ?, ?, value FROM settings_change_clock WHERE id = 1`).run(facilityId, scope, attempt);
  return persistObservation(...args);
}

async function simulateRecipient(store: Store, key: { facilityId: string; scope: string; sequence: number; slotId: string },
    uid: string, clock: () => number, fake: () => Promise<void>, reference?: () => number,
    verify?: (uid: string, device: { installationId: string; pushTarget: string }) => boolean) {
  const claim = claimRecipientSimulation(store, key, uid, clock(), reference, verify);
  if (!claim) return false;
  let outcome: 'success' | 'failure' = 'success';
  try { await fake(); } catch { outcome = 'failure'; }
  finishRecipientSimulation(store, key, uid, claim, outcome, clock(), reference, verify);
  return true;
}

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

test('a superseded event cannot revive after re-opening and temporary ownership denial can retry', () => {
  const directory = mkdtempSync(join(tmpdir(), 'recipient-restart-'));
  let database = openDatabase(join(directory, 'test.sqlite'));
  try {
    let store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', staleAfterMs: 100_000, reservationTypes: ['general'], checkedAt: null });
    for (const uid of ['first', 'second']) {
      store.saveSettings(uid, { selections: [{ facilityId: 'test', types: ['general'] }], openAlerts: false, vacancyAlerts: true, rules: [] }, 1);
      store.saveDevice(uid, uid, `target-${uid}`, true, 1);
    }
    const input = (sequence: number, state: 'occupied' | 'available') => ({ status: 'success' as const, complete: true as const,
      facilityId: 'test', scope: 'day', sequence, slots: [{ id: 'court', state, startsAt: 1_800_000_000_000,
        endsAt: 1_800_003_600_000, reservationType: 'general' as const }] });
    const key = { facilityId: 'test', scope: 'day', sequence: 2, slotId: 'court' };
    recordObservation(store, 'test', 'day', 1, input(1, 'occupied'), 100, 100);
    recordObservation(store, 'test', 'day', 2, input(2, 'available'), 101, 101);
    assert.equal(materializeRecipients(store, key, 101, () => 101, (uid) => uid === 'first'), 1);
    assert.equal(materializeRecipients(store, key, 101, () => 101, () => true), 1);
    const oldClaim = claimRecipientSimulation(store, key, 'first', 101, () => 101, () => true)!;
    database.close();
    database = openDatabase(join(directory, 'test.sqlite'));
    store = new Store(database);
    assert.equal(claimRecipientSimulation(store, key, 'first', 102, () => 102, () => true), null);
    recordObservation(store, 'test', 'day', 3, input(3, 'occupied'), 102, 102);
    recordObservation(store, 'test', 'day', 4, input(4, 'available'), 103, 103);
    finishRecipientSimulation(store, key, 'first', oldClaim, 'success', 103, () => 103, () => true);
    assert.equal(database.prepare("SELECT delivered FROM recipient_events WHERE uid = 'first' AND sequence = 2").get()?.delivered, 0);
    database.close();
    database = openDatabase(join(directory, 'test.sqlite'));
    store = new Store(database);
    for (const uid of ['first', 'second']) assert.equal(claimRecipientSimulation(store, key, uid, 103, () => 103, () => true), null);
    const current = { ...key, sequence: 4 };
    assert.equal(materializeRecipients(store, current, 103, () => 103, () => true), 2);
    recordObservation(store, 'test', 'day', 5, { status: 'incomplete' }, 104, 104);
    assert.equal(claimRecipientSimulation(store, current, 'first', 104, () => 104, () => true), null);
    recordObservation(store, 'test', 'day', 6, input(6, 'available'), 105, 105);
    assert.equal(claimRecipientSimulation(store, current, 'first', 105, () => 105, () => true), null);
    recordObservation(store, 'test', 'day', 7, { status: 'failed' }, 106, 106);
    assert.equal(claimRecipientSimulation(store, current, 'second', 106, () => 106, () => true), null);
    recordObservation(store, 'test', 'day', 8, { ...input(8, 'available'), slots: [] }, 107, 107);
    assert.equal(claimRecipientSimulation(store, current, 'second', 107, () => 107, () => true), null);
  } finally {
    if (database.isOpen) database.close();
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  }
});

test('expired lease cannot overwrite the newer lease outcome', () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', staleAfterMs: 200_000, reservationTypes: ['general'], checkedAt: null });
    store.saveSettings('user', { selections: [{ facilityId: 'test', types: ['general'] }], openAlerts: false, vacancyAlerts: true, rules: [] }, 1);
    store.saveDevice('user', 'phone', 'target', true, 1);
    const input = (sequence: number, state: 'occupied' | 'available') => ({ status: 'success' as const, complete: true as const,
      facilityId: 'test', scope: 'day', sequence, slots: [{ id: 'court', state, startsAt: 1_800_000_000_000,
        endsAt: 1_800_003_600_000, reservationType: 'general' as const }] });
    recordObservation(store, 'test', 'day', 1, input(1, 'occupied'), 10, 10);
    recordObservation(store, 'test', 'day', 2, input(2, 'available'), 11, 11);
    const key = { facilityId: 'test', scope: 'day', sequence: 2, slotId: 'court' };
    materializeRecipients(store, key, 11, () => 11, () => true);
    const stale = claimRecipientSimulation(store, key, 'user', 11, () => 11, () => true)!;
    const current = claimRecipientSimulation(store, key, 'user', 30_011, () => 30_011, () => true)!;
    finishRecipientSimulation(store, key, 'user', current, 'failure', 30_011, () => 30_011, () => true);
    finishRecipientSimulation(store, key, 'user', stale, 'success', 30_011, () => 30_011, () => true);
    const row = database.prepare('SELECT delivered, next_attempt_at FROM recipient_events').get();
    assert.equal(row?.delivered, 0);
    assert.equal(row?.next_attempt_at, 60_011);
  } finally { database.close(); }
});

test('completion fails closed on opt-out, changed settings or device, lost ownership and expired lease', () => {
  for (const scenario of ['optout', 'settings', 'device', 'ownership', 'lease', 'missing-verifier']) {
    const database = openDatabase(':memory:');
    try {
      const store = new Store(database);
      store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
        supportMode: 'public_page', staleAfterMs: 100_000, reservationTypes: ['general'], checkedAt: null });
      const settings = (vacancyAlerts: boolean) => ({ selections: [{ facilityId: 'test', types: ['general'] }],
        openAlerts: false, vacancyAlerts, rules: [] });
      store.saveSettings('user', settings(true), 1);
      store.saveDevice('user', 'phone', 'target', true, 1);
      const observation = (sequence: number, state: 'occupied' | 'available') => ({ status: 'success' as const,
        complete: true as const, facilityId: 'test', scope: 'day', sequence,
        slots: [{ id: 'court', state, startsAt: 1_800_000_000_000, endsAt: 1_800_003_600_000, reservationType: 'general' as const }] });
      recordObservation(store, 'test', 'day', 1, observation(1, 'occupied'), 99, 99);
      recordObservation(store, 'test', 'day', 2, observation(2, 'available'), 100, 100);
      const key = { facilityId: 'test', scope: 'day', sequence: 2, slotId: 'court' };
      materializeRecipients(store, key, 100, () => 100, () => true);
      const claim = claimRecipientSimulation(store, key, 'user', 100, () => 100, () => true)!;
      if (scenario === 'optout') store.saveSettings('user', settings(false), 101);
      if (scenario === 'settings') store.saveSettings('user', settings(true), 101);
      if (scenario === 'device') store.saveDevice('user', 'new-phone', 'new-target', true, 101);
      const time = scenario === 'lease' ? 30_100 : 101;
      const verify = scenario === 'missing-verifier' ? undefined : () => scenario !== 'ownership';
      finishRecipientSimulation(store, key, 'user', claim, 'success', time, () => time, verify);
      assert.equal(database.prepare('SELECT delivered FROM recipient_events').get()?.delivered, 0, scenario);
      if (scenario === 'lease') {
        const recovered = claimRecipientSimulation(store, key, 'user', time, () => time, () => true);
        assert.ok(recovered, 'expired claim can be recovered');
        finishRecipientSimulation(store, key, 'user', recovered, 'success', time, () => time, () => true);
        assert.equal(database.prepare('SELECT delivered FROM recipient_events').get()?.delivered, 1);
      }
    } finally { database.close(); }
  }
});

test('recreated identical device invalidates an old claim and re-opt-in cannot revive an old event', () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', staleAfterMs: 100_000, reservationTypes: ['general'], checkedAt: null });
    const settings = (enabled: boolean) => ({ selections: [{ facilityId: 'test', types: ['general'] }],
      openAlerts: false, vacancyAlerts: enabled, rules: [] });
    for (const uid of ['first', 'second']) {
      store.saveSettings(uid, settings(true), 1);
      store.saveDevice(uid, uid, `target-${uid}`, true, 1);
    }
    const observation = (sequence: number, state: 'occupied' | 'available') => ({ status: 'success' as const,
      complete: true as const, facilityId: 'test', scope: 'day', sequence,
      slots: [{ id: 'court', state, startsAt: 1_800_000_000_000, endsAt: 1_800_003_600_000, reservationType: 'general' as const }] });
    recordObservation(store, 'test', 'day', 1, observation(1, 'occupied'), 100, 100);
    recordObservation(store, 'test', 'day', 2, observation(2, 'available'), 101, 101);
    const key = { facilityId: 'test', scope: 'day', sequence: 2, slotId: 'court' };
    // Re-opt-in before materialization, even with the same timestamp, must not qualify.
    store.saveSettings('second', settings(false), 1);
    store.saveSettings('second', settings(true), 1);
    assert.equal(materializeRecipients(store, key, 101, () => 101, () => true), 1);
    const claim = claimRecipientSimulation(store, key, 'first', 101, () => 101, () => true)!;
    store.removeDevice('first', 'first');
    store.saveDevice('first', 'first', 'target-first', true, 1);
    finishRecipientSimulation(store, key, 'first', claim, 'success', 102, () => 102, () => true);
    assert.equal(database.prepare("SELECT delivered FROM recipient_events WHERE uid = 'first'").get()?.delivered, 0);
    store.saveSettings('first', settings(false), 1);
    store.saveSettings('first', settings(true), 1);
    assert.equal(claimRecipientSimulation(store, key, 'first', 30_101, () => 30_101, () => true), null);
    assert.equal(materializeRecipients(store, key, 101, () => 101, () => true), 0);
  } finally { database.close(); }
});

test('same-tick consent changes during collection do not materialize the old event', async () => {
  const database = openDatabase(':memory:');
  try {
    const store = new Store(database);
    store.saveFacility({ id: 'test', provider: 'fake', name: 'Test', reservationUrl: 'https://example.com/',
      supportMode: 'public_page', staleAfterMs: 100_000, reservationTypes: ['general'], checkedAt: null });
    const settings = (vacancyAlerts: boolean) => ({ selections: [{ facilityId: 'test', types: ['general'] }], openAlerts: false, vacancyAlerts, rules: [] });
    for (const uid of ['changed', 'unaffected']) {
      store.saveSettings(uid, settings(true), 1000);
      store.saveDevice(uid, uid, `target-${uid}`, true, 1000);
    }
    const result = (state: 'occupied' | 'available') => ({ status: 'success' as const, complete: true as const,
      slots: [{ id: 'court', state, startsAt: 1_800_000_000_000, endsAt: 1_800_003_600_000, reservationType: 'general' as const }] });
    await collect(store, 'test', 'day', async () => result('occupied'), () => 1000, () => 1000);
    let release!: () => void;
    const pending = collect(store, 'test', 'day', async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return result('available');
    }, () => 1000, () => 1000);
    store.saveSettings('changed', settings(false), 1000);
    store.saveSettings('changed', settings(true), 1000);
    release();
    assert.deepEqual((await pending).transitions, ['court']);
    const key = { facilityId: 'test', scope: 'day', sequence: 1, slotId: 'court' };
    assert.equal(materializeRecipients(store, key, 1000, () => 1000, () => true), 1);
    assert.deepEqual(database.prepare('SELECT uid FROM recipient_events').all().map((row) => row.uid), ['unaffected']);
    assert.equal(claimRecipientSimulation(store, key, 'changed', 1000, () => 1000, () => true), null);
    assert.ok(claimRecipientSimulation(store, key, 'unaffected', 1000, () => 1000, () => true));
  } finally { database.close(); }
});
