import { randomUUID } from 'node:crypto';
import { matchesVacancy } from './rule-matcher.ts';
import { snapshotFresh } from './snapshot-freshness.ts';
import { trustedTime } from './trusted-clock.ts';
import type { Store } from './store.ts';
import type { SlotState } from './observations.ts';

type EventKey = { facilityId: string; scope: string; sequence: number; slotId: string };
type Device = { installationId: string; pushTarget: string };
// An injected fake verifier is not proof of push-target ownership in production.
type FakeOwnership = (uid: string, device: Device) => boolean;

function eligible(store: Store, key: EventKey, uid: string, wall: number, reference?: () => number, verify?: FakeOwnership): boolean {
  const now = trustedTime(wall, reference);
  if (now === null || !snapshotFresh(store, key.facilityId, key.scope, wall, () => now)) return false;
  const facility = store.facilities().find((entry) => entry.id === key.facilityId);
  if (!facility || facility.supportMode === 'open_only') return false;
  const row = store.database.prepare(`SELECT m.*, o.expires_at, s.slots FROM transition_metadata m
    JOIN transition_outbox o USING (facility_id, scope, sequence, slot_id)
    JOIN observation_snapshots s USING (facility_id, scope)
    WHERE m.facility_id = ? AND m.scope = ? AND m.sequence = ? AND m.slot_id = ?`)
    .get(key.facilityId, key.scope, key.sequence, key.slotId);
  if (!row || typeof row.expires_at !== 'number' || row.expires_at <= now ||
      typeof row.starts_at !== 'number' || row.starts_at <= now ||
      (row.reservation_type !== 'general' && row.reservation_type !== 'resident') ||
      !facility.reservationTypes.includes(row.reservation_type)) return false;
  try {
    const slots: SlotState[] = JSON.parse(row.slots as string);
    if (!Array.isArray(slots)) return false;
    const current = slots.find((slot) => slot.id === key.slotId);
    if (!current || current.state !== 'available' || current.startsAt !== row.starts_at ||
        current.endsAt !== row.ends_at || current.reservationType !== row.reservation_type) return false;
    const device = store.device(uid);
    return !!device && !!verify && verify(uid, device) === true && matchesVacancy(store.settings(uid), key.facilityId, current);
  } catch { return false; }
}

// These functions simulate a recipient pipeline only; they do not send FCM.
export function materializeRecipients(store: Store, key: EventKey, wall: number, reference?: () => number, verify?: FakeOwnership): number {
  return store.transaction(() => {
    const now = trustedTime(wall, reference);
    if (now === null || !verify || !snapshotFresh(store, key.facilityId, key.scope, wall, () => now)) return 0;
    const metadata = store.database.prepare(`SELECT observed_at FROM transition_metadata
      WHERE facility_id = ? AND scope = ? AND sequence = ? AND slot_id = ?`)
      .get(key.facilityId, key.scope, key.sequence, key.slotId);
    if (!metadata) return 0;
    const marker = store.database.prepare(`INSERT OR IGNORE INTO recipient_materializations VALUES (?, ?, ?, ?)`)
      .run(key.facilityId, key.scope, key.sequence, key.slotId);
    if (Number(marker.changes) === 0) return 0;
    let count = 0;
    for (const row of store.database.prepare('SELECT uid, updated_at FROM account_settings').all()) {
      const uid = row.uid as string;
      if (typeof row.updated_at !== 'number' || row.updated_at > (metadata.observed_at as number) ||
          !eligible(store, key, uid, wall, () => now, verify)) continue;
      count += Number(store.database.prepare(`INSERT OR IGNORE INTO recipient_events
        (facility_id, scope, sequence, slot_id, uid, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(key.facilityId, key.scope, key.sequence, key.slotId, uid, now).changes);
    }
    return count;
  });
}

export async function simulateRecipient(store: Store, key: EventKey, uid: string, clock: () => number,
    fakeSender: (event: EventKey & { uid: string }) => Promise<void>, reference?: () => number, verify?: FakeOwnership): Promise<boolean> {
  const wall = clock();
  const token = randomUUID();
  const claimed = store.transaction(() => {
    const now = trustedTime(wall, reference);
    if (now === null || now > Number.MAX_SAFE_INTEGER - 30_000 || !eligible(store, key, uid, wall, () => now, verify)) return null;
    const updated = store.database.prepare(`UPDATE recipient_events SET lease_token = ?, lease_until = ?
      WHERE facility_id = ? AND scope = ? AND sequence = ? AND slot_id = ? AND uid = ? AND delivered = 0
      AND next_attempt_at <= ? AND (lease_until IS NULL OR lease_until <= ?)`)
      .run(token, now + 30_000, key.facilityId, key.scope, key.sequence, key.slotId, uid, now, now);
    return Number(updated.changes) === 1 ? now : null;
  });
  if (claimed === null) return false;
  let delivered = false;
  try { await fakeSender({ ...key, uid }); delivered = true; } catch { /* Fake retry only. */ }
  const finished = trustedTime(clock(), reference);
  if (finished === null || finished < claimed || finished > Number.MAX_SAFE_INTEGER - 30_000) return true;
  store.transaction(() => {
    store.database.prepare(`UPDATE recipient_events SET delivered = ?, next_attempt_at = ?, lease_token = NULL, lease_until = NULL
      WHERE facility_id = ? AND scope = ? AND sequence = ? AND slot_id = ? AND uid = ? AND lease_token = ?`)
      .run(delivered ? 1 : 0, finished + 30_000, key.facilityId, key.scope, key.sequence, key.slotId, uid, token);
  });
  return true;
}
