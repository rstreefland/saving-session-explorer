import { expect, it, vi } from 'vitest';
import {
  bookHappyHour,
  cancelHappyHour,
  fetchHappyHourSlots,
  fetchHappyHourTokens,
} from './happyHours';
import { createKrakenTokenProvider } from './krakenAuth';
import { AUTH, GRAPHQL } from './transport';

it.each([0, 1, 1234])(
  'fetches and validates token balance %s without querying events',
  async (tokenBalance) => {
    const signal = new AbortController().signal;
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ data: { obtainKrakenToken: { token: 'test-token' } } }),
        )
        .mockResolvedValueOnce(
          Response.json({ data: { savingSessions: { account: { tokenBalance } } } }),
        ),
    );

    expect(await fetchHappyHourTokens({ account: 'A-TEST', key: 'test-key', signal })).toBe(
      tokenBalance,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(AUTH);
    const [url, init] = vi.mocked(fetch).mock.calls[1];
    expect(url).toBe(GRAPHQL);
    expect(init?.signal).toBe(signal);
    expect(init?.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'test-token',
    });
    const request = JSON.parse(String(init?.body));
    expect(request.variables).toEqual({ account: 'A-TEST' });
    expect(request.query).toContain('HappyHourTokens');
    expect(request.query).not.toContain('capacityStatus');
  },
);

it.each([null, undefined, -1, 1.5, '3', true, 9007199254740992])(
  'rejects an invalid token balance: %s',
  async (tokenBalance) => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ data: { obtainKrakenToken: { token: 'test-token' } } }),
        )
        .mockResolvedValueOnce(
          Response.json({ data: { savingSessions: { account: { tokenBalance } } } }),
        ),
    );

    await expect(
      fetchHappyHourTokens({
        account: 'A-TEST',
        key: 'test-key',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
  },
);

it('fetches, filters, and sorts upcoming Happy Hour slots while reusing a cached JWT', async () => {
  const signal = new AbortController().signal;
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ data: { obtainKrakenToken: { token: 'shared-token' } } }),
      )
      .mockResolvedValueOnce(
        Response.json({ data: { savingSessions: { account: { tokenBalance: 3 } } } }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: {
            savingSessions: {
              events: [
                {
                  id: 20,
                  code: 'WHH_LATER',
                  startAt: '2026-12-06T13:00:00Z',
                  endAt: '2026-12-06T14:00:00Z',
                  status: 'UPCOMING',
                  eventType: 'WEEKEND_HAPPY_HOUR',
                  tokenCost: 3,
                  capacityStatus: 'LOW',
                },
                {
                  id: 10,
                  code: 'WHH_EARLIER',
                  startAt: '2026-12-05T13:00:00Z',
                  endAt: '2026-12-05T14:00:00Z',
                  status: 'UPCOMING',
                  eventType: 'WEEKEND_HAPPY_HOUR',
                  tokenCost: 2,
                  capacityStatus: 'AVAILABLE',
                },
                {
                  id: 11,
                  code: 'WHH_PAST',
                  startAt: '2026-11-28T13:00:00Z',
                  endAt: '2026-11-28T14:00:00Z',
                  status: 'DONE',
                  eventType: 'WEEKEND_HAPPY_HOUR',
                  tokenCost: 2,
                  capacityStatus: null,
                },
                {
                  id: 12,
                  code: null,
                  startAt: '2026-12-04T17:00:00Z',
                  endAt: '2026-12-04T18:00:00Z',
                  status: 'UPCOMING',
                  eventType: 'TURN_DOWN',
                  tokenCost: 'unexpected',
                  capacityStatus: null,
                },
              ],
              account: {
                tokenBalance: 3,
                joinedEvents: [{ eventId: 10 }],
              },
            },
          },
        }),
      ),
  );

  const tokenProvider = createKrakenTokenProvider({ key: 'test-key' });
  expect(
    await fetchHappyHourTokens({ account: 'A-TEST', key: 'test-key', signal, tokenProvider }),
  ).toBe(3);

  expect(
    await fetchHappyHourSlots({ account: 'A-TEST', key: 'test-key', signal, tokenProvider }),
  ).toEqual({
    tokenBalance: 3,
    slots: [
      {
        eventId: 10,
        code: 'WHH_EARLIER',
        startAt: '2026-12-05T13:00:00Z',
        endAt: '2026-12-05T14:00:00Z',
        tokenCost: 2,
        capacityStatus: 'AVAILABLE',
        booked: true,
      },
      {
        eventId: 20,
        code: 'WHH_LATER',
        startAt: '2026-12-06T13:00:00Z',
        endAt: '2026-12-06T14:00:00Z',
        tokenCost: 3,
        capacityStatus: 'LOW',
        booked: false,
      },
    ],
  });
  expect(fetch).toHaveBeenCalledTimes(3);
  const [url, init] = vi.mocked(fetch).mock.calls[2];
  expect(url).toBe(GRAPHQL);
  expect(init?.headers).toEqual({
    'Content-Type': 'application/json',
    Authorization: 'shared-token',
  });
});

