import { precisionFixture } from '../test/precisionFixture';
import type { Reading } from '../domain/types';
import { decimal } from '../domain/decimal';
import { createElement } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../App';
import { demoDataset } from '../domain/demo';
import { Temporal, iso, midnight, todayInLondon } from '../domain/time';
import { describe, it, expect, vi } from 'vitest';
import { dataWarnings } from '../domain/availability';
import { calculateAll } from '../domain/calculate';
import type { Session } from '../domain/types';
import {
  fetchReadings,
  graphql,
  incrementalSyncSpans,
  loadAccountSnapshot,
  loadDataset,
  loadRangeReadings,
  mergeSpanReadings,
  mergeSpans,
  selectMeter,
  settledUpperBound,
  subtractCoveredSpans,
  AUTH,
  GRAPHQL,
} from './client';
import { createKrakenTokenProvider } from './krakenAuth';
import { createMemoryIndexedDb } from '../test/memoryIndexedDb';

const signal = () => new AbortController().signal;

const response = (data: unknown, status = 200) =>
  ({ ok: status === 200, status, json: async () => data }) as Response;

const mockFetch = (values: unknown[]) =>
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async () => response(values.shift())),
  );

const reading = {
  interval_start: '2026-11-01T00:00:00Z',
  interval_end: '2026-11-01T00:30:00Z',
  consumption: 0.2,
};

describe('API transport', () => {
  it('paginates readings and sends Basic auth only to Octopus', async () => {
    mockFetch([
      { results: [reading], next: 'https://api.oegb-kraken.energy/v1/next/' },
      { results: [reading], next: null },
    ]);

    expect(await fetchReadings('secret', '123', 'ABC', 'from', 'to', signal())).toHaveLength(2);
    expect(vi.mocked(fetch).mock.calls[0][1]?.headers).toEqual({
      Authorization: 'Basic ' + btoa('secret:'),
    });
  });

  it.each([
    'https://evil.test/',
    'https://api.oegb-kraken.energy.evil.test/v1/',
    'https://api.octopus.energy/v1/next/',
  ])('rejects foreign next links: %s', async (next) => {
    mockFetch([{ results: [], next }]);

    await expect(fetchReadings('secret', '123', 'ABC', 'f', 't', signal())).rejects.toThrow(
      'pagination',
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects pagination loops', async () => {
    mockFetch([
      { results: [], next: 'https://api.oegb-kraken.energy/v1/next/' },
      { results: [], next: 'https://api.oegb-kraken.energy/v1/next/' },
    ]);

    await expect(fetchReadings('x', '1', '2', 'f', 't', signal())).rejects.toThrow('pagination');
  });

  it.each([401, 403, 429, 500])('handles HTTP %s', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({}, status)));

    await expect(graphql(AUTH, '{}', {}, signal())).rejects.toThrow(
      status === 429 ? 'rate limit' : status === 500 ? 'HTTP' : 'credentials',
    );
  });

  it('sanitizes GraphQL errors and rejects partial success', async () => {
    mockFetch([{ data: { some: 'data' }, errors: [{ message: 'secret' }] }]);

    await expect(graphql(AUTH, '{}', {}, signal())).rejects.toThrow('could not complete');
  });

  it('reports network/CORS failures and preserves aborts', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));

    await expect(graphql(AUTH, '{}', {}, signal())).rejects.toThrow('CORS');

    const c = new AbortController();

    c.abort();

    await expect(graphql(AUTH, '{}', {}, c.signal)).rejects.toThrow('network');
  });

  it('rejects invalid readings', async () => {
    mockFetch([{ results: [{ ...reading, consumption: null }], next: null }]);

    await expect(fetchReadings('x', '1', '2', 'f', 't', signal())).rejects.toThrow();
  });
});

const options = {
  key: 'test-key',
  account: 'A-123',
  region: 'england-and-wales',
  from: '2026-10-01',
  to: '2026-11-01',
};

function setup({
  holderName = 'Test Account Holder' as string | null,
  profileUnavailable = false,
  tokenBalance = 3,
  tokenFailure = false,
  joinedEvents = [] as Session[],
  registered = true,
  gsp = '_A',
  meters = 1,
  calendar = true,
  rewardRate = undefined as unknown,
  exports = false,
  region = true,
  exportFailure = '' as '' | 'discovery' | 'readings',
  holidayFailure = false,
  meterReadings = {} as Record<string, Reading[]>,
  homeMiniTelemetry = null as Record<string, { readAt: string; consumptionDelta: string }[]> | null,
} = {}) {
  const calls: string[] = [];

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push(url);

      if (url === AUTH) {
        const body = JSON.parse(init.body as string) as {
          query: string;
          variables?: { start?: string };
        };
        const query = body.query;

        if (query.includes('obtainKrakenToken'))
          return response({ data: { obtainKrakenToken: { token: 'jwt' } } });

        if (query.includes('AccountContext')) {
          const properties = [
            {
              electricityMeterPoints: [
                {
                  mpan: '123',
                  direction: 'IMPORT',
                  meters: Array.from({ length: meters }, (_, index) => {
                    const serialNumber = index === 0 ? 'ABC' : 'REPLACEMENT';
                    return {
                      serialNumber,
                      smartImportElectricityMeter:
                        homeMiniTelemetry && serialNumber === 'ABC' ? { deviceId: 'mini-1' } : null,
                    };
                  }),
                },
                ...(exports
                  ? [
                      {
                        mpan: '456',
                        direction: 'EXPORT',
                        meters:
                          exportFailure === 'discovery'
                            ? [
                                { serialNumber: 'EXP', smartImportElectricityMeter: null },
                                { serialNumber: 'OLD-EXP', smartImportElectricityMeter: null },
                              ]
                            : [{ serialNumber: 'EXP', smartImportElectricityMeter: null }],
                      },
                    ]
                  : []),
              ],
            },
          ];

          return profileUnavailable
            ? response({
                data: {
                  account: { number: null, billingName: null, properties },
                },
                errors: [{ path: ['account', 'billingName'], message: 'Profile unavailable' }],
              })
            : response({
                data: {
                  account: {
                    number: 'A-123',
                    billingName: holderName,
                    properties,
                  },
                },
              });
        }

        if (query.includes('HomeMiniReadings')) {
          const dayKey = (body.variables?.start ?? '').slice(0, 10);
          return response({
            data: { smartMeterTelemetry: homeMiniTelemetry?.[dayKey] ?? [] },
          });
        }

        throw new Error(`Unexpected AUTH GraphQL query: ${query}`);
      }

      if (url === GRAPHQL && String(init.body).includes('HappyHourTokens'))
        return tokenFailure
          ? response({ errors: [{ message: 'Token balance unavailable' }] })
          : response({ data: { savingSessions: { account: { tokenBalance } } } });

      if (url === GRAPHQL)
        return response({
          data: {
            savingSessions: {
              events: calendar
                ? [
                    {
                      id: 1,
                      startAt: '2026-01-01T17:00:00Z',
                      endAt: '2026-01-01T18:00:00Z',
                      rewardPerKwhInOctoPoints: rewardRate,
                    },
                  ]
                : [],
              eventCount: 1,
              account: {
                tokenBalance: tokenFailure ? null : tokenBalance,
                signedUpMeterPoint: registered ? { mpan: '123', gspGroupId: gsp } : null,
                joinedEvents,
              },
            },
          },
          ...(tokenFailure
            ? {
                errors: [
                  {
                    path: ['savingSessions', 'account', 'tokenBalance'],
                    message: 'Token balance unavailable',
                  },
                ],
              }
            : {}),
        });

      if (url.includes('accounts/'))
        return response({
          properties: [
            {
              electricity_meter_points: [
                {
                  mpan: '123',
                  is_export: false,
                  meters: Array.from({ length: meters }, (_, index) => ({
                    serial_number: index === 0 ? 'ABC' : 'REPLACEMENT',
                  })),
                },
                ...(exports
                  ? [
                      {
                        mpan: '456',
                        is_export: true,
                        meters:
                          exportFailure === 'discovery'
                            ? [{ serial_number: 'EXP' }, { serial_number: 'OLD-EXP' }]
                            : [{ serial_number: 'EXP' }],
                      },
                    ]
                  : []),
              ],
            },
          ],
        });

      if (url.includes('gov.uk'))
        return holidayFailure
          ? response({}, 503)
          : response(region ? { 'england-and-wales': { events: [{ date: '2026-08-31' }] } } : {});

      expect((init.headers as Record<string, string>).Authorization).toBe('JWT jwt');

      const serial = decodeURIComponent(url.split('/meters/')[1].split('/')[0]);

      if (exportFailure && serial.includes('EXP')) return response({}, 503);

      return response({ results: meterReadings[serial] ?? [reading], next: null });
    }),
  );

  return calls;
}

