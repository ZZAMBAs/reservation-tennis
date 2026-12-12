import assert from 'node:assert/strict';
import test from 'node:test';
import { newlyAvailable } from '../src/observations.ts';
import type { Observation } from '../src/observations.ts';

const success = (entries: [string, 'occupied' | 'available'][]): Observation =>
  ({ status: 'success', slots: new Map(entries) });
const failed: Observation = { status: 'failed' };

test('only an explicitly occupied to available slot is newly available', () => {
  const previous = success([['court-1-10', 'occupied'], ['court-2-10', 'occupied'], ['court-3-10', 'available']]);
  const current = success([['court-1-10', 'available'], ['court-3-10', 'available'], ['new-slot', 'available']]);
  assert.deepEqual(newlyAvailable(previous, current), ['court-1-10']);
  assert.deepEqual(newlyAvailable(current, success([])), []); // omitted court and slots
  assert.deepEqual(newlyAvailable(success([]), current), []); // prior state unknown
  assert.deepEqual(newlyAvailable(null, current), []); // initial observation
  assert.deepEqual(newlyAvailable(previous, failed), []);
  assert.deepEqual(newlyAvailable(failed, current), []); // no transition across failure
  assert.deepEqual(newlyAvailable(previous, success([['court-1-10', 'occupied']])), []);
});
