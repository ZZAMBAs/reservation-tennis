export type SlotState = { id: string; state: 'occupied' | 'available';
  startsAt?: number; endsAt?: number; reservationType?: 'general' | 'resident' };
export type Observation =
  | { status: 'success'; complete: true; facilityId: string; scope: string; sequence: number; slots: readonly SlotState[] }
  | { status: 'failed' | 'incomplete' };

// Completeness, identity stability and sequence assignment must be verified by the caller.
// Preserve raw entries until validation: a Map would silently discard duplicate IDs.
export function validated(observation: Observation): Map<string, SlotState> | null {
  if (observation.status !== 'success' || observation.complete !== true ||
      typeof observation.facilityId !== 'string' || !observation.facilityId.trim() || observation.facilityId.length > 128 ||
      typeof observation.scope !== 'string' || !observation.scope.trim() || observation.scope.length > 128 ||
      !Number.isSafeInteger(observation.sequence) || observation.sequence < 0 || !Array.isArray(observation.slots) || observation.slots.length > 10000) return null;
  const slots = new Map<string, SlotState>();
  for (const slot of observation.slots) {
    if (!slot || typeof slot.id !== 'string' || !slot.id.trim() || slot.id !== slot.id.trim() || slot.id.length > 256 || slots.has(slot.id) ||
        (slot.state !== 'occupied' && slot.state !== 'available')) return null;
    const metadata = slot.startsAt !== undefined || slot.endsAt !== undefined || slot.reservationType !== undefined;
    if (metadata && (!Number.isSafeInteger(slot.startsAt) || !Number.isSafeInteger(slot.endsAt) ||
        slot.startsAt! < 0 || slot.endsAt! <= slot.startsAt! || slot.endsAt! > 253402268399999 ||
        (slot.reservationType !== 'general' && slot.reservationType !== 'resident'))) return null;
    slots.set(slot.id, metadata ? { id: slot.id, state: slot.state, startsAt: slot.startsAt,
      endsAt: slot.endsAt, reservationType: slot.reservationType } : { id: slot.id, state: slot.state });
  }
  return slots;
}

export function newlyAvailable(previous: Observation | null, current: Observation): string[] {
  if (!previous || !current || previous.status !== 'success' || current.status !== 'success') return [];
  const before = validated(previous);
  const after = validated(current);
  if (!before || !after || previous.facilityId !== current.facilityId || previous.scope !== current.scope ||
      current.sequence !== previous.sequence + 1 || before.size !== after.size ||
      [...before].some(([id, old]) => {
        const current = after.get(id);
        return !current || current.startsAt !== old.startsAt || current.endsAt !== old.endsAt ||
          current.reservationType !== old.reservationType;
      })) return [];
  return [...after].filter(([id, slot]) => {
    const old = before.get(id)!;
    return slot.state === 'available' && old.state === 'occupied';
  }).map(([id]) => id);
}