describe('dataset orchestration', () => {
  it('uses migrated backend, registered MPAN, tightened history window and holiday calendar', async () => {
    const calls = setup();
    const data = await loadDataset(options, signal());

    expect(data.mpan).toBe('123');
    expect(data.accountNumber).toBe('A-123');
    expect(data.accountHolderName).toBe('Test Account Holder');
    expect(data.holidays).toEqual(['2026-08-31']);
    expect(data.warnings).toEqual([]);
    expect(calls.find((c) => c.includes('consumption'))).toContain('2026-09-30T23');
    expect(calls.some((c) => c.includes('accounts/'))).toBe(false);
    expect(vi.mocked(fetch).mock.calls.find((c) => c[0] === GRAPHQL)?.[1]?.headers).toMatchObject({
      Authorization: 'jwt',
    });
  });

  it('extends history window only to the earliest needed baseline reference day for Power down sessions', async () => {
    const calls = setup({
      joinedEvents: [
        {
          eventId: 10,
          startAt: '2026-10-15T17:00:00+01:00',
          endAt: '2026-10-15T18:00:00+01:00',
          eventType: 'TURN_DOWN',
          resultsStatus: 'CALCULATING',
          resultsSetAt: null,
          energyDeltaKwh: null,
          baselineConsumptionDeltaKwh: null,
          consumptionDeltaKwh: null,
          rewardGivenInOctoPoints: null,
        },
      ],
    });

    await loadDataset({ ...options, from: '2026-10-15', to: '2026-10-20' }, signal());
    const consumptionCall = calls.find((c) => c.includes('consumption'));
    expect(consumptionCall).toContain('period_from=2026-09-30T23%3A00%3A00Z');
  });

  it('loads linked export', async () => {
    setup({ exports: true });

    expect((await loadDataset(options, signal())).exports).toHaveLength(1);
  });

  it('warns on incomplete calendar', async () => {
    setup({ calendar: false });

    expect((await loadDataset(options, signal())).baselineIssues).toEqual(['event-history']);
  });

  it('explains registration and smart meter requirements', async () => {
    setup({ registered: false });

    await expect(loadDataset(options, signal())).rejects.toThrow('half-hourly');
  });

  it('loads accounts with replacement meters and records the selected serial', async () => {
    const oldReading = {
      ...reading,
      interval_start: '2025-01-01T00:00:00Z',
      interval_end: '2025-01-01T00:30:00Z',
    };

    const calls = setup({
      meters: 2,
      meterReadings: { ABC: [oldReading], REPLACEMENT: [reading] },
    });

    const data = await loadDataset(options, signal());

    expect(data.meterSerials).toEqual({ import: 'REPLACEMENT', export: null });

    const historyCalls = calls.filter((url) => url.includes('period_from='));

    expect(historyCalls).toHaveLength(1);
    expect(historyCalls[0]).toContain('/meters/REPLACEMENT/');
    expect(data.imports).toEqual([reading]);
  });

  it('retains data but blocks baseline estimates without verified holidays', async () => {
    setup({ region: false });

    expect(dataWarnings(await loadDataset(options, signal())).join()).toContain(
      'Bank holidays could not be verified',
    );
  });
});

it('infers bank holiday region from the registered meter GSP group', async () => {
  setup();

  const data = await loadDataset({ ...options, region: 'auto' }, signal());

  expect(data.holidayRegion).toBe('england-and-wales');
  expect(data.holidayRegionSource).toBe('Octopus grid supply point');
});

it('retains import-only results for an unknown GSP', async () => {
  setup({ gsp: '_Z' });

  const data = await loadDataset({ ...options, region: 'auto' }, signal());

  expect(data.holidayRegion).toBeUndefined();
  expect(dataWarnings(data).join()).toContain('Bank holidays could not be verified');
});

it('allows a manual override even for an unknown GSP', async () => {
  setup({ gsp: '_Z' });

  expect((await loadDataset(options, signal())).holidayRegionSource).toBe('Manual override');
});

describe('meter selection', () => {
  const point = (serials = ['OLD', 'NEW']) => ({
    mpan: '123',
    is_export: false,
    meters: serials.map((serial_number) => ({ serial_number })),
  });

  const oldReading = {
    ...reading,
    interval_start: '2025-01-01T00:00:00Z',
    interval_end: '2025-01-01T00:30:00Z',
  };

  function meterResponses(pages: Record<string, unknown[]>) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const serial = decodeURIComponent(url.split('/meters/')[1].split('/')[0]);

        return response(pages[serial].shift());
      }),
    );
  }

  it.each([
    ['OLD', 'NEW'],
    ['NEW', 'OLD'],
  ])(
    'selects the newest half-hourly meter regardless of account ordering (%s, %s)',
    async (first, second) => {
      meterResponses({
        OLD: [{ results: [oldReading], next: null }],
        NEW: [{ results: [reading], next: null }],
      });

      expect(await selectMeter('key', point([first, second]), signal())).toBe('NEW');

      for (const [url] of vi.mocked(fetch).mock.calls) {
        const params = new URL(String(url)).searchParams;

        expect(params.get('order_by')).toBe('-period');
        expect(params.has('period_from')).toBe(false);
        expect(params.has('period_to')).toBe(false);
      }
    },
  );

  it('ignores more recent daily or invalid readings, and accepts zero consumption', async () => {
    meterResponses({
      OLD: [
        {
          results: [
            { ...reading, interval_end: '2026-11-02T00:00:00Z' },
            { ...reading, consumption: -1 },
            {
              ...oldReading,
              interval_start: '2025-01-01T00:01:00Z',
              interval_end: '2025-01-01T00:31:00Z',
            },
          ],
          next: null,
        },
      ],
      NEW: [{ results: [{ ...oldReading, consumption: 0 }], next: null }],
    });

    expect(await selectMeter('key', point(), signal())).toBe('NEW');
  });

  it('checks the next page if the first has no half-hourly readings', async () => {
    meterResponses({
      OLD: [{ results: [oldReading], next: null }],
      NEW: [
        {
          results: [{ ...reading, interval_end: '2026-11-02T00:00:00Z' }],
          next: 'https://api.oegb-kraken.energy/v1/electricity-meter-points/123/meters/NEW/consumption/?page=2',
        },
        { results: [reading], next: null },
      ],
    });

    expect(await selectMeter('key', point(), signal())).toBe('NEW');
  });

  it('does not probe a single meter or duplicate serial entries', async () => {
    vi.stubGlobal('fetch', vi.fn());

    expect(await selectMeter('key', point(['ONE', 'ONE']), signal())).toBe('ONE');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('explains missing half-hourly data rather than guessing a meter', async () => {
    meterResponses({ OLD: [{ results: [], next: null }], NEW: [{ results: [], next: null }] });

    await expect(selectMeter('key', point(), signal())).rejects.toThrow('No half-hourly readings');
    await expect(selectMeter('key', point([]), signal())).rejects.toThrow('no electricity meter');
  });

  it('bounds meter-discovery pagination and refuses to guess after the limit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const next = new URL(url);

        next.searchParams.set(
          'page',
          String(
            decimal(next.searchParams.get('page') ?? 1)
              .plus(1)
              .toNumber(),
          ),
        );

        return response({ results: [], next: next.toString() });
      }),
    );

    await expect(selectMeter('key', point(), signal())).rejects.toThrow('pagination');
    expect(fetch).toHaveBeenCalledTimes(20); // At most ten pages for each of two candidates.
  });

  it.each([
    ['OLD', 'NEW'],
    ['NEW', 'OLD'],
  ])('skips a missing meter and selects the usable serial (%s, %s)', async (first, second) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/meters/OLD/')
          ? response({}, 404)
          : response({ results: [reading], next: null }),
      ),
    );

    expect(await selectMeter('key', point([first, second]), signal())).toBe('NEW');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not select a meter when every candidate returns 404', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({}, 404)));

    await expect(selectMeter('key', point(), signal())).rejects.toThrow('No half-hourly readings');
  });

  it('preserves cancellation when a candidate returns 404', async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        controller.abort();
        return response({}, 404);
      }),
    );

    await expect(selectMeter('key', point(), controller.signal)).rejects.toThrow('HTTP 404');
  });

  it.each([
    { status: 401, message: 'credentials' },
    { status: 403, message: 'credentials' },
    { status: 429, message: 'rate limit' },
    { status: 500, message: 'HTTP 500' },
  ])('does not ignore HTTP $status when another meter is usable', async ({ status, message }) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/meters/OLD/')
          ? response({}, status)
          : response({ results: [reading], next: null }),
      ),
    );

    await expect(selectMeter('key', point(), signal())).rejects.toThrow(message);
  });
});

