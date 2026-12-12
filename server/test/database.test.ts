import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openDatabase } from '../src/database.ts';
import { migrate, migrations } from '../src/migrations.ts';
import { Store } from '../src/store.ts';

test('continuity migration retains accounts and fails closed for legacy transition metadata', () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys = ON');
    migrate(database, migrations.slice(0, -1));
    database.prepare('INSERT INTO accounts VALUES (?, ?)').run('user', 1);
    database.prepare('INSERT INTO account_settings VALUES (?, ?, ?)').run('user', '{}', 1);
    database.prepare(`INSERT INTO facilities (id, provider, name, reservation_url, reservation_types)
      VALUES ('test', 'fake', 'Test', 'https://example.com/', '["general"]')`).run();
    database.prepare(`INSERT INTO transition_outbox (facility_id, scope, sequence, slot_id, expires_at, next_attempt_at)
      VALUES ('test', 'day', 1, 'court', 100, 1)`).run();
    database.prepare(`INSERT INTO transition_metadata VALUES ('test', 'day', 1, 'court', 1, 10, 20, 'general')`).run();
    migrate(database);
    assert.equal(database.prepare('SELECT settings_epoch FROM transition_metadata').get()?.settings_epoch, null);
    assert.equal(database.prepare('SELECT settings_epoch FROM account_revisions WHERE uid = ?').get('user')?.settings_epoch, 0);
    database.prepare('UPDATE account_settings SET document = ? WHERE uid = ?').run('{}', 'user');
    assert.equal(database.prepare('SELECT settings_epoch FROM account_revisions WHERE uid = ?').get('user')?.settings_epoch, 1);
    assert.equal(database.prepare('PRAGMA foreign_key_check').all().length, 0);
  } finally { database.close(); }
});

test('snapshot migration follows device credentials for both older schema versions', () => {
  for (const version of [3, 4]) {
    const database = new DatabaseSync(':memory:');
    try {
      database.exec('PRAGMA foreign_keys = ON');
      migrate(database, migrations.slice(0, version));
      database.prepare('INSERT INTO accounts VALUES (?, ?)').run('owner', 1);
      database.prepare('INSERT INTO devices VALUES (?, ?, ?, ?)').run('owner', 'phone', 'target', 1);
      if (version === 4) database.prepare('INSERT INTO device_credentials VALUES (?, ?)').run('owner', 'verifier');
      migrate(database);
      assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, migrations.length);
      assert.equal(database.prepare('SELECT installation_id FROM devices').get()?.installation_id, 'phone');
      assert.equal(database.prepare('SELECT secret_hash FROM device_credentials').get()?.secret_hash, version === 4 ? 'verifier' : undefined);
      assert.equal(database.prepare("SELECT name FROM sqlite_schema WHERE name = 'observation_snapshots'").get()?.name, 'observation_snapshots');
    } finally { database.close(); }
  }
});

test('legacy device survives upgrade and requires owner release before transfer', () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys = ON');
    migrate(database, migrations.slice(0, -1));
    database.prepare('INSERT INTO accounts VALUES (?, ?)').run('owner', 1);
    database.prepare('INSERT INTO devices VALUES (?, ?, ?, ?)').run('owner', 'legacy', 'target', 1);
    migrate(database);
    const store = new Store(database);
    assert.equal(store.saveDevice('other', 'legacy', 'target', true, 2, 'A'.repeat(43)), false);
    assert.equal(store.device('owner')?.installationId, 'legacy');
    store.removeDevice('owner', 'legacy');
    assert.equal(store.saveDevice('other', 'legacy', 'target', true, 3, 'A'.repeat(43)), true);
  } finally { database.close(); }
});

test('new databases and existing version-zero databases migrate without losing data', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tennis-migrations-'));
  const path = join(directory, 'database.sqlite');
  try {
    const baseline = new DatabaseSync(path);
    baseline.exec("CREATE TABLE original (value TEXT); INSERT INTO original VALUES ('retained')");
    baseline.close();

    const database = openDatabase(path);
    try {
      assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, migrations.length);
      assert.equal(database.prepare('SELECT value FROM original').get()?.value, 'retained');
      database.prepare('INSERT INTO accounts VALUES (?, ?)').run('first', 1);
      database.prepare('INSERT INTO account_settings VALUES (?, ?, ?)').run('first', '{"openAlerts":true}', 1);
    } finally { database.close(); }

    const reopened = openDatabase(path);
    try {
      assert.equal(reopened.prepare('PRAGMA user_version').get()?.user_version, migrations.length);
      assert.equal(reopened.prepare('SELECT document FROM account_settings WHERE uid = ?').get('first')?.document,
        '{"openAlerts":true}');
      assert.equal(reopened.prepare('PRAGMA quick_check').get()?.quick_check, 'ok');
    } finally { reopened.close(); }

    const fresh = openDatabase(':memory:');
    try { assert.equal(fresh.prepare('PRAGMA user_version').get()?.user_version, migrations.length); }
    finally { fresh.close(); }
  } finally {
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  }
});

