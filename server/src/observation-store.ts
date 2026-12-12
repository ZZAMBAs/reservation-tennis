import { newlyAvailable, validated } from './observations.ts';
import type { Observation } from './observations.ts';
import type { Store } from './store.ts';

// This is an offline persistence primitive. It does not poll providers or dispatch alerts.
export function recordObservation(store: Store, facilityId: string, scope: string, attempt: number, input: Observation, now = Date.now()) {
  if (typeof facilityId !== 'string' || !facilityId.trim() || facilityId !== facilityId.trim() || facilityId.length > 128 ||
      typeof scope !== 'string' || !scope.trim() || scope !== scope.trim() || scope.length > 128 ||
      !Number.isSafeInteger(attempt) || attempt < 0 || !Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - 300_000) throw new Error('invalid_observation_scope');
  return store.transaction(() => {
    const facility = store.facilities().find((entry) => entry.id === facilityId);
    if (!facility || facility.supportMode === 'open_only') throw new Error('collection_not_supported');
    const row = store.database.prepare('SELECT * FROM observation_snapshots WHERE facility_id = ? AND scope = ?')
      .get(facilityId, scope);
    if (row && attempt <= (row.attempt_sequence as number)) return { status: 'ignored', transitions: [] as string[] };
    const valid = input?.status === 'success' && input.facilityId === facilityId && input.scope === scope && input.sequence === attempt && validated(input);
    if (!valid) {
      const status = input?.status === 'failed' ? 'failed' : 'incomplete';
      store.database.prepare(`INSERT INTO observation_snapshots VALUES (?, ?, -1, ?, '[]', ?)
        ON CONFLICT(facility_id, scope) DO UPDATE SET attempt_sequence = excluded.attempt_sequence, last_status = excluded.last_status`)
        .run(facilityId, scope, attempt, status);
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
        JSON.stringify([...valid].map(([id, state]) => ({ id, state }))));
    const enqueue = store.database.prepare('INSERT OR IGNORE INTO transition_outbox (facility_id, scope, sequence, slot_id, expires_at, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?)');
    for (const id of transitions) enqueue.run(facilityId, scope, attempt, id, now + 300_000, now);
    return { status: 'success', transitions };
  });
}