it('returns all three session types and keeps their event days for baseline exclusions', async () => {
  const base: Session = {
    eventId: 100,
    startAt: '2026-10-15T17:00:00Z',
    endAt: '2026-10-15T18:00:00Z',
    eventType: 'TURN_DOWN',
    resultsStatus: 'SUCCESS',
    resultsSetAt: null,
    energyDeltaKwh: 0.5,
    baselineConsumptionDeltaKwh: 0.7,
    consumptionDeltaKwh: 0.2,
    rewardGivenInOctoPoints: 40,
  };

  setup({
    joinedEvents: [
      base,
      {
        ...base,
        eventId: 101,
        eventType: 'TURN_UP',
        startAt: '2026-10-16T17:00:00Z',
        endAt: '2026-10-16T18:00:00Z',
      },
      {
        ...base,
        eventId: 102,
        eventType: 'WEEKEND_HAPPY_HOUR',
        startAt: '2026-10-17T17:00:00Z',
        endAt: '2026-10-17T18:00:00Z',
      },
    ],
  });

  const data = await loadDataset(options, signal());

  expect(data.sessions.map((session) => session.eventType)).toEqual([
    'TURN_DOWN',
    'TURN_UP',
    'WEEKEND_HAPPY_HOUR',
  ]);
  expect(data.eventDays).toEqual(
    expect.arrayContaining(['2026-10-15', '2026-10-16', '2026-10-17']),
  );
});

it('keeps meter results available when the account holder profile is unavailable', async () => {
  setup({ profileUnavailable: true });

  const data = await loadDataset(options, signal());

  expect(data.accountNumber).toBe('A-123');
  expect(data.accountHolderName).toBeNull();
  expect(data.imports).toHaveLength(1);
});

it('handles a missing or blank billing name without inventing a name', async () => {
  setup({ holderName: '   ' });

  expect((await loadDataset(options, signal())).accountHolderName).toBeNull();
});

it.each([80, 0, null, undefined, -1, 'invalid'])(
  'matches reward rates by event ID and tolerates absent or invalid metadata (%s)',
  async (rewardRate) => {
    const session: Session = {
      eventId: 1,
      startAt: '2026-10-15T17:00:00Z',
      endAt: '2026-10-15T18:00:00Z',
      eventType: 'TURN_DOWN',
      resultsStatus: 'SUCCESS',
      resultsSetAt: null,
      energyDeltaKwh: 1,
      baselineConsumptionDeltaKwh: 2,
      consumptionDeltaKwh: 1,
      rewardGivenInOctoPoints: 999,
    };

    setup({ rewardRate, joinedEvents: [session, { ...session, eventId: 99 }] });

    const data = await loadDataset(options, signal());

    expect(data.sessions.find((s) => s.eventId === 1)?.rewardPerKwhInOctoPoints).toBe(
      typeof rewardRate === 'number' && rewardRate >= 0 ? rewardRate : null,
    );
    expect(data.sessions.find((s) => s.eventId === 99)?.rewardPerKwhInOctoPoints).toBeNull();
    expect(data.imports).toHaveLength(1);

    const request = vi.mocked(fetch).mock.calls.find((call) => call[0] === GRAPHQL)!;

    expect(JSON.parse(request[1]!.body as string).query).toContain('rewardPerKwhInOctoPoints');
  },
);

const happyHour: Session = {
  eventId: 2,
  startAt: reading.interval_start,
  endAt: reading.interval_end,
  eventType: 'WEEKEND_HAPPY_HOUR',
  resultsStatus: 'SUCCESS',
  resultsSetAt: null,
  energyDeltaKwh: null,
  baselineConsumptionDeltaKwh: null,
  consumptionDeltaKwh: null,
  rewardGivenInOctoPoints: null,
  energyUsedInKwh: 0.2,
  rewardGivenInPence: 4,
};

it.each(['discovery', 'readings'] as const)(
  'preserves Happy Hours when export %s fails',
  async (exportFailure) => {
    setup({
      exports: true,
      exportFailure,
      joinedEvents: [happyHour, { ...happyHour, eventId: 3, eventType: 'TURN_DOWN' }],
    });

    const data = await loadDataset(options, signal());

    expect(data.baselineIssues).toContain('exports');
    expect(data.exports).toEqual([]); // Unknown exports must never become zero-export data.

    const results = calculateAll(data);

    expect(results.find((r) => r.session.eventId === 2)).toMatchObject({
      actual: decimal(0.2),
      rewarded: decimal(0.2),
      state: 'match',
    });
    expect(results.find((r) => r.session.eventId === 3)?.rewarded).toBeNull();
    expect(dataWarnings(data).join()).toContain('Linked export readings could not be loaded');
  },
);

it('preserves Happy Hours when the holiday service is unavailable', async () => {
  setup({ holidayFailure: true, joinedEvents: [happyHour] });

  const data = await loadDataset(options, signal());

  expect(dataWarnings(data).join()).toContain('Bank holidays could not be verified');
  expect(calculateAll(data)[0]).toMatchObject({
    actual: decimal(0.2),
    rewarded: decimal(0.2),
    state: 'match',
  });
});

it('propagates cancellation of an optional dependency instead of returning partial data', async () => {
  setup({ joinedEvents: [happyHour] });

  const controller = new AbortController();
  const ordinaryFetch = vi.mocked(fetch).getMockImplementation()!;

  vi.mocked(fetch).mockImplementation(async (input, init) => {
    if (String(input).includes('gov.uk')) {
      controller.abort();

      throw new DOMException('Cancelled', 'AbortError');
    }

    return ordinaryFetch(input, init);
  });

  await expect(loadDataset(options, controller.signal)).rejects.toThrow('Cancelled');
});

it('refreshes the selected meter when newer half-hour readings arrive on another serial', async () => {
  const meterReadings = {
    ABC: [reading],
    REPLACEMENT: [
      { ...reading, interval_start: '2026-10-31T00:00:00Z', interval_end: '2026-10-31T00:30:00Z' },
    ],
  };
  const calls = setup({ meters: 2, meterReadings });

  localStorage.setItem('session-lens.api-key', 'test-key');
  localStorage.setItem('session-lens.account-number', 'A-123');
  render(createElement(App));

  const user = userEvent.setup();
  const refresh = await screen.findByRole('button', { name: 'Refresh results' });

  await waitFor(() => expect(refresh).toBeEnabled());
  expect(screen.getByText(/Import meter: ABC/)).toBeInTheDocument();

  meterReadings.REPLACEMENT = [
    { ...reading, interval_start: '2026-11-02T00:00:00Z', interval_end: '2026-11-02T00:30:00Z' },
  ];
  await user.click(refresh);

  await waitFor(() => expect(screen.getByText(/Import meter: REPLACEMENT/)).toBeInTheDocument());
  const historyCalls = calls.filter((url) => url.includes('period_from='));
  const probeCalls = calls.filter((url) => url.includes('page_size=100'));

  expect(probeCalls).toHaveLength(0);
  expect(historyCalls).toHaveLength(4);
  expect(historyCalls.filter((url) => url.includes('/meters/ABC/'))).toHaveLength(2);
  expect(historyCalls.filter((url) => url.includes('/meters/REPLACEMENT/'))).toHaveLength(2);
});

it('keeps estimates stable when the range starts before the oldest event in a complete calendar', async () => {
  const demo = demoDataset();

  setup({ joinedEvents: demo.sessions, meterReadings: { ABC: demo.imports } });

  const today = todayInLondon();

  const narrow = await loadDataset(
    { ...options, from: today.subtract({ days: 30 }).toString(), to: today.toString() },
    signal(),
  );

  const wide = await loadDataset(
    { ...options, from: '2025-12-01', to: today.toString() },
    signal(),
  );

  expect(wide.baselineIssues).toEqual([]);
  expect(calculateAll(narrow)[0].rewarded).not.toBeNull();
  expect(calculateAll(wide)).toEqual(calculateAll(narrow));
});

