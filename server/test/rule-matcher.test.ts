import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesVacancy } from '../src/rule-matcher.ts';
import type { Settings } from '../src/settings.ts';
import type { SlotState } from '../src/observations.ts';

test('Korea-time weekday, inclusive dates and entire time interval match with OR rules', () => {
  const settings: Settings = { selections: [{ facilityId: 'test', types: ['general'] }], openAlerts: false,
    vacancyAlerts: true, rules: [
      { facilityId: 'test', weekdays: [6], fromTime: '09:00', toTime: '12:00', fromDate: '2026-12-05', toDate: '2026-12-05' },
      { facilityId: 'test', weekdays: [7], fromTime: '14:00', toTime: '16:00' },
    ] };
  const slot: SlotState = { id: 'court', state: 'available', reservationType: 'general',
    startsAt: Date.parse('2026-12-05T01:00:00Z'), endsAt: Date.parse('2026-12-05T03:00:00Z') };
  assert.equal(matchesVacancy(settings, 'test', slot), true);
  assert.equal(matchesVacancy(settings, 'test', { ...slot, endsAt: slot.endsAt! + 1 }), false);
  assert.equal(matchesVacancy(settings, 'test', { ...slot, startsAt: Date.parse('2026-12-06T05:00:00Z'),
    endsAt: Date.parse('2026-12-06T07:00:00Z') }), true);
  assert.equal(matchesVacancy(settings, 'other', slot), false);
  assert.equal(matchesVacancy(settings, 'test', { ...slot, reservationType: 'resident' }), false);
  assert.equal(matchesVacancy({ ...settings, vacancyAlerts: false }, 'test', slot), false);
  assert.equal(matchesVacancy(settings, 'test', { id: 'court', state: 'available' }), false);
  assert.equal(matchesVacancy({ ...settings, rules: [] }, 'test', slot), true);
  assert.equal(matchesVacancy(settings, 'test', { ...slot, state: 'occupied' }), false);
});
