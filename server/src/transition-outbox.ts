import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';

type Transition = { facilityId: string; scope: string; sequence: number; slotId: string };

// Offline simulation only: this is not a notification delivery interface.
export async function simulateOutbox(store: Store, clock: () => number, fakeSender: (event: Transition) => Promise<void>) {
  const now = clock();
  if (!Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - 30_000) throw new Error('invalid_time');
  const token = randomUUID();
  const event = store.transaction(() => {
    const row = store.database.prepare(`SELECT * FROM transition_outbox WHERE delivered = 0 AND expires_at > ?
      AND next_attempt_at <= ? AND (lease_until IS NULL OR lease_until <= ?) ORDER BY next_attempt_at, facility_id, scope, sequence, slot_id LIMIT 1`)
      .get(now, now, now);
    if (!row) return null;
    store.database.prepare(`UPDATE transition_outbox SET lease_until = ?, lease_token = ?
      WHERE facility_id = ? AND scope = ? AND sequence = ? AND slot_id = ?`)
      .run(now + 30_000, token, row.facility_id as string, row.scope as string, row.sequence as number, row.slot_id as string);
    return { facilityId: row.facility_id as string, scope: row.scope as string,
      sequence: row.sequence as number, slotId: row.slot_id as string };
  });
  if (!event) return false;
  let delivered = false;
  try { await fakeSender(event); delivered = true; } catch { /* Retry while valid. */ }
  const completedAt = clock();
  if (!Number.isSafeInteger(completedAt) || completedAt < now || completedAt > Number.MAX_SAFE_INTEGER - 30_000) throw new Error('invalid_time');
  store.transaction(() => {
    store.database.prepare(`UPDATE transition_outbox SET delivered = ?, next_attempt_at = ?, lease_until = NULL, lease_token = NULL
      WHERE facility_id = ? AND scope = ? AND sequence = ? AND slot_id = ? AND lease_token = ?`)
      .run(delivered ? 1 : 0, completedAt + 30_000, event.facilityId, event.scope, event.sequence, event.slotId, token);
  });
  return true;
}