it.each(['TURN_DOWN', 'TURN_UP'] as const)(
  'loads and displays an upcoming %s baseline for a connected account',
  async (eventType) => {
    vi.spyOn(Temporal.Now, 'instant').mockReturnValue(
      Temporal.Instant.from('2026-11-01T17:00:00Z'),
    );
    try {
      const base: Session = {
        ...demoDataset().sessions[0],
        eventType,
        resultsStatus: 'UPCOMING',
      };
      const joinedEvents = [
        ['2026-11-01T15:00:00Z', '2026-11-01T16:00:00Z'],
        ['2026-11-01T16:30:00Z', '2026-11-01T17:30:00Z'],
        ['2026-11-01T18:00:00Z', '2026-11-01T19:00:00Z'],
        ['2026-11-02T18:00:00Z', '2026-11-02T19:00:00Z'],
        ['2026-11-03T18:00:00Z', '2026-11-03T19:00:00Z'],
      ].map(([startAt, endAt], index) => ({
        ...base,
        eventId: decimal(10).plus(index).toNumber(),
        startAt,
        endAt,
      }));
      const referenceDates = [
        '2026-10-30',
        '2026-10-29',
        '2026-10-28',
        '2026-10-27',
        '2026-10-26',
        '2026-10-23',
        '2026-10-22',
        '2026-10-21',
        '2026-10-20',
        '2026-10-19',
      ];
      const history = referenceDates.flatMap((date) =>
        [0, 30].map((minute) => {
          const start = midnight(date).with({ hour: 18, minute });
          return {
            interval_start: iso(start),
            interval_end: iso(start.add({ minutes: 30 })),
            consumption: 0.6,
          };
        }),
      );
      setup({ joinedEvents, meterReadings: { ABC: history } });
      const data = await loadDataset(
        { ...options, from: '2026-11-01', to: '2026-11-02' },
        signal(),
      );
      expect(data.sessions.map((s) => s.eventId)).toEqual([10, 11, 12, 13]);
      const upcoming = calculateAll(data).find((r) => r.session.eventId === 13)!;
      expect(upcoming.baseline?.toNumber()).toBeCloseTo(1.2);
      expect(upcoming.actual).toBeNull();
      expect(upcoming.rewarded).toBeNull();
      expect(upcoming.issues).toEqual(['2 session half-hour reading(s) missing or invalid.']);

      // Exercise the normal App and real loader, with only network responses mocked.
      localStorage.setItem('session-lens.api-key', 'test-key');
      localStorage.setItem('session-lens.account-number', 'A-123');
      render(createElement(App));
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Custom dates' }));
      fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-01' } });
      expect(screen.getByLabelText('To')).not.toHaveAttribute('max');
      fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-11-02' } });
      await user.click(screen.getByRole('button', { name: 'Apply dates' }));
      if (eventType === 'TURN_UP') await user.click(screen.getByRole('tab', { name: 'Power up' }));
      const toggle = await screen.findByRole('button', {
        name: /Readings for Power (down|up) 2 Nov 2026/,
      });
      const row = toggle.closest('tr')!;
      const indicator = within(row).getByRole('button', { name: 'Session has not ended yet' });
      await user.click(indicator);
      expect(screen.getByRole('tooltip')).toHaveTextContent('You can inspect your baseline');
      await user.click(toggle);
      const summary = screen.getByRole('region', { name: 'Calculation summary' });
      expect(within(summary).getAllByText('0.600')).toHaveLength(2);
      expect(screen.getByText('2 session half-hour reading(s) missing or invalid.')).toBeVisible();
      expect(summary).toHaveTextContent('This estimate is incomplete.');
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([false, true])(
  'renders exact reference means via the default App/API path (%s)',
  async (uniform) => {
    vi.spyOn(Temporal.Now, 'instant').mockReturnValue(
      Temporal.Instant.from('2026-11-06T12:00:00Z'),
    );
    vi.spyOn(Temporal.Now, 'plainDateISO').mockReturnValue(Temporal.PlainDate.from('2026-11-06'));
    const data = precisionFixture(uniform);
    setup({ joinedEvents: data.sessions, meterReadings: { ABC: data.imports }, rewardRate: '80' });
    localStorage.setItem('session-lens.api-key', 'synthetic-key');
    localStorage.setItem('session-lens.account-number', 'A-123');
    render(createElement(App));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Readings for/ }));
    const summary = screen.getByRole('region', { name: 'Calculation summary' });
    expect(within(summary).getByText('All values in kWh')).toBeVisible();
    expect(within(summary).getByText('Baseline').closest('dl')).toHaveTextContent('Baseline0.101');
    expect(screen.getByRole('group', { name: 'Session energy total' })).toHaveTextContent(
      'Total shifted for rewards0.101 kWh',
    );
    await user.click(screen.getByRole('tab', { name: 'Baseline' }));
    const references = screen.getByRole('table', { name: 'Readings used for baseline' });
    expect(
      within(references).getByRole('row', { name: 'Average for this half-hour 0.101' }),
    ).toBeVisible();
    await user.click(screen.getByRole('tab', { name: 'Octopoints' }));
    expect(
      screen.getByRole('row', {
        name: 'Shifted energy × session rate 0.1005 kWh × 80 points/kWh 8.04 points',
      }),
    ).toBeVisible();
    expect(screen.getByRole('region', { name: 'Octopoints estimate' })).toHaveTextContent(
      '0 Octopoints. Matches Octopus.',
    );
  },
);

it('fills a missing baseline day from Home Mini telemetry and marks it provisional in the App', async () => {
  vi.spyOn(Temporal.Now, 'instant').mockReturnValue(Temporal.Instant.from('2026-11-06T12:00:00Z'));
  vi.spyOn(Temporal.Now, 'plainDateISO').mockReturnValue(Temporal.PlainDate.from('2026-11-06'));
  const data = precisionFixture(true);
  const missingDay = '2026-11-04';
  const missingReading = data.imports.find((r) => r.interval_start.startsWith(missingDay))!;
  const standardReadings = data.imports.filter((r) => !r.interval_start.startsWith(missingDay));

  setup({
    joinedEvents: data.sessions,
    meterReadings: { ABC: standardReadings },
    rewardRate: '80',
    homeMiniTelemetry: {
      [missingDay]: [{ readAt: missingReading.interval_start, consumptionDelta: '100.5' }],
    },
  });
  localStorage.setItem('session-lens.api-key', 'synthetic-key');
  localStorage.setItem('session-lens.account-number', 'A-123');
  render(createElement(App));
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: /Readings for/ }));
  await user.click(screen.getByRole('tab', { name: 'Baseline' }));

  const references = screen.getByRole('table', { name: 'Readings used for baseline' });
  const rows = within(references).getAllByRole('row');
  expect(within(rows[1]).getByText('4 Nov 2026')).toBeVisible();
  expect(await within(rows[1]).findByText('0.101')).toBeVisible();
  expect(within(rows[1]).getByRole('button', { name: 'Provisional reading' })).toBeVisible();
  expect(within(rows[2]).queryByRole('button', { name: 'Provisional reading' })).toBeNull();
  expect(
    within(rows[rows.length - 1]).getByRole('button', { name: 'Provisional reading' }),
  ).toBeVisible();
});

it('loads usable results in the default App when another import serial returns 404', async () => {
  vi.spyOn(Temporal.Now, 'instant').mockReturnValue(Temporal.Instant.from('2026-11-06T12:00:00Z'));
  vi.spyOn(Temporal.Now, 'plainDateISO').mockReturnValue(Temporal.PlainDate.from('2026-11-06'));
  const data = precisionFixture(false);
  const calls = setup({
    meters: 2,
    joinedEvents: data.sessions,
    meterReadings: { REPLACEMENT: data.imports },
    rewardRate: '80',
  });
  const ordinaryFetch = vi.mocked(fetch).getMockImplementation();
  if (!ordinaryFetch) throw new Error('Missing fetch mock');
  vi.mocked(fetch).mockImplementation(async (input, init) =>
    String(input).includes('/meters/ABC/') ? response({}, 404) : ordinaryFetch(input, init),
  );
  localStorage.setItem('session-lens.api-key', 'synthetic-key');
  localStorage.setItem('session-lens.account-number', 'A-123');

  render(createElement(App));
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: /Readings for/ }));

  expect(screen.getByText(/Import meter: REPLACEMENT/)).toBeVisible();
  const summary = screen.getByRole('region', { name: 'Calculation summary' });
  expect(within(summary).getByText('All values in kWh')).toBeVisible();
  expect(within(summary).getByText('Baseline').closest('dl')).toHaveTextContent('Baseline0.101');
  expect(screen.getByRole('button', { name: 'Refresh results' })).toBeEnabled();
  expect(calls.filter((url) => url.includes('period_from='))).toHaveLength(1);
  expect(calls.find((url) => url.includes('period_from='))).toContain('/meters/REPLACEMENT/');
  expect(screen.queryByText(/Service returned HTTP 404/)).not.toBeInTheDocument();
});

