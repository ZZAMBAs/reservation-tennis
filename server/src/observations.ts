// An observation contains only explicitly reported slot states. Missing keys are unknown.
export type Observation =
  | { status: 'success'; slots: ReadonlyMap<string, 'occupied' | 'available'> }
  | { status: 'failed' };

// Callers must use stable, facility-scoped slot IDs and compare consecutive observations.
// No result is inferred across a failed, initial, or incomplete observation.
export function newlyAvailable(previous: Observation | null, current: Observation): string[] {
  if (previous?.status !== 'success' || current.status !== 'success') return [];
  const result: string[] = [];
  for (const [id, state] of current.slots) {
    if (state === 'available' && previous.slots.get(id) === 'occupied') result.push(id);
  }
  return result;
}
