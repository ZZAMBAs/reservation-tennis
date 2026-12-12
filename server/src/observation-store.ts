import { newlyAvailable, validated } from './observations.ts';
import type { Observation } from './observations.ts';
import type { Store } from './store.ts';

// This is an offline persistence primitive. It does not poll providers or dispatch alerts.
export function recordObservation(store: Store, facilityId: string, scope: string, input: Observation) {
  if (!facilityId.trim() || !scope.trim()) throw new Error('invalid_observation_scope');
  return store.transaction(() => {
    const facility = store.facilities().find((entry) => entry.id === facilityId);
    if (!facility || facility.supportMode === 'open_only') throw new Error('collection_not_supported');
    const row = store.database.prepare('SELECT * FROM observation_snapshots WHERE facility_id = ? AND scope = ?')
      .get(facilityId, scope);
    const valid = input?.status === 'success' && input.facilityId === facilityId && input.scope === scope && validated(input);
    if (!valid) {
      const status = input?.status === 'failed' ? 'failed' : 'incomplete';
      store.database.prepare(`INSERT INTO observation_snapshots VALUES (?, ?, -1, '[]', ?)
        ON CONFLICT(facility_id, scope) DO UPDATE SET last_status = excluded.last_status`)
        .run(facilityId, scope, status);
      return { status, transitions: [] as string[] };
    }
    if (input.status !== 'success') throw new Error('invalid_observation');
    const previousSequence = row?.sequence as number | undefined;
    if (previousSequence !== undefined && input.sequence <= previousSequence) {
      return { status: 'ignored', transitions: [] as string[] };
    }
    const previous: Observation | null = row?.last_status === 'success' ? {
      status: 'success', complete: true, facilityId, scope,
      sequence: previousSequence!, slots: JSON.parse(row.slots as string),
    } : null;
    const transitions = newlyAvailable(previous, input);
    store.database.prepare(`INSERT INTO observation_snapshots VALUES (?, ?, ?, ?, 'success')
      ON CONFLICT(facility_id, scope) DO UPDATE SET sequence = excluded.sequence,
        slots = excluded.slots, last_status = 'success'`)
      .run(facilityId, scope, input.sequence, JSON.stringify(input.slots));
    return { status: 'success', transitions };
  });
}