it.each([0, 1, 1234])(
  'shows an account-wide Happy Hours balance of %s through the normal App',
  async (tokenBalance) => {
    setup({ tokenBalance });
    localStorage.setItem('session-lens.api-key', 'test-key');
    localStorage.setItem('session-lens.account-number', 'A-123');
    render(createElement(App));

    const tab = await screen.findByRole('tab', { name: 'Happy Hours' });
    await waitFor(() =>
      expect(
        within(tab).getByText(tokenBalance === 1234 ? '1,234' : String(tokenBalance)),
      ).toBeInTheDocument(),
    );
    expect(tab).toHaveAccessibleDescription(
      `${tokenBalance === 1234 ? '1,234' : String(tokenBalance)} Happy Hours ${tokenBalance === 1 ? 'token' : 'tokens'} available. Account balance, independent of the selected dates.`,
    );
    await userEvent.click(tab);
    expect(screen.getByRole('table', { name: 'Happy Hours session history' })).toBeInTheDocument();
    expect(tab).toHaveTextContent(
      tokenBalance === 1
        ? '1 token'
        : `${tokenBalance === 1234 ? '1,234' : String(tokenBalance)} tokens`,
    );
  },
);

it('keeps session results usable when loading tokens fails', async () => {
  setup({ tokenFailure: true, joinedEvents: demoDataset().sessions });
  localStorage.setItem('session-lens.api-key', 'test-key');
  localStorage.setItem('session-lens.account-number', 'A-123');
  render(createElement(App));

  const tab = await screen.findByRole('tab', { name: 'Happy Hours' });
  await waitFor(() =>
    expect(tab).toHaveAccessibleDescription(
      'Happy Hours token balance unavailable. Refresh results to try again.',
    ),
  );
  expect(screen.getByRole('table', { name: 'Power down session history' })).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByRole('tab', { name: 'Happy Hours' })).toHaveTextContent('••• tokens');
});

it('loads Happy Hours token balance inside Sessions without a separate token request', async () => {
  setup({ tokenBalance: 4, joinedEvents: demoDataset().sessions });
  const ordinaryFetch = vi.mocked(fetch).getMockImplementation();
  if (!ordinaryFetch) throw new Error('Expected fetch fixture');
  let separateTokenRequests = 0;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    if (String(init?.body).includes('HappyHourTokens')) {
      separateTokenRequests = decimal(separateTokenRequests).plus(1).toNumber();
    }
    return ordinaryFetch(input, init);
  });
  localStorage.setItem('session-lens.api-key', 'test-key');
  localStorage.setItem('session-lens.account-number', 'A-123');
  render(createElement(App));

  expect(
    await screen.findByRole('table', { name: 'Power down session history' }),
  ).toBeInTheDocument();
  const tab = screen.getByRole('tab', { name: 'Happy Hours' });
  expect(tab).toHaveTextContent('4 tokens');
  expect(separateTokenRequests).toBe(0);
});

it('starts holiday fetches before Kraken token auth finishes, isolates AccountContext partial errors, and falls back to REST account lookup', async () => {
  setup({ joinedEvents: [] });
  const ordinaryFetch = vi.mocked(fetch).getMockImplementation();
  if (!ordinaryFetch) throw new Error('Expected fetch fixture');

  let releaseToken: (res: Response) => void = () => {};
  const startedBeforeToken: string[] = [];
  let restAccountCalls = 0;

  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = String(input);
    const body = String(init?.body ?? '');
    if (url === AUTH && body.includes('obtainKrakenToken')) {
      return new Promise<Response>((resolve) => {
        releaseToken = resolve;
      });
    }
    if (url.includes('bank-holidays.json')) {
      startedBeforeToken.push(url);
    }
    if (url.includes('accounts/')) {
      restAccountCalls = decimal(restAccountCalls).plus(1).toNumber();
    }
    if (url === AUTH && body.includes('AccountContext')) {
      return response({
        data: {
          account: {
            number: 'A-123',
            billingName: 'Test Holder',
            properties: null,
          },
        },
        errors: [{ path: ['account', 'properties'], message: 'Properties error' }],
      });
    }
    return ordinaryFetch(input, init);
  });

  const pending = loadDataset(options, signal());
  await waitFor(() => expect(startedBeforeToken).toHaveLength(1));
  releaseToken(response({ data: { obtainKrakenToken: { token: 'jwt' } } }));

  const data = await pending;
  expect(data.accountHolderName).toBe('Test Holder');
  expect(restAccountCalls).toBe(1);
});

it('reuses account snapshot and covered readings on range changes, shares one Kraken token, and caches bank holidays for 1 hour', async () => {
  let now = Temporal.Instant.from('2026-11-29T12:00:00Z');
  vi.spyOn(Temporal.Now, 'instant').mockImplementation(() => now);
  vi.spyOn(Temporal.Now, 'plainDateISO').mockReturnValue(Temporal.PlainDate.from('2026-11-29'));

  setup({ joinedEvents: demoDataset().sessions });
  const ordinaryFetch = vi.mocked(fetch).getMockImplementation();
  if (!ordinaryFetch) throw new Error('Expected fetch fixture');

  let tokenCalls = 0;
  let holidayCalls = 0;
  let accountContextCalls = 0;
  let sessionsCalls = 0;
  let consumptionCalls = 0;
  let homeMiniDeviceCalls = 0;

  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = String(input);
    const body = String(init?.body ?? '');
    if (url === AUTH && body.includes('obtainKrakenToken')) {
      tokenCalls = decimal(tokenCalls).plus(1).toNumber();
    }
    if (url === AUTH && body.includes('AccountContext')) {
      accountContextCalls = decimal(accountContextCalls).plus(1).toNumber();
    }
    if (url === GRAPHQL && body.includes('Sessions')) {
      sessionsCalls = decimal(sessionsCalls).plus(1).toNumber();
    }
    if (url.includes('/consumption/')) {
      consumptionCalls = decimal(consumptionCalls).plus(1).toNumber();
    }
    if (url === AUTH && body.includes('HomeMiniDevices')) {
      homeMiniDeviceCalls = decimal(homeMiniDeviceCalls).plus(1).toNumber();
    }
    if (url.includes('bank-holidays.json')) {
      holidayCalls = decimal(holidayCalls).plus(1).toNumber();
    }
    return ordinaryFetch(input, init);
  });

  localStorage.setItem('session-lens.api-key', 'test-key');
  localStorage.setItem('session-lens.account-number', 'A-123');
  render(createElement(App));

  const tab = await screen.findByRole('tab', { name: 'Happy Hours' });
  await waitFor(() => expect(tab).toHaveTextContent('3 tokens'));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Refresh results' })).toBeEnabled(),
  );
  expect(tokenCalls).toBe(1);
  expect(holidayCalls).toBe(1);
  expect(accountContextCalls).toBe(1);
  expect(sessionsCalls).toBe(1);
  expect(consumptionCalls).toBe(1);
  expect(homeMiniDeviceCalls).toBe(0);

  await userEvent.click(screen.getByRole('button', { name: 'Custom dates' }));
  fireEvent.change(screen.getByLabelText('From'), {
    target: { value: '2026-11-05' },
  });
  fireEvent.change(screen.getByLabelText('To'), {
    target: { value: '2026-11-20' },
  });
  await userEvent.click(screen.getByRole('button', { name: 'Apply dates' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Refresh results' })).toBeEnabled(),
  );

  expect(accountContextCalls).toBe(1);
  expect(sessionsCalls).toBe(1);
  expect(consumptionCalls).toBe(1);
  expect(tokenCalls).toBe(1);
  expect(holidayCalls).toBe(1);

  await userEvent.click(screen.getByRole('button', { name: 'Custom dates' }));
  fireEvent.change(screen.getByLabelText('From'), {
    target: { value: '2026-09-01' },
  });
  await userEvent.click(screen.getByRole('button', { name: 'Apply dates' }));
  await waitFor(() => expect(consumptionCalls).toBe(2));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Refresh results' })).toBeEnabled(),
  );
  expect(accountContextCalls).toBe(1);
  expect(sessionsCalls).toBe(1);

  now = now.add({ hours: 1, seconds: 1 });
  await userEvent.click(screen.getByRole('button', { name: 'Refresh results' }));
  await waitFor(() => expect(accountContextCalls).toBe(2));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Refresh results' })).toBeEnabled(),
  );

  expect(holidayCalls).toBe(2);
});

