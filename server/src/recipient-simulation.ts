import { createHash, randomUUID } from 'node:crypto';
import { matchesVacancy } from './rule-matcher.ts';
import { snapshotFresh } from './snapshot-freshness.ts';
import { trustedTime } from './trusted-clock.ts';
import type { Store } from './store.ts';
import type { SlotState } from './observations.ts';

type EventKey = { facilityId: string; scope: string; sequence: number; slotId: string };
type Device = { installationId: string; pushTarget: string };
// An injected fake verifier is not proof of push-target ownership in production.
type FakeOwnership = (uid: string, device: Device) => boolean;
type Claim = { token: string; claimedAt: number; stateHash: string };

function stateHash(store: Store, uid: string): string | null {
  const device = store.device(uid);
  const settings = store.database.prepare(`SELECT s.document, s.updated_at, r.settings_epoch, r.device_revision
    FROM account_settings s JOIN account_revisions r ON r.uid = s.uid WHERE s.uid = ?`).get(uid);
  if (!device || !settings) return null;
  return createHash('sha256').update(JSON.stringify([device.installationId, device.pushTarget,
    settings.document, settings.updated_at, settings.settings_epoch, settings.device_revision])).digest('hex');
}

function eligible(store: Store, key: EventKey, uid: string, wall: number, reference?: () => number, verify?: FakeOwnership): boolean {
  const now = trustedTime(wall, reference);
  if (now === null || !snapshotFresh(store, key.facilityId, key.scope, wall, () => now)) return false;
  const facility = store.facilities().find((entry) => entry.id === key.facilityId);
  if (!facility || facility.supportMode === 'open_only') return false;
  const row = store.database.prepare(`SELECT m.*, o.expires_at, s.slots, s.sequence AS current_sequence FROM transition_metadata m
    JOIN transition_outbox o USING (facility_id, scope, sequence, slot_id)
    JOIN observation_snapshots s USING (facility_id, scope)
    WHERE m.facility_id = ? AND m.scope = ? AND m.sequence = ? AND m.slot_id = ?`)
    .get(key.facilityId, key.scope, key.sequence, key.slotId);
  if (!row || row.current_sequence !== key.sequence || typeof row.expires_at !== 'number' || row.expires_at <= now ||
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
    const metadata = store.database.prepare(`SELECT observed_at, settings_epoch FROM transition_metadata
      WHERE facility_id = ? AND scope = ? AND sequence = ? AND slot_id = ?`)
      .get(key.facilityId, key.scope, key.sequence, key.slotId);
    if (!metadata || typeof metadata.settings_epoch !== 'number') return 0;
    store.database.prepare(`INSERT OR IGNORE INTO recipient_materializations VALUES (?, ?, ?, ?)`)
      .run(key.facilityId, key.scope, key.sequence, key.slotId);
    // Revisit denied accounts while INSERT OR IGNORE keeps existing recipients unique.
    let count = 0;
    for (const row of store.database.prepare(`SELECT s.uid, s.updated_at, r.settings_epoch FROM account_settings s
      JOIN account_revisions r ON r.uid = s.uid`).all()) {
      const uid = row.uid as string;
      if (typeof row.updated_at !== 'number' || row.updated_at > (metadata.observed_at as number) ||
          typeof row.settings_epoch !== 'number' || row.settings_epoch > metadata.settings_epoch ||
          !eligible(store, key, uid, wall, () => now, verify)) continue;
      count += Number(store.database.prepare(`INSERT OR IGNORE INTO recipient_events
        (facility_id, scope, sequence, slot_id, uid, next_attempt_at, settings_revision) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(key.facilityId, key.scope, key.sequence, key.slotId, uid, now, row.settings_epoch).changes);
    }
    return count;
  });
}

export function claimRecipientSimulation(store: Store, key: EventKey, uid: string, wall: number,
    reference?: () => number, verify?: FakeOwnership): Claim | null {
  const token = randomUUID();
  const claimed = store.transaction(() => {
    const now = trustedTime(wall, reference);
    if (now === null || now > Number.MAX_SAFE_INTEGER - 30_000 || !eligible(store, key, uid, wall, () => now, verify)) return null;
    const updated = store.database.prepare(`UPDATE recipient_events SET lease_token = ?, lease_until = ?
      WHERE facility_id = ? AND scope = ? AND sequence = ? AND slot_id = ? AND uid = ? AND delivered = 0
      AND next_attempt_at <= ? AND (lease_until IS NULL OR lease_until <= ?)
      AND settings_revision = (SELECT settings_epoch FROM account_revisions WHERE uid = ?)`)
      .run(token, now + 30_000, key.facilityId, key.scope, key.sequence, key.slotId, uid, now, now, uid);
    const hash = stateHash(store, uid);
    return Number(updated.changes) === 1 && hash ? { token, claimedAt: now, stateHash: hash } : null;
  });
  return claimed;
}

// Records only a synthetic outcome; this module accepts no sender callback or push target.
export function finishRecipientSimulation(store: Store, key: EventKey, uid: string,
    claim: Claim, outcome: 'success' | 'failure', wall: number, reference?: () => number, verify?: FakeOwnership): void {
  const finished = trustedTime(wall, reference);
  if (finished === null || finished < claim.claimedAt || finished > Number.MAX_SAFE_INTEGER - 30_000 ||
      (outcome !== 'success' && outcome !== 'failure')) return;
  store.transaction(() => {
    if (!eligible(store, key, uid, wall, () => finished, verify) || stateHash(store, uid) !== claim.stateHash) return;
    store.database.prepare(`UPDATE recipient_events SET delivered = ?, next_attempt_at = ?, lease_token = NULL, lease_until = NULL
      WHERE facility_id = ? AND scope = ? AND sequence = ? AND slot_id = ? AND uid = ? AND lease_token = ? AND lease_until > ?
      AND settings_revision = (SELECT settings_epoch FROM account_revisions WHERE uid = ?)
      AND EXISTS (SELECT 1 FROM observation_snapshots s WHERE s.facility_id = recipient_events.facility_id
        AND s.scope = recipient_events.scope AND s.sequence = recipient_events.sequence AND s.last_status = 'success')
      AND EXISTS (SELECT 1 FROM transition_outbox o WHERE o.facility_id = recipient_events.facility_id
        AND o.scope = recipient_events.scope AND o.sequence = recipient_events.sequence
        AND o.slot_id = recipient_events.slot_id AND o.expires_at > ?)`)
      .run(outcome === 'success' ? 1 : 0, finished + 30_000, key.facilityId, key.scope, key.sequence, key.slotId, uid, claim.token, finished, uid, finished);
  });
}
