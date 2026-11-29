import { z } from 'zod';
import { decimal } from '../domain/decimal';
import type { HappyHourCapacity, HappyHourSlot, HappyHoursState } from '../domain/happyHours';
import { Temporal } from '../domain/time';
import { withKrakenToken, type KrakenTokenProvider } from './krakenAuth';
import { GRAPHQL, graphql } from './transport';

z.config({ jitless: true });

const iso = z.string().datetime({ offset: true });
const tokenInt = z.number().int().nonnegative().safe();

const tokensResponseSchema = z.object({
  savingSessions: z.object({
    account: z.object({
      tokenBalance: tokenInt,
    }),
  }),
});

const happyHourEventSchema = z.object({
  id: z.number().int(),
  code: z.string().min(1),
  startAt: iso,
  endAt: iso,
  status: z.string(),
  eventType: z.string(),
  tokenCost: tokenInt.nullable().optional(),
  capacityStatus: z.string().nullable().optional(),
});

const happyHourEventFilterSchema = z.object({
  status: z.string(),
  eventType: z.string(),
});

const happyHourSlotsResponseSchema = z.object({
  savingSessions: z.object({
    events: z.array(z.unknown()),
    account: z.object({
      tokenBalance: tokenInt,
      joinedEvents: z.array(z.object({ eventId: z.number().int() })),
    }),
  }),
});

const bookResponseSchema = z.object({
  bookSavingSessionsWeekendHappyHourEvent: z.object({
    bookedEvent: z
      .object({
        eventId: z.number().int(),
        startAt: iso,
        endAt: iso,
        eventType: z.string(),
      })
      .nullable(),
  }),
});

const cancelResponseSchema = z.object({
  cancelSavingSessionsWeekendHappyHourBooking: z.object({
    accountNumber: z.string().min(1),
  }),
});

const HAPPY_HOUR_TOKENS_QUERY = `
  query HappyHourTokens($account: String!) {
    savingSessions {
      account(accountNumber: $account) {
        tokenBalance
      }
    }
  }
`;

const HAPPY_HOUR_SLOTS_QUERY = `
  query HappyHourSlots($account: String!) {
    savingSessions {
      events {
        id
        code
        startAt
        endAt
        status
        eventType
        tokenCost
        capacityStatus
      }
      account(accountNumber: $account) {
        tokenBalance
        joinedEvents {
          eventId
        }
      }
    }
  }
`;

const BOOK_HAPPY_HOUR_MUTATION = `
  mutation BookHappyHour($input: BookSavingSessionsWeekendHappyHourEventInput!) {
    bookSavingSessionsWeekendHappyHourEvent(input: $input) {
      bookedEvent {
        eventId
        startAt
        endAt
        eventType
      }
    }
  }
`;

const CANCEL_HAPPY_HOUR_MUTATION = `
  mutation CancelHappyHour($input: CancelSavingSessionsWeekendHappyHourBookingInput!) {
    cancelSavingSessionsWeekendHappyHourBooking(input: $input) {
      accountNumber
    }
  }
`;

function parseCapacity(value: string | null | undefined): HappyHourCapacity {
  if (value === 'AVAILABLE' || value === 'LOW' || value === 'FULL') return value;
  return null;
}

export async function fetchHappyHourTokens({
  account,
  key,
  signal,
  tokenProvider,
}: {
  account: string;
  key: string;
  signal: AbortSignal;
  tokenProvider?: KrakenTokenProvider;
}): Promise<number> {
  return withKrakenToken({
    key,
    tokenProvider,
    signal,
    run: async (token) => {
      const data = tokensResponseSchema.parse(
        await graphql(GRAPHQL, HAPPY_HOUR_TOKENS_QUERY, { account }, signal, token),
      );
      return data.savingSessions.account.tokenBalance;
    },
  });
}

export async function fetchHappyHourSlots({
  account,
  key,
  signal,
  tokenProvider,
}: {
  account: string;
  key: string;
  signal: AbortSignal;
  tokenProvider?: KrakenTokenProvider;
}): Promise<HappyHoursState> {
  return withKrakenToken({
    key,
    tokenProvider,
    signal,
    run: async (token) => {
      const data = happyHourSlotsResponseSchema.parse(
        await graphql(GRAPHQL, HAPPY_HOUR_SLOTS_QUERY, { account }, signal, token),
      ).savingSessions;

      const joinedIds = new Set(data.account.joinedEvents.map((event) => event.eventId));

      const slots: HappyHourSlot[] = data.events
        .filter((rawEvent) => {
          const summary = happyHourEventFilterSchema.safeParse(rawEvent);
          return (
            summary.success &&
            summary.data.eventType === 'WEEKEND_HAPPY_HOUR' &&
            summary.data.status === 'UPCOMING'
          );
        })
        .map((rawEvent) => happyHourEventSchema.parse(rawEvent))
        .sort(
          (a, b) =>
            Temporal.Instant.compare(a.startAt, b.startAt) || decimal(a.id).comparedTo(b.id),
        )
        .map((event) => ({
          eventId: event.id,
          code: event.code,
          startAt: event.startAt,
          endAt: event.endAt,
          tokenCost: event.tokenCost ?? null,
          capacityStatus: parseCapacity(event.capacityStatus),
          booked: joinedIds.has(event.id),
        }));

      return {
        tokenBalance: data.account.tokenBalance,
        slots,
      };
    },
  });
}

export async function bookHappyHour({
  account,
  key,
  eventCode,
  signal,
  tokenProvider,
}: {
  account: string;
  key: string;
  eventCode: string;
  signal: AbortSignal;
  tokenProvider?: KrakenTokenProvider;
}): Promise<void> {
  await withKrakenToken({
    key,
    tokenProvider,
    signal,
    invalidateOnAnyError: true,
    run: async (token) => {
      const result = bookResponseSchema.parse(
        await graphql(
          GRAPHQL,
          BOOK_HAPPY_HOUR_MUTATION,
          { input: { accountNumber: account, eventCode } },
          signal,
          token,
        ),
      );

      if (!result.bookSavingSessionsWeekendHappyHourEvent.bookedEvent) {
        throw new Error(
          'Octopus could not confirm this booking. Availability or your token balance may have changed.',
        );
      }
    },
  });
}

export async function cancelHappyHour({
  account,
  key,
  eventCode,
  signal,
  tokenProvider,
}: {
  account: string;
  key: string;
  eventCode: string;
  signal: AbortSignal;
  tokenProvider?: KrakenTokenProvider;
}): Promise<void> {
  await withKrakenToken({
    key,
    tokenProvider,
    signal,
    invalidateOnAnyError: true,
    run: async (token) => {
      cancelResponseSchema.parse(
        await graphql(
          GRAPHQL,
          CANCEL_HAPPY_HOUR_MUTATION,
          { input: { accountNumber: account, eventCode } },
          signal,
          token,
        ),
      );
    },
  });
}