it('renders standard results while Home Mini telemetry is stalled, merges when ready, and replaces fallbacks on refresh', async () => {
  vi.spyOn(Temporal.Now, 'instant').mockReturnValue(Temporal.Instant.from('2026-11-06T12:00:00Z'));
  vi.spyOn(Temporal.Now, 'plainDateISO').mockReturnValue(Temporal.PlainDate.from('2026-11-06'));

  const data = precisionFixture(true);
  const missingDay = '2026-11-04';
  const missingReading = data.imports.find((r) => r.interval_start.startsWith(missingDay))!;
  const standardWithoutDay = data.imports.filter((r) => !r.interval_start.startsWith(missingDay));
  let standardReadings = standardWithoutDay;

  setup({
    joinedEvents: data.sessions,
    meterReadings: { ABC: standardWithoutDay },
    rewardRate: '80',
    homeMiniTelemetry: {
      [missingDay]: [{ readAt: missingReading.interval_start, consumptionDelta: '100.5' }],
    },
  });
  const ordinaryFetch = vi.mocked(fetch).getMockImplementation();
  if (!ordinaryFetch) throw new Error('Expected fetch fixture');

  const releaseHomeMini: ((res: Response) => void)[] = [];
  let stalledSignal: AbortSignal | undefined;
  let stallNextHomeMini = true;

  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = String(input);
    const body = String(init?.body ?? '');
    if (url.includes('/consumption/')) {
      return response({ results: standardReadings, next: null });
    }
    if (url === AUTH && body.includes('HomeMiniReadings') && stallNextHomeMini) {
      stalledSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve, reject) => {
        releaseHomeMini.push(resolve);
        stalledSignal?.addEventListener('abort', () => reject(new Error('Aborted')), {
          once: true,
        });
      });
    }
    return ordinaryFetch(input, init);
  });

  localStorage.setItem('session-lens.api-key', 'synthetic-key');
  localStorage.setItem('session-lens.account-number', 'A-123');
  render(createElement(App));

  expect(
    await screen.findByRole('table', { name: 'Power down session history' }),
  ).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Refresh results' })).toBeEnabled();
  expect(screen.getByRole('status')).toHaveTextContent(
    'Checking Octopus Home Mini for recent missing readings…',
  );
  expect(screen.queryByRole('button', { name: 'Provisional reading' })).toBeNull();

  await userEvent.click(screen.getByText('Missing data?'));
  expect(screen.getAllByRole('cell', { name: 'Checking…' }).length).toBeGreaterThan(0);

  stallNextHomeMini = false;
  for (const release of releaseHomeMini) {
    release(
      response({
        data: {
          smartMeterTelemetry: [
            { readAt: missingReading.interval_start, consumptionDelta: '100.5' },
          ],
        },
      }),
    );
  }

  await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
  expect(screen.getAllByRole('button', { name: 'Provisional reading' }).length).toBeGreaterThan(0);

  standardReadings = data.imports;
  await userEvent.click(screen.getByRole('button', { name: 'Refresh results' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Refresh results' })).toBeEnabled(),
  );
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Provisional reading' })).toBeNull(),
  );
});

it('cancels in-flight Home Mini telemetry on refresh and suppresses the empty-meter banner while Home Mini loads', async () => {
  vi.spyOn(Temporal.Now, 'instant').mockReturnValue(Temporal.Instant.from('2026-11-06T12:00:00Z'));
  vi.spyOn(Temporal.Now, 'plainDateISO').mockReturnValue(Temporal.PlainDate.from('2026-11-06'));

  const data = precisionFixture(true);
  setup({
    joinedEvents: data.sessions,
    meterReadings: { ABC: [] },
    rewardRate: '80',
    homeMiniTelemetry: {
      '2026-11-05': [{ readAt: '2026-11-05T17:00:00Z', consumptionDelta: '100' }],
    },
  });
  const ordinaryFetch = vi.mocked(fetch).getMockImplementation();
  if (!ordinaryFetch) throw new Error('Expected fetch fixture');

  let firstHomeMiniSignal: AbortSignal | undefined;
  let stallHomeMini = true;

  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = String(input);
    const body = String(init?.body ?? '');
    if (url === AUTH && body.includes('HomeMiniReadings') && stallHomeMini) {
      firstHomeMiniSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        firstHomeMiniSignal?.addEventListener('abort', () => reject(new Error('Aborted')), {
          once: true,
        });
      });
    }
    return ordinaryFetch(input, init);
  });

  localStorage.setItem('session-lens.api-key', 'synthetic-key');
  localStorage.setItem('session-lens.account-number', 'A-123');
  render(createElement(App));

  expect(
    await screen.findByText('Checking Octopus Home Mini for recent missing readings…'),
  ).toBeVisible();
  expect(screen.getByRole('status')).toHaveTextContent(
    'Checking Octopus Home Mini for recent missing readings…',
  );
  expect(screen.queryByText('Half-hourly readings are needed')).not.toBeInTheDocument();

  stallHomeMini = false;
  await userEvent.click(screen.getByRole('button', { name: 'Refresh results' }));
  await waitFor(() => expect(firstHomeMiniSignal?.aborted).toBe(true));
  await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
  expect(screen.queryByText('Half-hourly readings are needed')).not.toBeInTheDocument();
});

it('reuses a single Kraken token across multi-day Home Mini telemetry in direct loadDataset calls', async () => {
  vi.spyOn(Temporal.Now, 'instant').mockReturnValue(Temporal.Instant.from('2026-11-06T12:00:00Z'));
  vi.spyOn(Temporal.Now, 'plainDateISO').mockReturnValue(Temporal.PlainDate.from('2026-11-06'));

  setup({
    joinedEvents: [],
    meterReadings: { ABC: [] },
    homeMiniTelemetry: {
      '2026-11-05': [{ readAt: '2026-11-05T00:00:00Z', consumptionDelta: '100' }],
      '2026-11-04': [{ readAt: '2026-11-04T00:00:00Z', consumptionDelta: '200' }],
    },
  });
  const ordinaryFetch = vi.mocked(fetch).getMockImplementation();
  if (!ordinaryFetch) throw new Error('Expected fetch fixture');

  let tokenCalls = 0;
  let telemetryCalls = 0;

  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = String(input);
    const body = String(init?.body ?? '');
    if (url === AUTH && body.includes('obtainKrakenToken')) {
      tokenCalls = decimal(tokenCalls).plus(1).toNumber();
    }
    if (url === AUTH && body.includes('HomeMiniReadings')) {
      telemetryCalls = decimal(telemetryCalls).plus(1).toNumber();
    }
    return ordinaryFetch(input, init);
  });

  const result = await loadDataset({ ...options, from: '2026-11-04', to: '2026-11-05' }, signal());
  expect(telemetryCalls).toBeGreaterThan(1);
  expect(tokenCalls).toBe(1);
  expect(result.imports.filter((r) => r.source === 'home-mini')).toHaveLength(2);
});