it('books a Happy Hour slot and rejects a null bookedEvent response', async () => {
  const signal = new AbortController().signal;
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: { obtainKrakenToken: { token: 'jwt-1' } } }))
      .mockResolvedValueOnce(
        Response.json({
          data: {
            bookSavingSessionsWeekendHappyHourEvent: {
              bookedEvent: {
                eventId: 20,
                startAt: '2026-12-06T13:00:00Z',
                endAt: '2026-12-06T14:00:00Z',
                eventType: 'WEEKEND_HAPPY_HOUR',
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(Response.json({ data: { obtainKrakenToken: { token: 'jwt-2' } } }))
      .mockResolvedValueOnce(
        Response.json({
          data: {
            bookSavingSessionsWeekendHappyHourEvent: {
              bookedEvent: null,
            },
          },
        }),
      ),
  );

  await expect(
    bookHappyHour({ account: 'A-TEST', key: 'test-key', eventCode: 'WHH_20', signal }),
  ).resolves.toBeUndefined();

  const [url, init] = vi.mocked(fetch).mock.calls[1];
  expect(url).toBe(GRAPHQL);
  expect(init?.signal).toBe(signal);
  expect(init?.headers).toEqual({
    'Content-Type': 'application/json',
    Authorization: 'jwt-1',
  });
  expect(JSON.parse(String(init?.body)).variables).toEqual({
    input: { accountNumber: 'A-TEST', eventCode: 'WHH_20' },
  });

  await expect(
    bookHappyHour({ account: 'A-TEST', key: 'test-key', eventCode: 'WHH_20', signal }),
  ).rejects.toThrow('could not confirm this booking');
});

it('cancels a Happy Hour booking with the expected mutation variables', async () => {
  const signal = new AbortController().signal;
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: { obtainKrakenToken: { token: 'jwt-3' } } }))
      .mockResolvedValueOnce(
        Response.json({
          data: {
            cancelSavingSessionsWeekendHappyHourBooking: {
              accountNumber: 'A-TEST',
            },
          },
        }),
      ),
  );

  await expect(
    cancelHappyHour({ account: 'A-TEST', key: 'test-key', eventCode: 'WHH_10', signal }),
  ).resolves.toBeUndefined();

  const [url, init] = vi.mocked(fetch).mock.calls[1];
  expect(url).toBe(GRAPHQL);
  expect(init?.signal).toBe(signal);
  expect(init?.headers).toEqual({
    'Content-Type': 'application/json',
    Authorization: 'jwt-3',
  });
  expect(JSON.parse(String(init?.body)).variables).toEqual({
    input: { accountNumber: 'A-TEST', eventCode: 'WHH_10' },
  });
});