test('failed migrations roll back both schema edits and version changes', () => {
  const database = new DatabaseSync(':memory:');
  try {
    assert.throws(() => migrate(database, ['CREATE TABLE first (id TEXT);', 'CREATE TABLE invalid syntax;']));
    assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, 0);
    assert.equal(database.prepare("SELECT name FROM sqlite_schema WHERE name = 'first'").get(), undefined);
    migrate(database);
    assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, migrations.length);
  } finally { database.close(); }
});

test('older code refuses a future schema version without changing its contents', () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec(`CREATE TABLE future (id TEXT); PRAGMA user_version = ${migrations.length + 1}`);
    assert.throws(() => migrate(database), /newer than supported/);
    assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, migrations.length + 1);
    assert.equal(database.prepare("SELECT name FROM sqlite_schema WHERE name = 'future'").get()?.name, 'future');
    assert.equal(database.prepare('PRAGMA quick_check').get()?.quick_check, 'ok');
  } finally { database.close(); }
});

test('settings require an account and deleting an account removes its settings and device', () => {
  const database = openDatabase(':memory:');
  try {
    const settings = database.prepare('INSERT INTO account_settings VALUES (?, ?, ?)');
    assert.throws(() => settings.run('unknown', '{}', 1), /FOREIGN KEY/);
    database.prepare('INSERT INTO accounts VALUES (?, ?)').run('first', 1);
    database.prepare('INSERT INTO accounts VALUES (?, ?)').run('second', 2);
    settings.run('first', '{"openAlerts":true}', 1);
    settings.run('second', '{"openAlerts":false}', 2);
    const device = database.prepare('INSERT INTO devices VALUES (?, ?, ?, ?)');
    device.run('first', 'installation-first', 'target-first', 1);
    assert.throws(() => device.run('first', 'other-installation', 'target-second', 2), /UNIQUE/);
    assert.throws(() => device.run('second', 'installation-first', 'target-other', 2), /UNIQUE/);
    assert.throws(() => database.prepare('UPDATE account_settings SET document = ? WHERE uid = ?').run('[]', 'first'), /CHECK/);
    database.prepare('DELETE FROM accounts WHERE uid = ?').run('first');
    assert.equal(database.prepare('SELECT uid FROM account_settings WHERE uid = ?').get('first'), undefined);
    assert.equal(database.prepare('SELECT uid FROM devices WHERE uid = ?').get('first'), undefined);
    assert.equal(database.prepare('SELECT document FROM account_settings WHERE uid = ?').get('second')?.document,
      '{"openAlerts":false}');
  } finally { database.close(); }
});

test('catalog migration upgrades version one and keeps account settings intact', () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys = ON');
    migrate(database, migrations.slice(0, 1));
    database.prepare('INSERT INTO accounts VALUES (?, ?)').run('first', 1);
    database.prepare('INSERT INTO account_settings VALUES (?, ?, ?)').run('first', '{}', 1);
    migrate(database);
    assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, migrations.length);
    assert.equal(database.prepare('SELECT document FROM account_settings WHERE uid = ?').get('first')?.document, '{}');

    const schedule = database.prepare(`INSERT INTO opening_schedules
      (id, facility_id, reservation_type, period_start, period_end, opens_at, source_url, confirmed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const valid = ['opening-first', 'facility-first', 'general', '2026-12-01', '2026-12-31', 1000, 'https://example.com/notice', 1] as const;
    assert.throws(() => schedule.run(...valid), /FOREIGN KEY/);
    database.prepare(`INSERT INTO facilities (id, provider, name, reservation_url, reservation_types)
      VALUES (?, ?, ?, ?, ?)`).run('facility-first', 'provider-first', '테스트 시설', 'https://example.com/', '["general"]');
    schedule.run(...valid);
    assert.equal(database.prepare('SELECT support_mode FROM facilities').get()?.support_mode, 'open_only');
    database.prepare('UPDATE opening_schedules SET cancelled = ?, revision = revision + 1 WHERE id = ?')
      .run(1, 'opening-first');
    assert.equal(database.prepare('SELECT revision FROM opening_schedules').get()?.revision, 2);
    assert.throws(() => database.prepare('DELETE FROM facilities WHERE id = ?').run('facility-first'), /FOREIGN KEY/);
    assert.throws(() => database.prepare('UPDATE opening_schedules SET cancelled = 2').run(), /CHECK/);
    assert.throws(() => database.prepare('UPDATE opening_schedules SET period_end = ?').run('2026-11-01'), /CHECK/);
    assert.equal(database.prepare('PRAGMA foreign_key_check').all().length, 0);
  } finally { database.close(); }
});