it('keeps Home Mini loading when re-applying the active range, cancels on range change or forget, and surfaces partial-failure warnings', async () => {
  vi.spyOn(Temporal.Now, 'instant').mockReturnValue(Temporal.Instant.from('2026-11-06T12:00:00Z'));
  vi.spyOn(Temporal.Now, 'plainDateISO').mockReturnValue(Temporal.PlainDate.from('2026-11-06'));

  const data = precisionFixture(true);
  const missingDay = '2026-11-04';
  const missingReading = data.imports.find((r) => r.interval_start.startsWith(missingDay))!;
  const standardWithoutDay = data.imports.filter(
    (r) => !r.interval_start.startsWith(missingDay) && !r.interval_start.startsWith('2026-11-05'),
  );

  setup({
    joinedEvents: data.sessions,
    meterReadings: { ABC: standardWithoutDay },
    rewardRate: '80',
    homeMiniTelemetry: {
      '2026-11-05': [{ readAt: '2026-11-05T17:00:00Z', consumptionDelta: '100' }],
      [missingDay]: [{ readAt: missingReading.interval_start, consumptionDelta: '100.5' }],
    },
  });
  const ordinaryFetch = vi.mocked(fetch).getMockImplementation();
  if (!ordinaryFetch) throw new Error('Expected fetch fixture');

  const homeMiniSignals: (AbortSignal | undefined)[] = [];
  let releaseFirstHomeMini: ((res: Response) => void) | null = null;
  let mode: 'stall-first-then-fail-second' | 'stall-forever' = 'stall-first-then-fail-second';
  let telemetryCallCount = 0;

  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = String(input);
    const body = String(init?.body ?? '');
    if (url === AUTH && body.includes('HomeMiniReadings')) {
      telemetryCallCount = decimal(telemetryCallCount).plus(1).toNumber();
      const requestSignal = init?.signal ?? undefined;
      homeMiniSignals.push(requestSignal);

      if (mode === 'stall-forever') {
        return new Promise<Response>((_resolve, reject) => {
          requestSignal?.addEventListener('abort', () => reject(new Error('Aborted')), {
            once: true,
          });
        });
      }

      if (telemetryCallCount === 1) {
        return new Promise<Response>((resolve, reject) => {
          releaseFirstHomeMini = resolve;
          requestSignal?.addEventListener('abort', () => reject(new Error('Aborted')), {
            once: true,
          });
        });
      }

      return response({ errors: [{ message: 'Rate limited' }] });
    }
    return ordinaryFetch(input, init);
  });

  localStorage.setItem('session-lens.api-key', 'synthetic-key');
  localStorage.setItem('session-lens.account-number', 'A-123');
  render(createElement(App));

  expect(
    await screen.findByText('Checking Octopus Home Mini for recent missing readings…'),
  ).toBeVisible();
  expect(homeMiniSignals[0]?.aborted).toBe(false);

  await userEvent.click(screen.getByRole('button', { name: 'Last 30 days' }));
  expect(homeMiniSignals[0]?.aborted).toBe(false);
  expect(screen.getByText('Checking Octopus Home Mini for recent missing readings…')).toBeVisible();

  releaseFirstHomeMini!(
    response({
      data: {
        smartMeterTelemetry: [{ readAt: '2026-11-05T17:00:00Z', consumptionDelta: '100' }],
      },
    }),
  );

  await waitFor(() =>
    expect(
      screen.queryByText('Checking Octopus Home Mini for recent missing readings…'),
    ).not.toBeInTheDocument(),
  );
  await userEvent.click(screen.getByText('Missing data?'));
  expect(
    screen.getByText(
      'Home Mini fallback could not be loaded completely. Standard meter readings are still used.',
    ),
  ).toBeVisible();

  mode = 'stall-forever';
  await userEvent.click(screen.getByRole('button', { name: 'Custom dates' }));
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-10-15' } });
  await userEvent.click(screen.getByRole('button', { name: 'Apply dates' }));
  expect(
    await screen.findByText('Checking Octopus Home Mini for recent missing readings…'),
  ).toBeVisible();

  const customRangeSignal = homeMiniSignals.at(-1);
  expect(customRangeSignal?.aborted).toBe(false);

  await userEvent.click(screen.getByRole('button', { name: 'Last 30 days' }));
  await waitFor(() => expect(customRangeSignal?.aborted).toBe(true));

  await userEvent.click(screen.getByRole('button', { name: 'Custom dates' }));
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-10-12' } });
  await userEvent.click(screen.getByRole('button', { name: 'Apply dates' }));
  expect(
    await screen.findByText('Checking Octopus Home Mini for recent missing readings…'),
  ).toBeVisible();
  const forgetSignal = homeMiniSignals.at(-1);
  expect(forgetSignal?.aborted).toBe(false);

  await userEvent.click(screen.getByRole('button', { name: 'Forget account' }));
  await waitFor(() => expect(forgetSignal?.aborted).toBe(true));
  expect(screen.getByText('No account loaded')).toBeVisible();
});

describe('reading span helpers', () => {
  it('merges overlapping and adjacent spans and subtracts covered ranges', () => {
    expect(
      mergeSpans([
        [200, 300],
        [100, 200],
        [400, 500],
        [450, 600],
      ]),
    ).toEqual([
      [100, 300],
      [400, 600],
    ]);

    expect(
      subtractCoveredSpans({
        start: 50,
        end: 700,
        covered: [
          [100, 300],
          [400, 600],
        ],
      }),
    ).toEqual([
      [50, 100],
      [300, 400],
      [600, 700],
    ]);

    expect(subtractCoveredSpans({ start: 100, end: 300, covered: [[100, 300]] })).toEqual([]);
  });

  it('replaces readings strictly inside a refreshed span while keeping outside readings', () => {
    const existing: Reading[] = [
      {
        interval_start: '2026-11-28T00:00:00Z',
        interval_end: '2026-11-28T00:30:00Z',
        consumption: '0.1',
      },
      {
        interval_start: '2026-11-29T00:00:00Z',
        interval_end: '2026-11-29T00:30:00Z',
        consumption: '0.2',
      },
    ];
    const incoming: Reading[] = [
      {
        interval_start: '2026-11-28T00:00:00Z',
        interval_end: '2026-11-28T00:30:00Z',
        consumption: '0.1',
      },
      {
        interval_start: '2026-11-29T00:00:00Z',
        interval_end: '2026-11-29T00:30:00Z',
        consumption: '0.35',
      },
    ];

    expect(
      mergeSpanReadings({
        existing,
        incoming,
        spanStart: Temporal.Instant.from('2026-11-29T00:00:00Z').epochMilliseconds,
        spanEnd: Temporal.Instant.from('2026-11-30T00:00:00Z').epochMilliseconds,
      }),
    ).toEqual([existing[0], incoming[1]]);
  });

  it('requests uncovered spans plus recent missing gaps during incremental sync', () => {
    const start = Temporal.Instant.from('2026-11-20T00:00:00Z').epochMilliseconds;
    const mid = Temporal.Instant.from('2026-11-29T00:00:00Z').epochMilliseconds;
    const end = Temporal.Instant.from('2026-12-01T00:00:00Z').epochMilliseconds;
    const now = Temporal.Instant.from('2026-11-30T11:00:00Z').epochMilliseconds;

    const readings: Reading[] = [];
    for (let t = start; t < mid; t = decimal(t).plus(1_800_000).toNumber()) {
      readings.push({
        interval_start: Temporal.Instant.fromEpochMilliseconds(t).toString(),
        interval_end: Temporal.Instant.fromEpochMilliseconds(
          decimal(t).plus(1_800_000).toNumber(),
        ).toString(),
        consumption: '0.2',
      });
    }

    expect(
      incrementalSyncSpans({
        start,
        end,
        covered: [[start, end]],
        readings,
        now,
      }),
    ).toEqual([[mid, end]]);
  });

  it('caps settledUpperBound before future half-hours and unsettled recent DCC tails', () => {
    const startMs = Temporal.Instant.from('2026-11-01T00:00:00Z').epochMilliseconds;
    const settledEnd = Temporal.Instant.from('2026-11-14T00:00:00Z').epochMilliseconds;
    const endMs = Temporal.Instant.from('2026-11-16T00:00:00Z').epochMilliseconds;
    const visitOneNow = Temporal.Instant.from('2026-11-15T09:00:00Z').epochMilliseconds;

    const readings: Reading[] = [];
    for (let t = startMs; t < settledEnd; t = decimal(t).plus(1_800_000).toNumber()) {
      readings.push({
        interval_start: Temporal.Instant.fromEpochMilliseconds(t).toString(),
        interval_end: Temporal.Instant.fromEpochMilliseconds(
          decimal(t).plus(1_800_000).toNumber(),
        ).toString(),
        consumption: '0.2',
      });
    }

    const upper = settledUpperBound({ startMs, endMs, readings, now: visitOneNow });
    expect(upper).toBe(settledEnd);

    const visitTwoNow = Temporal.Instant.from('2026-11-24T12:00:00Z').epochMilliseconds;
    const visitTwoEnd = Temporal.Instant.from('2026-11-25T00:00:00Z').epochMilliseconds;
    expect(
      incrementalSyncSpans({
        start: startMs,
        end: visitTwoEnd,
        covered: [[startMs, upper]],
        readings,
        now: visitTwoNow,
      }),
    ).toEqual([[settledEnd, visitTwoEnd]]);
  });
});

