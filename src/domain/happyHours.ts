import { decimal } from './decimal';
import { Temporal, day } from './time';

export type HappyHourCapacity = 'AVAILABLE' | 'LOW' | 'FULL' | null;

export interface HappyHourSlot {
  eventId: number;
  code: string;
  startAt: string;
  endAt: string;
  tokenCost: number | null;
  capacityStatus: HappyHourCapacity;
  booked: boolean;
}

export interface HappyHoursState {
  tokenBalance: number;
  slots: HappyHourSlot[];
}

export type SlotActionReason = 'cutoff' | 'full' | 'insufficient-tokens' | 'unavailable';

export interface SlotAction {
  kind: 'book' | 'cancel';
  allowed: boolean;
  reason: SlotActionReason | null;
}

export interface HappyHourDayGroup {
  date: string;
  slots: HappyHourSlot[];
}

export const BOOKING_CUTOFF_MINUTES = 5;

export function isPastBookingCutoff({
  startAt,
  now = Temporal.Now.instant(),
}: {
  startAt: string;
  now?: Temporal.Instant;
}): boolean {
  const cutoff = Temporal.Instant.from(startAt).subtract({ minutes: BOOKING_CUTOFF_MINUTES });
  return Temporal.Instant.compare(now, cutoff) >= 0;
}

export function getSlotAction({
  slot,
  tokenBalance,
  now = Temporal.Now.instant(),
}: {
  slot: HappyHourSlot;
  tokenBalance: number | null;
  now?: Temporal.Instant;
}): SlotAction {
  const closed = isPastBookingCutoff({ startAt: slot.startAt, now });

  if (slot.booked) {
    return closed
      ? { kind: 'cancel', allowed: false, reason: 'cutoff' }
      : { kind: 'cancel', allowed: true, reason: null };
  }

  if (closed) return { kind: 'book', allowed: false, reason: 'cutoff' };
  if (slot.capacityStatus === 'FULL') return { kind: 'book', allowed: false, reason: 'full' };
  if (slot.tokenCost === null || tokenBalance === null) {
    return { kind: 'book', allowed: false, reason: 'unavailable' };
  }
  if (decimal(tokenBalance).lt(slot.tokenCost)) {
    return { kind: 'book', allowed: false, reason: 'insufficient-tokens' };
  }

  return { kind: 'book', allowed: true, reason: null };
}

export function groupSlotsByDay(slots: HappyHourSlot[]): HappyHourDayGroup[] {
  const sorted = [...slots].sort(
    (a, b) =>
      Temporal.Instant.compare(a.startAt, b.startAt) || decimal(a.eventId).comparedTo(b.eventId),
  );

  const groups = new Map<string, HappyHourSlot[]>();

  for (const slot of sorted) {
    const date = day(slot.startAt);
    const list = groups.get(date);
    if (list) list.push(slot);
    else groups.set(date, [slot]);
  }

  return Array.from(groups, ([date, daySlots]) => ({ date, slots: daySlots }));
}
