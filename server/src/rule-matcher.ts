import type { Settings } from './settings.ts';
import { validateSettings } from './settings.ts';
import type { SlotState } from './observations.ts';

// Pure matching only; this does not create events or send notifications.
export function matchesVacancy(settings: Settings, facilityId: string, slot: SlotState): boolean {
  // Stored documents may predate validation or be corrupted; reject the entire document.
  try {
    if (!settings || !Array.isArray(settings.selections) || settings.selections.length > 50) return false;
    const facilities = settings.selections.map((selection) => ({ id: selection?.facilityId, provider: 'internal',
      name: 'internal', reservationUrl: 'https://example.invalid/', supportMode: 'open_only' as const,
      reservationTypes: ['general', 'resident'] as ('general' | 'resident')[], checkedAt: null }));
    settings = validateSettings(settings, facilities);
  } catch { return false; }
  if (!settings.vacancyAlerts || slot.state !== 'available' ||
      !Number.isSafeInteger(slot.startsAt) || !Number.isSafeInteger(slot.endsAt) ||
      slot.startsAt! < 0 || slot.endsAt! <= slot.startsAt! || slot.endsAt! > 253402268399999 ||
      (slot.reservationType !== 'general' && slot.reservationType !== 'resident')) return false;
  if (!settings.selections.some((selection) => selection.facilityId === facilityId &&
      selection.types.includes(slot.reservationType!))) return false;
  const start = new Date(slot.startsAt! + 32_400_000);
  const end = new Date(slot.endsAt! + 32_400_000);
  const startDate = start.toISOString().slice(0, 10);
  const day = start.getUTCDay() || 7;
  const minutes = (value: Date) => value.getUTCHours() * 60 + value.getUTCMinutes() +
    value.getUTCSeconds() / 60 + value.getUTCMilliseconds() / 60_000;
  const parse = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
  const rules = settings.rules.filter((rule) => rule.facilityId === facilityId);
  if (!rules.length) return true;
  return rules.some((rule) => {
    if (rule.weekdays?.length && !rule.weekdays.includes(day)) return false;
    if (rule.fromDate && (startDate < rule.fromDate || startDate > rule.toDate!)) return false;
    if (rule.fromTime && (end.toISOString().slice(0, 10) !== startDate ||
        minutes(start) < parse(rule.fromTime) || minutes(end) > parse(rule.toTime!))) return false;
    return true;
  });
}