describe('review hardening regressions', () => {
  it('probes first without double-fetching full history for historical ranges ending in the past', async () => {
    const oldReading = {
      ...reading,
      interval_start: '2025-01-01T00:00:00Z',
      interval_end: '2025-01-01T00:30:00Z',
    };
    const calls = setup({
      meters: 2,
      meterReadings: { ABC: [oldReading], REPLACEMENT: [reading] },
    });

    await loadDataset({ ...options, from: '2026-09-01', to: '2026-09-15' }, signal(), {
      now: Temporal.Instant.from('2026-11-30T12:00:00Z').epochMilliseconds,
    });

    const historyCalls = calls.filter((url) => url.includes('period_from='));
    expect(historyCalls).toHaveLength(1);
    expect(historyCalls[0]).toContain('/meters/REPLACEMENT/');
  });

  it('retries once with a fresh Kraken JWT when an export fetch returns 401 on a cached token', async () => {
    setup({ exports: true });
    const ordinaryFetch = vi.mocked(fetch).getMockImplementation();
    if (!ordinaryFetch) throw new Error('Expected fetch fixture');

    let tokenIndex = 0;
    let exportAttempts = 0;

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const body = String(init?.body ?? '');
      if (url === AUTH && body.includes('obtainKrakenToken')) {
        tokenIndex = decimal(tokenIndex).plus(1).toNumber();
        return response({
          data: { obtainKrakenToken: { token: tokenIndex === 1 ? 'jwt-stale' : 'jwt' } },
        });
      }
      if (url.includes('/meters/EXP/consumption/')) {
        exportAttempts = decimal(exportAttempts).plus(1).toNumber();
        if (exportAttempts === 1) return response({}, 401);
        return response({ results: [reading], next: null });
      }
      return ordinaryFetch(input, init);
    });

    const tokenProvider = createKrakenTokenProvider({ key: options.key });
    const { snapshot } = await loadAccountSnapshot({
      key: options.key,
      account: options.account,
      region: options.region,
      signal: signal(),
      tokenProvider,
    });

    const startMs = Temporal.Instant.from('2026-09-30T23:00:00Z').epochMilliseconds;
    const endMs = Temporal.Instant.from('2026-11-02T00:00:00Z').epochMilliseconds;

    const result = await loadRangeReadings({
      key: options.key,
      snapshot,
      from: options.from,
      to: options.to,
      signal: signal(),
      tokenProvider,
      existingImport: { serial: 'ABC', readings: [reading], covered: [[startMs, endMs]] },
      existingExport: null,
      now: endMs,
    });

    expect(exportAttempts).toBe(2);
    expect(tokenIndex).toBe(2);
    expect(result.exportMeter.status).toBe('ready');
    expect(result.dataset.baselineIssues).toEqual([]);
  });

  it('isolates AccountContext smartImportElectricityMeter errors without falling back to REST /accounts/', async () => {
    setup();
    const ordinaryFetch = vi.mocked(fetch).getMockImplementation();
    if (!ordinaryFetch) throw new Error('Expected fetch fixture');

    let restAccountCalls = 0;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const body = String(init?.body ?? '');
      if (url.includes('/accounts/')) {
        restAccountCalls = decimal(restAccountCalls).plus(1).toNumber();
      }
      if (url === AUTH && body.includes('AccountContext')) {
        return response({
          data: {
            account: {
              number: 'A-123',
              billingName: 'Test Holder',
              properties: [
                {
                  electricityMeterPoints: [
                    {
                      mpan: '123',
                      direction: 'IMPORT',
                      meters: [{ serialNumber: 'ABC', smartImportElectricityMeter: null }],
                    },
                  ],
                },
              ],
            },
          },
          errors: [
            {
              path: [
                'account',
                'properties',
                0,
                'electricityMeterPoints',
                0,
                'meters',
                0,
                'smartImportElectricityMeter',
              ],
              message: 'Telemetry metadata unavailable',
            },
          ],
        });
      }
      return ordinaryFetch(input, init);
    });

    const data = await loadDataset(options, signal());
    expect(restAccountCalls).toBe(0);
    expect(data.meterSerials?.import).toBe('ABC');
  });

  it('isolates tokenBalance authorization errors and retries without tokenBalance if account bubbles null', async () => {
    setup();
    const ordinaryFetch = vi.mocked(fetch).getMockImplementation();
    if (!ordinaryFetch) throw new Error('Expected fetch fixture');

    let sessionsCalls = 0;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const body = String(init?.body ?? '');
      if (url === GRAPHQL) {
        sessionsCalls = decimal(sessionsCalls).plus(1).toNumber();
        if (body.includes('tokenBalance')) {
          return response({
            data: {
              savingSessions: {
                events: [],
                eventCount: 0,
                account: null,
              },
            },
            errors: [
              {
                path: ['savingSessions', 'account', 'tokenBalance'],
                extensions: { errorType: 'AUTHORIZATION' },
                message: 'Forbidden',
              },
            ],
          });
        }
      }
      return ordinaryFetch(input, init);
    });

    const { snapshot } = await loadAccountSnapshot({
      key: options.key,
      account: options.account,
      region: options.region,
      signal: signal(),
    });

    expect(sessionsCalls).toBe(2);
    expect(snapshot.mpan).toBe('123');
    expect(snapshot.happyHourTokens).toBeNull();
  });

  it('hydrates immediately from IndexedDB on reload, runs incremental sync, preserves Home Mini, and surfaces cache deletion errors on forget', async () => {
    const idb = createMemoryIndexedDb();
    vi.stubGlobal('indexedDB', idb.factory);
    vi.spyOn(Temporal.Now, 'instant').mockReturnValue(
      Temporal.Instant.from('2026-11-06T12:00:00Z'),
    );
    vi.spyOn(Temporal.Now, 'plainDateISO').mockReturnValue(Temporal.PlainDate.from('2026-11-06'));

    const fixture = precisionFixture(true);
    const missingDay = '2026-11-04';
    const missingReading = fixture.imports.find((r) => r.interval_start.startsWith(missingDay))!;
    const standardWithoutDay = fixture.imports.filter(
      (r) => !r.interval_start.startsWith(missingDay),
    );

    setup({
      tokenBalance: 5,
      joinedEvents: fixture.sessions,
      meterReadings: { ABC: standardWithoutDay },
      rewardRate: '80',
      homeMiniTelemetry: {
        [missingDay]: [{ readAt: missingReading.interval_start, consumptionDelta: '100.5' }],
      },
    });

    localStorage.setItem('session-lens.api-key', 'synthetic-key');
    localStorage.setItem('session-lens.account-number', 'A-123');

    const firstMount = render(createElement(App));
    expect(
      await screen.findByRole('table', { name: 'Power down session history' }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'Provisional reading' }).length).toBeGreaterThan(
        0,
      ),
    );
    await waitFor(() =>
      expect(idb.stores.get('saving-session-explorer-cache:accounts')?.size).toBe(1),
    );
    firstMount.unmount();

    let releaseBackgroundAuth: ((res: Response) => void) | null = null;
    const ordinaryFetch = vi.mocked(fetch).getMockImplementation();
    if (!ordinaryFetch) throw new Error('Expected fetch fixture');
    const secondMountConsumptionUrls: string[] = [];

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const body = String(init?.body ?? '');
      if (url === AUTH && body.includes('obtainKrakenToken') && releaseBackgroundAuth === null) {
        return new Promise<Response>((resolve) => {
          releaseBackgroundAuth = resolve;
        });
      }
      if (url.includes('/consumption/')) {
        secondMountConsumptionUrls.push(url);
      }
      return ordinaryFetch(input, init);
    });

    render(createElement(App));
    expect(
      await screen.findByRole('table', { name: 'Power down session history' }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Provisional reading' }).length).toBeGreaterThan(
      0,
    );

    releaseBackgroundAuth!(response({ data: { obtainKrakenToken: { token: 'jwt' } } }));
    await waitFor(() => expect(secondMountConsumptionUrls.length).toBeGreaterThan(0));
    expect(secondMountConsumptionUrls[0]).toContain('period_from=2026-10-30');
    expect(secondMountConsumptionUrls[0]).not.toContain('period_from=2026-10-08');

    idb.setFailDelete(true);
    await userEvent.click(screen.getByRole('button', { name: 'Forget account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'cached readings could not be removed',
    );
  });

  it('does not switch back to an older meter during multi-serial incremental sync on a historical range', async () => {
    const oldMeterReading = {
      interval_start: '2026-05-31T23:30:00Z',
      interval_end: '2026-06-01T00:00:00Z',
      consumption: '0.2',
    };
    const newMeterReading = {
      interval_start: '2026-11-29T23:30:00Z',
      interval_end: '2026-11-30T00:00:00Z',
      consumption: '0.3',
    };

    setup({ meters: 2 });
    const ordinaryFetch = vi.mocked(fetch).getMockImplementation();
    if (!ordinaryFetch) throw new Error('Expected fetch fixture');

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/consumption/')) {
        const isProbe = url.includes('order_by=-period');
        if (url.includes('/meters/ABC/')) {
          return response({ results: isProbe ? [oldMeterReading] : [], next: null });
        }
        if (url.includes('/meters/REPLACEMENT/')) {
          return response({ results: isProbe ? [newMeterReading] : [], next: null });
        }
      }
      return ordinaryFetch(input, init);
    });

    const { snapshot, token } = await loadAccountSnapshot({
      key: options.key,
      account: options.account,
      region: options.region,
      signal: signal(),
    });

    const janStart = Temporal.Instant.from('2026-01-01T00:00:00Z').epochMilliseconds;
    const febStart = Temporal.Instant.from('2026-02-01T00:00:00Z').epochMilliseconds;

    const result = await loadRangeReadings({
      key: options.key,
      snapshot,
      from: '2026-01-01',
      to: '2026-01-31',
      signal: signal(),
      initialToken: token,
      existingImport: {
        serial: 'REPLACEMENT',
        readings: [],
        covered: [[janStart, febStart]],
      },
      existingExport: { status: 'none' },
      incremental: true,
      now: Temporal.Instant.from('2026-11-30T12:00:00Z').epochMilliseconds,
    });

    expect(result.importMeter.serial).toBe('REPLACEMENT');
  });
});
