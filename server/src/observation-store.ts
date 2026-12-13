import { newlyAvailable, validated } from './observations.ts';
import type { Observation } from './observations.ts';
import type { Store } from './store.ts';

// This is an offline persistence primitive. It does not poll providers or dispatch alerts.
export function recordObservation(store: Store, facilityId: string, scope: string, attempt: number, input: Observation, now = Date.now(), observedAt?: number) {
  if (typeof facilityId !== 'string' || !facilityId.trim() || facilityId !== facilityId.trim() || facilityId.length > 128 ||
      typeof scope !== 'string' || !scope.trim() || scope !== scope.trim() || scope.length > 128 ||
      !Number.isSafeInteger(attempt) || attempt < 0 || !Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - 300_000) throw new Error('invalid_observation_scope');
  return store.transaction(() => {
    const facility = store.facilities().find((entry) => entry.id === facilityId);
    if (!facility || facility.supportMode === 'open_only') throw new Error('collection_not_supported');
    const row = store.database.prepare('SELECT * FROM observation_snapshots WHERE facility_id = ? AND scope = ?')
      .get(facilityId, scope);
    const cleanup = (watermark: number) => store.database.prepare(`DELETE FROM observation_attempt_epochs
      WHERE facility_id = ? AND scope = ? AND attempt <= ?`).run(facilityId, scope, watermark);
    if (row && attempt <= (row.attempt_sequence as number)) {
      cleanup(row.attempt_sequence as number);
      return { status: 'ignored', transitions: [] as string[] };
    }
    const previousTime = store.database.prepare('SELECT observed_at FROM snapshot_times WHERE facility_id = ? AND scope = ?').get(facilityId, scope);
    const validTime = observedAt === undefined || (Number.isSafeInteger(observedAt) && observedAt >= 0 && observedAt <= now &&
      (previousTime === undefined || observedAt >= (previousTime.observed_at as number)));
    const valid = validTime && input?.status === 'success' && input.facilityId === facilityId && input.scope === scope && input.sequence === attempt && validated(input);
    if (!valid) {
      const status = input?.status === 'failed' ? 'failed' : 'incomplete';
      store.database.prepare(`INSERT INTO observation_snapshots VALUES (?, ?, -1, ?, '[]', ?)
        ON CONFLICT(facility_id, scope) DO UPDATE SET attempt_sequence = excluded.attempt_sequence, last_status = excluded.last_status`)
        .run(facilityId, scope, attempt, status);
      cleanup(attempt);
      return { status, transitions: [] as string[] };
    }
    if (input.status !== 'success') throw new Error('invalid_observation');
    const previousSequence = row?.sequence as number | undefined;
    const previous: Observation | null = row?.last_status === 'success' ? {
      status: 'success', complete: true, facilityId, scope,
      sequence: previousSequence!, slots: JSON.parse(row.slots as string),
    } : null;
    const transitions = newlyAvailable(previous, input);
    store.database.prepare(`INSERT INTO observation_snapshots VALUES (?, ?, ?, ?, ?, 'success')
      ON CONFLICT(facility_id, scope) DO UPDATE SET sequence = excluded.sequence,
        attempt_sequence = excluded.attempt_sequence, slots = excluded.slots, last_status = 'success'`)
      .run(facilityId, scope, input.sequence, attempt,
        JSON.stringify([...valid.values()]));
    if (observedAt === undefined) {
      store.database.prepare('DELETE FROM snapshot_times WHERE facility_id = ? AND scope = ?').run(facilityId, scope);
    } else {
      store.database.prepare(`INSERT INTO snapshot_times VALUES (?, ?, ?) ON CONFLICT(facility_id, scope)
        DO UPDATE SET observed_at = excluded.observed_at`).run(facilityId, scope, observedAt);
    }
    const enqueue = store.database.prepare('INSERT OR IGNORE INTO transition_outbox (facility_id, scope, sequence, slot_id, expires_at, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?)');
    const metadata = store.database.prepare(`INSERT OR IGNORE INTO transition_metadata
      (facility_id, scope, sequence, slot_id, observed_at, starts_at, ends_at, reservation_type, settings_epoch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT settings_epoch FROM observation_attempt_epochs
        WHERE facility_id = ? AND scope = ? AND attempt = ?))`);
    for (const id of transitions) {
      enqueue.run(facilityId, scope, attempt, id, now + 300_000, now);
      const slot = valid.get(id)!;
      if (previousTime !== undefined && observedAt !== undefined && slot.startsAt !== undefined && slot.endsAt !== undefined && slot.reservationType !== undefined) {
        metadata.run(facilityId, scope, attempt, id, observedAt, slot.startsAt, slot.endsAt, slot.reservationType, facilityId, scope, attempt);
      }
    }
    cleanup(attempt);
    return { status: 'success', transitions };
  });
}
