import { recordObservation } from './observation-store.ts';
import type { Observation } from './observations.ts';
import type { Store } from './store.ts';
import { trustedTime } from './trusted-clock.ts';

type ProviderResult = { status: 'success'; complete: true; slots: Extract<Observation, { status: 'success' }>['slots'] }
  | { status: 'failed' | 'incomplete' };
export type Provider = (facilityId: string, scope: string) => Promise<ProviderResult>;

export function allocateAttempt(store: Store, facilityId: string, scope: string): number {
  if (typeof facilityId !== 'string' || !facilityId.trim() || facilityId !== facilityId.trim() || facilityId.length > 128 ||
      typeof scope !== 'string' || !scope.trim() || scope !== scope.trim() || scope.length > 128) throw new Error('invalid_observation_scope');
  return store.transaction(() => {
    const facility = store.facilities().find((entry) => entry.id === facilityId);
    if (!facility || facility.supportMode === 'open_only') throw new Error('collection_not_supported');
    const row = store.database.prepare('SELECT last_allocated FROM observation_attempts WHERE facility_id = ? AND scope = ?')
      .get(facilityId, scope);
    const snapshot = store.database.prepare('SELECT attempt_sequence FROM observation_snapshots WHERE facility_id = ? AND scope = ?')
      .get(facilityId, scope);
    const last = Math.max((row?.last_allocated as number | undefined) ?? -1, (snapshot?.attempt_sequence as number | undefined) ?? -1);
    if (!Number.isSafeInteger(last) || last >= Number.MAX_SAFE_INTEGER) throw new Error('attempt_sequence_exhausted');
    const attempt = last + 1;
    store.database.prepare(`INSERT INTO observation_attempts VALUES (?, ?, ?)
      ON CONFLICT(facility_id, scope) DO UPDATE SET last_allocated = excluded.last_allocated`)
      .run(facilityId, scope, attempt);
    store.database.prepare(`INSERT INTO observation_attempt_epochs
      SELECT ?, ?, ?, value FROM settings_change_clock WHERE id = 1`).run(facilityId, scope, attempt);
    return attempt;
  });
}

export async function collect(store: Store, facilityId: string, scope: string, provider: Provider, clock = Date.now, reference?: () => number) {
  const attempt = allocateAttempt(store, facilityId, scope);
  const startedAt = clock();
  const trustedStart = trustedTime(startedAt, reference);
  let result: ProviderResult;
  try { result = await provider(facilityId, scope); }
  catch { result = { status: 'failed' }; }
  const observation = result?.status === 'success'
    ? { ...result, facilityId, scope, sequence: attempt } as Observation
    : result as Observation;
  const finishedAt = clock();
  const trustedEnd = trustedTime(finishedAt, reference);
  if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(finishedAt) || startedAt < 0 ||
      finishedAt < startedAt || finishedAt > Number.MAX_SAFE_INTEGER - 300_000) {
    // No timestamp from an anomalous clock may make a snapshot look fresh.
    const fallback = Number.isSafeInteger(finishedAt) && finishedAt >= 0 && finishedAt <= Number.MAX_SAFE_INTEGER - 300_000 ? finishedAt : 0;
    return recordObservation(store, facilityId, scope, attempt, { status: 'incomplete' }, fallback);
  }
  if (reference && (trustedStart === null || trustedEnd === null || trustedEnd < trustedStart)) {
    return recordObservation(store, facilityId, scope, attempt, { status: 'incomplete' }, finishedAt);
  }
  // Without an independent reference, preserve only the untimed legacy snapshot.
  return recordObservation(store, facilityId, scope, attempt, observation,
    trustedEnd ?? finishedAt, trustedStart ?? undefined);
}
