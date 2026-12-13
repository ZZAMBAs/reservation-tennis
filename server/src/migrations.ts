import type { DatabaseSync } from 'node:sqlite';

// Append new migrations. Applied versions must keep their original SQL.
export const migrations: readonly string[] = [
  `
    CREATE TABLE accounts (
      uid TEXT PRIMARY KEY NOT NULL,
      created_at INTEGER NOT NULL CHECK (created_at >= 0)
    ) STRICT;

    CREATE TABLE account_settings (
      uid TEXT PRIMARY KEY NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
      document TEXT NOT NULL CHECK (json_valid(document) AND json_type(document) = 'object'),
      updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
    ) STRICT;

    CREATE TABLE devices (
      uid TEXT PRIMARY KEY NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
      installation_id TEXT NOT NULL UNIQUE,
      push_target TEXT NOT NULL UNIQUE,
      updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
    ) STRICT;
  `,
  `
    CREATE TABLE facilities (
      id TEXT PRIMARY KEY NOT NULL,
      provider TEXT NOT NULL,
      name TEXT NOT NULL,
      reservation_url TEXT NOT NULL,
      support_mode TEXT NOT NULL DEFAULT 'open_only'
        CHECK (support_mode IN ('open_only', 'official_api', 'public_page')),
      reservation_types TEXT NOT NULL
        CHECK (json_valid(reservation_types) AND json_type(reservation_types) = 'array'),
      checked_at INTEGER CHECK (checked_at >= 0)
    ) STRICT;

    CREATE TABLE opening_schedules (
      id TEXT PRIMARY KEY NOT NULL,
      facility_id TEXT NOT NULL REFERENCES facilities(id),
      reservation_type TEXT NOT NULL CHECK (reservation_type IN ('general', 'resident')),
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL CHECK (period_start <= period_end),
      opens_at INTEGER NOT NULL CHECK (opens_at >= 0),
      source_url TEXT NOT NULL,
      confirmed_at INTEGER NOT NULL CHECK (confirmed_at >= 0),
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
      cancelled INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0, 1))
    ) STRICT;

    CREATE INDEX opening_schedules_by_facility_and_time ON opening_schedules(facility_id, opens_at);
  `,
  `
    ALTER TABLE facilities ADD COLUMN stale_after_ms INTEGER CHECK (stale_after_ms > 0);
    CREATE TABLE facility_checks (
      facility_id TEXT PRIMARY KEY NOT NULL REFERENCES facilities(id),
      last_success_at INTEGER,
      last_attempt_at INTEGER NOT NULL,
      error TEXT
    ) STRICT;
    CREATE TABLE slots (
      id TEXT PRIMARY KEY NOT NULL,
      facility_id TEXT NOT NULL REFERENCES facilities(id),
      court TEXT NOT NULL,
      reservation_type TEXT NOT NULL CHECK (reservation_type IN ('general', 'resident')),
      starts_at INTEGER NOT NULL,
      ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
      available INTEGER NOT NULL CHECK (available IN (0, 1)),
      observed_at INTEGER NOT NULL,
      price INTEGER CHECK (price >= 0),
      restriction TEXT,
      reservation_url TEXT
    ) STRICT;
    CREATE INDEX slots_by_facility_and_time ON slots(facility_id, starts_at, id);
  `,
  `CREATE TABLE device_credentials (
    uid TEXT PRIMARY KEY NOT NULL REFERENCES devices(uid) ON DELETE CASCADE,
    secret_hash TEXT NOT NULL
  ) STRICT;`,
  `CREATE TABLE observation_snapshots (
    facility_id TEXT NOT NULL REFERENCES facilities(id),
    scope TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    attempt_sequence INTEGER NOT NULL,
    slots TEXT NOT NULL CHECK (json_valid(slots)),
    last_status TEXT NOT NULL CHECK (last_status IN ('success', 'failed', 'incomplete')),
    PRIMARY KEY (facility_id, scope)
  ) STRICT;`,
  `CREATE TABLE observation_attempts (
    facility_id TEXT NOT NULL REFERENCES facilities(id),
    scope TEXT NOT NULL,
    last_allocated INTEGER NOT NULL CHECK(last_allocated >= 0),
    PRIMARY KEY(facility_id, scope)
  ) STRICT;`,
  `CREATE TABLE transition_outbox (
    facility_id TEXT NOT NULL REFERENCES facilities(id),
    scope TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    slot_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    next_attempt_at INTEGER NOT NULL,
    lease_until INTEGER,
    lease_token TEXT,
    delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0, 1)),
    PRIMARY KEY(facility_id, scope, sequence, slot_id)
  ) STRICT;`,
  `CREATE TABLE snapshot_times (
    facility_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    observed_at INTEGER NOT NULL CHECK(observed_at >= 0),
    PRIMARY KEY(facility_id, scope),
    FOREIGN KEY(facility_id, scope) REFERENCES observation_snapshots(facility_id, scope) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE transition_metadata (
    facility_id TEXT NOT NULL, scope TEXT NOT NULL, sequence INTEGER NOT NULL, slot_id TEXT NOT NULL,
    observed_at INTEGER NOT NULL CHECK(observed_at >= 0), starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL CHECK(ends_at > starts_at),
    reservation_type TEXT NOT NULL CHECK(reservation_type IN ('general', 'resident')),
    PRIMARY KEY(facility_id, scope, sequence, slot_id),
    FOREIGN KEY(facility_id, scope, sequence, slot_id)
      REFERENCES transition_outbox(facility_id, scope, sequence, slot_id) ON DELETE CASCADE
  ) STRICT;
  CREATE TRIGGER transition_metadata_immutable BEFORE UPDATE ON transition_metadata
    BEGIN SELECT RAISE(ABORT, 'immutable transition metadata'); END;`,
  `CREATE TABLE settings_change_clock (id INTEGER PRIMARY KEY CHECK(id = 1), value INTEGER NOT NULL CHECK(value >= 0)) STRICT;
  INSERT INTO settings_change_clock VALUES (1, 0);
  CREATE TABLE observation_attempt_epochs (
    facility_id TEXT NOT NULL REFERENCES facilities(id), scope TEXT NOT NULL, attempt INTEGER NOT NULL,
    settings_epoch INTEGER NOT NULL, PRIMARY KEY(facility_id, scope, attempt)
  ) STRICT;
  CREATE TABLE account_revisions (
    uid TEXT PRIMARY KEY NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
    settings_epoch INTEGER NOT NULL DEFAULT 0, device_revision INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  INSERT INTO account_revisions(uid) SELECT uid FROM accounts;
  CREATE TRIGGER revision_account_insert AFTER INSERT ON accounts BEGIN
    INSERT INTO account_revisions(uid) VALUES (NEW.uid);
  END;
  CREATE TRIGGER revision_settings_insert AFTER INSERT ON account_settings BEGIN
    UPDATE settings_change_clock SET value = value + 1 WHERE id = 1;
    UPDATE account_revisions SET settings_epoch = (SELECT value FROM settings_change_clock WHERE id = 1) WHERE uid = NEW.uid;
  END;
  CREATE TRIGGER revision_settings_update AFTER UPDATE ON account_settings BEGIN
    UPDATE settings_change_clock SET value = value + 1 WHERE id = 1;
    UPDATE account_revisions SET settings_epoch = (SELECT value FROM settings_change_clock WHERE id = 1) WHERE uid = NEW.uid;
  END;
  CREATE TRIGGER revision_settings_delete AFTER DELETE ON account_settings BEGIN
    UPDATE settings_change_clock SET value = value + 1 WHERE id = 1;
    UPDATE account_revisions SET settings_epoch = (SELECT value FROM settings_change_clock WHERE id = 1) WHERE uid = OLD.uid;
  END;
  CREATE TRIGGER revision_device_insert AFTER INSERT ON devices BEGIN
    UPDATE account_revisions SET device_revision = device_revision + 1 WHERE uid = NEW.uid;
  END;
  CREATE TRIGGER revision_device_update AFTER UPDATE ON devices BEGIN
    UPDATE account_revisions SET device_revision = device_revision + 1 WHERE uid = NEW.uid;
  END;
  CREATE TRIGGER revision_device_delete AFTER DELETE ON devices BEGIN
    UPDATE account_revisions SET device_revision = device_revision + 1 WHERE uid = OLD.uid;
  END;
  ALTER TABLE transition_metadata ADD COLUMN settings_epoch INTEGER;
  CREATE TABLE recipient_materializations (
    facility_id TEXT NOT NULL, scope TEXT NOT NULL, sequence INTEGER NOT NULL, slot_id TEXT NOT NULL,
    PRIMARY KEY(facility_id, scope, sequence, slot_id),
    FOREIGN KEY(facility_id, scope, sequence, slot_id)
      REFERENCES transition_metadata(facility_id, scope, sequence, slot_id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE recipient_events (
    facility_id TEXT NOT NULL, scope TEXT NOT NULL, sequence INTEGER NOT NULL, slot_id TEXT NOT NULL,
    uid TEXT NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
    delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0, 1)),
    next_attempt_at INTEGER NOT NULL, lease_until INTEGER, lease_token TEXT, settings_revision INTEGER NOT NULL,
    PRIMARY KEY(facility_id, scope, sequence, slot_id, uid),
    FOREIGN KEY(facility_id, scope, sequence, slot_id)
      REFERENCES transition_metadata(facility_id, scope, sequence, slot_id) ON DELETE CASCADE
  ) STRICT;`,
];

export function migrate(database: DatabaseSync, steps: readonly string[] = migrations): void {
  database.exec('BEGIN IMMEDIATE');
  try {
    const current = Number(database.prepare('PRAGMA user_version').get()!.user_version);
    if (current > steps.length) {
      throw new Error(`Database schema ${current} is newer than supported schema ${steps.length}`);
    }
    for (let index = current; index < steps.length; index++) {
      database.exec(steps[index]);
      database.exec(`PRAGMA user_version = ${index + 1}`);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
