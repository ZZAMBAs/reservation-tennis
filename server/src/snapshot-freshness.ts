import type { Store } from './store.ts';
import { trustedTime } from './trusted-clock.ts';

// Offline predicate only; recipient and delivery validation remain separate work.
export function snapshotFresh(store: Store, facilityId: string, scope: string, wall: number, reference?: () => number): boolean {
  const now = trustedTime(wall, reference);
  if (now === null) return false;
  const facility = store.facilities().find((entry) => entry.id === facilityId);
  if (!facility || facility.supportMode === 'open_only' || !facility.staleAfterMs) return false;
  const row = store.database.prepare(`SELECT s.last_status, t.observed_at FROM observation_snapshots s
    LEFT JOIN snapshot_times t ON t.facility_id = s.facility_id AND t.scope = s.scope
    WHERE s.facility_id = ? AND s.scope = ?`).get(facilityId, scope);
  const observed = row?.observed_at;
  return row?.last_status === 'success' && typeof observed === 'number' && Number.isSafeInteger(observed) &&
    observed >= 0 && observed <= now && now - observed <= facility.staleAfterMs;
}
