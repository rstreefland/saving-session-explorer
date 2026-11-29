import { describe, expect, it } from 'vitest';
import {
  getSlotAction,
  groupSlotsByDay,
  isPastBookingCutoff,
  type HappyHourSlot,
} from './happyHours';
import { Temporal } from './time';

const baseSlot: HappyHourSlot = {
  eventId: 10,
  code: 'EVENT_10',
  startAt: '2026-12-05T13:00:00Z',
  endAt: '2026-12-05T14:00:00Z',
  tokenCost: 2,
  capacityStatus: 'AVAILABLE',
  booked: false,
};

describe('isPastBookingCutoff', () => {
  it('treats 5 minutes before start as closed and 1 second earlier as open', () => {
    expect(
      isPastBookingCutoff({
        startAt: '2026-12-05T13:00:00Z',
        now: Temporal.Instant.from('2026-12-05T12:54:59Z'),
      }),
    ).toBe(false);

    expect(
      isPastBookingCutoff({
        startAt: '2026-12-05T13:00:00Z',
        now: Temporal.Instant.from('2026-12-05T12:55:00Z'),
      }),
    ).toBe(true);
  });
});

describe('getSlotAction', () => {
  const beforeCutoff = Temporal.Instant.from('2026-12-05T12:00:00Z');
  const afterCutoff = Temporal.Instant.from('2026-12-05T12:55:00Z');

  it('allows booking when available, before cutoff, and token balance covers cost', () => {
    expect(getSlotAction({ slot: baseSlot, tokenBalance: 2, now: beforeCutoff })).toEqual({
      kind: 'book',
      allowed: true,
      reason: null,
    });
  });

  it('blocks booking when tokens are below cost', () => {
    expect(getSlotAction({ slot: baseSlot, tokenBalance: 1, now: beforeCutoff })).toEqual({
      kind: 'book',
      allowed: false,
      reason: 'insufficient-tokens',
    });
  });

  it('blocks booking when slot is full', () => {
    expect(
      getSlotAction({
        slot: { ...baseSlot, capacityStatus: 'FULL' },
        tokenBalance: 5,
        now: beforeCutoff,
      }),
    ).toEqual({
      kind: 'book',
      allowed: false,
      reason: 'full',
    });
  });

  it('blocks booking when balance or cost is unknown', () => {
    expect(getSlotAction({ slot: baseSlot, tokenBalance: null, now: beforeCutoff })).toEqual({
      kind: 'book',
      allowed: false,
      reason: 'unavailable',
    });

    expect(
      getSlotAction({
        slot: { ...baseSlot, tokenCost: null },
        tokenBalance: 5,
        now: beforeCutoff,
      }),
    ).toEqual({
      kind: 'book',
      allowed: false,
      reason: 'unavailable',
    });
  });

  it('allows cancelling booked slots before cutoff even if full or zero balance', () => {
    expect(
      getSlotAction({
        slot: { ...baseSlot, booked: true, capacityStatus: 'FULL' },
        tokenBalance: 0,
        now: beforeCutoff,
      }),
    ).toEqual({
      kind: 'cancel',
      allowed: true,
      reason: null,
    });
  });

  it('blocks both booking and cancelling once past cutoff', () => {
    expect(getSlotAction({ slot: baseSlot, tokenBalance: 5, now: afterCutoff })).toEqual({
      kind: 'book',
      allowed: false,
      reason: 'cutoff',
    });

    expect(
      getSlotAction({ slot: { ...baseSlot, booked: true }, tokenBalance: 5, now: afterCutoff }),
    ).toEqual({
      kind: 'cancel',
      allowed: false,
      reason: 'cutoff',
    });
  });
});

describe('groupSlotsByDay', () => {
  it('sorts slots chronologically and groups by Europe/London civil date', () => {
    const lateBst: HappyHourSlot = {
      ...baseSlot,
      eventId: 3,
      code: 'BST_NEXT_DAY',
      startAt: '2026-07-04T23:30:00Z',
      endAt: '2026-07-05T00:30:00Z',
    };
    const earlier: HappyHourSlot = {
      ...baseSlot,
      eventId: 1,
      code: 'BST_FIRST',
      startAt: '2026-07-04T12:00:00Z',
      endAt: '2026-07-04T13:00:00Z',
    };
    const tieId: HappyHourSlot = {
      ...baseSlot,
      eventId: 2,
      code: 'BST_SECOND',
      startAt: '2026-07-04T12:00:00Z',
      endAt: '2026-07-04T13:00:00Z',
    };

    expect(groupSlotsByDay([lateBst, tieId, earlier])).toEqual([
      { date: '2026-07-04', slots: [earlier, tieId] },
      { date: '2026-07-05', slots: [lateBst] },
    ]);
  });
});
