import assert from 'node:assert/strict';
import test from 'node:test';
import { newlyAvailable } from '../src/observations.ts';
import type { Observation } from '../src/observations.ts';

type Success = Extract<Observation, { status: 'success' }>;
const snapshot = (sequence: number, slots: Success['slots']): Success =>
  ({ status: 'success', complete: true, facilityId: 'facility', scope: 'date-and-type', sequence, slots });
const occupied = snapshot(1, [{ id: 'court-1-10', state: 'occupied' }, { id: 'court-8-10', state: 'occupied' }]);
const available = snapshot(2, [{ id: 'court-1-10', state: 'available' }, { id: 'court-8-10', state: 'occupied' }]);

test('only a known occupied to available transition in complete consecutive snapshots is returned', () => {
  assert.deepEqual(newlyAvailable(occupied, available), ['court-1-10']);
  assert.deepEqual(newlyAvailable(available, { ...available, sequence: 3 }), []);
  assert.deepEqual(newlyAvailable(null, available), []);
  assert.deepEqual(newlyAvailable(occupied, { status: 'failed' }), []);
  assert.deepEqual(newlyAvailable({ status: 'failed' }, available), []);
  assert.deepEqual(newlyAvailable(occupied, { status: 'incomplete' }), []);
  assert.deepEqual(newlyAvailable(occupied, { ...available, sequence: 3 }), []);
  assert.deepEqual(newlyAvailable(occupied, { ...available, facilityId: 'other' }), []);
  assert.deepEqual(newlyAvailable(occupied, { ...available, scope: 'other' }), []);
});

test('missing courts, new IDs, duplicate IDs and malformed observations fail closed', () => {
  assert.deepEqual(newlyAvailable(occupied, { ...available, slots: [available.slots[0]] }), []);
  assert.deepEqual(newlyAvailable({ ...occupied, slots: [occupied.slots[0]] }, available), []);
  assert.deepEqual(newlyAvailable(occupied, { ...available, slots: [available.slots[0], { id: 'new', state: 'available' }] }), []);
  const duplicate = { ...available, slots: [available.slots[0], available.slots[0]] };
  assert.deepEqual(newlyAvailable(occupied, duplicate), []);
  assert.deepEqual(newlyAvailable({ ...occupied, slots: [occupied.slots[0], occupied.slots[0]] }, available), []);
  assert.deepEqual(newlyAvailable(occupied, { ...available, complete: false } as unknown as Observation), []);
  assert.deepEqual(newlyAvailable(occupied, { ...available, sequence: NaN }), []);
  assert.deepEqual(newlyAvailable(occupied, { ...available, slots: [{ id: '', state: 'available' }] }), []);
  assert.deepEqual(newlyAvailable(occupied, null as unknown as Observation), []);
});
