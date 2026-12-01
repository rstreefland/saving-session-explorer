import { decimal, minimum, maximum } from '../domain/decimal';
import {
  Temporal,
  addMilliseconds,
  roundHalfHour,
  instantString,
  milliseconds,
} from '../domain/time';
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  HOME_MINI_WARNING,
  applyHomeMiniResult,
  fetchHomeMiniTelemetry,
  fillHomeMiniGaps,
  mergeHomeMini,
  mergeHomeMiniCache,
  planHomeMiniFallback,
} from './homeMini';
const start = milliseconds('2026-11-05T00:00:00Z');
const end = addMilliseconds(start, 3_600_000);
const row = (readAt: number, consumptionDelta: unknown) => ({
  readAt: instantString(readAt),
  consumptionDelta,
});
const raw = (...rows: ReturnType<typeof row>[]) => ({ smartMeterTelemetry: rows });
afterEach(() => vi.unstubAllGlobals());
describe('Home Mini fallback', () => {
  it('uses Wh deltas, preserves zero and excludes null, malformed, negative and unfinished intervals', () => {
    const readings = mergeHomeMini(
      [],
      raw(row(start, '125.000'), row(addMilliseconds(start, 1_800_000), 0), row(end, '50')),
      start,
      end,
    );
    expect(readings.map((r) => r.consumption)).toEqual(['0.125', '0']);
    expect(readings.every((r) => r.source === 'home-mini')).toBe(true);
    for (const value of [null, '', 'oops', '-1'])
      expect(mergeHomeMini([], raw(row(start, value)), start, end)).toEqual([]);
    expect(mergeHomeMini([], raw(row(addMilliseconds(start, 1), '10')), start, end)).toEqual([]);
  });
  it('never overwrites standard rows or accepts duplicate telemetry', () => {
    const standard = [
      {
        interval_start: instantString(start),
        interval_end: instantString(addMilliseconds(start, 1_800_000)),
        consumption: 0.2,
      },
    ];
    expect(mergeHomeMini(standard, raw(row(start, '125')), start, end)).toEqual(standard);
    expect(mergeHomeMini([], raw(row(start, '125'), row(start, '125')), start, end)).toEqual([]);
  });
  it('matches device to MPAN and serial, queries daily and retains successful days on failure', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: {
            account: {
              electricityAgreements: [
                {
                  meterPoint: {
                    mpan: 'wrong',
                    meters: [
                      {
                        serialNumber: 'SERIAL',
                        smartImportElectricityMeter: { deviceId: 'wrong' },
                      },
                    ],
                  },
                },
                {
                  meterPoint: {
                    mpan: 'MPAN',
                    meters: [
                      {
                        serialNumber: 'SERIAL',
                        smartImportElectricityMeter: { deviceId: 'right' },
                      },
                    ],
                  },
                },
              ],
            },
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: raw(row(addMilliseconds(start, 86_400_000), '125')) }),
      })
      .mockResolvedValueOnce({ ok: false, status: 429 });
    vi.stubGlobal('fetch', fetchMock);
    const result = await fillHomeMiniGaps({
      account: 'A',
      token: 'token',
      mpan: 'MPAN',
      serial: 'SERIAL',
      from: instantString(start),
      to: instantString(
        Temporal.Instant.fromEpochMilliseconds(start).add({ hours: 48 }).epochMilliseconds,
      ),
      now: Temporal.Instant.fromEpochMilliseconds(start).add({ hours: 48 }).epochMilliseconds,
      readings: [],
      signal: new AbortController().signal,
    });
    expect(result.unavailable).toBe(true);
    expect(result.readings.map((r) => r.consumption)).toEqual(['0.125']);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).variables).toEqual({
      device: 'right',
      start: instantString(addMilliseconds(start, 86_400_000)),
      end: instantString(
        Temporal.Instant.fromEpochMilliseconds(start).add({ hours: 48 }).epochMilliseconds,
      ),
    });
  });
  it('does not call telemetry for history outside retention', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    await fillHomeMiniGaps({
      account: 'A',
      token: 't',
      mpan: 'M',
      serial: 'S',
      from: instantString(start),
      to: instantString(end),
      now: Temporal.Instant.fromEpochMilliseconds(end).add({ hours: 744 }).epochMilliseconds,
      readings: [],
      signal: new AbortController().signal,
    });
    expect(f).not.toHaveBeenCalled();
  });
  it('propagates cancellation', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('Aborted', 'AbortError')));
    await expect(
      fillHomeMiniGaps({
        account: 'A',
        token: 't',
        mpan: 'M',
        serial: 'S',
        from: instantString(start),
        to: instantString(end),
        now: end,
        readings: [],
        signal: controller.signal,
      }),
    ).rejects.toThrow('Aborted');
  });
});

it.each([null, '', 'oops', '-1'])(
  'rejects a valid row duplicated by invalid telemetry (%s), in either order',
  (value) => {
    const valid = row(start, '125');
    const invalid = { ...row(start, value), readAt: '2026-11-05T01:00:00+01:00' };
    for (const rows of [
      [valid, invalid],
      [invalid, valid],
    ])
      expect(mergeHomeMini([], raw(...rows), start, end)).toEqual([]);
  },
);

const options = () => ({
  account: 'A',
  token: 't',
  mpan: 'MPAN',
  serial: 'SERIAL',
  from: instantString(start),
  to: instantString(end),
  now: end,
  readings: [],
  signal: new AbortController().signal,
});
const meter = (serialNumber: string, deviceId: string | null) => ({
  serialNumber,
  smartImportElectricityMeter: deviceId === null ? null : { deviceId },
});
const discovery = (points: unknown[]) => ({
  ok: true,
  json: async () => ({
    data: { account: { electricityAgreements: points.map((meterPoint) => ({ meterPoint })) } },
  }),
});

it('makes no requests for recent fully covered standard readings', async () => {
  const f = vi.fn();
  vi.stubGlobal('fetch', f);
  const readings = [0, 1].map((i) => ({
    interval_start: instantString(
      Temporal.Instant.fromEpochMilliseconds(start).add({
        minutes: decimal(i).times(30).toNumber(),
      }).epochMilliseconds,
    ),
    interval_end: instantString(
      Temporal.Instant.fromEpochMilliseconds(start).add({
        minutes: decimal(i).plus(1).times(30).toNumber(),
      }).epochMilliseconds,
    ),
    consumption: 0,
  }));
  expect(await fillHomeMiniGaps({ ...options(), readings })).toEqual({
    readings,
    unavailable: false,
  });
  expect(f).not.toHaveBeenCalled();
});

it('clips retention to completed aligned slots and requests exact UTC windows newest first', async () => {
  const now = milliseconds('2026-11-06T10:17:00Z');
  const oldest = milliseconds('2026-10-08T10:30:00Z');
  const f = vi
    .fn()
    .mockResolvedValueOnce(discovery([{ mpan: 'MPAN', meters: [meter('SERIAL', 'right')] }]))
    .mockImplementation(async (_url, init) => {
      const { start: from, end: to } = JSON.parse(init.body).variables;
      return {
        ok: true,
        json: async () => ({
          data: raw(row(milliseconds(from), '125'), row(milliseconds(to), '125')),
        }),
      };
    });
  vi.stubGlobal('fetch', f);
  const result = await fillHomeMiniGaps({
    ...options(),
    from: '2026-10-01T00:00:00Z',
    to: '2026-11-07T00:00:00Z',
    now,
  });
  const windows = f.mock.calls.slice(1).map((call) => JSON.parse(call[1].body).variables);
  expect(windows).toHaveLength(30);
  expect(windows[0]).toEqual({
    device: 'right',
    start: '2026-11-06T00:00:00.000Z',
    end: '2026-11-06T10:00:00.000Z',
  });
  expect(windows.at(-1)).toEqual({
    device: 'right',
    start: '2026-10-08T10:30:00.000Z',
    end: '2026-10-09T00:00:00.000Z',
  });
  windows.forEach((window, i) => {
    const expectedFrom = maximum(
      oldest,
      Temporal.Instant.from('2026-11-06T00:00:00Z').subtract({
        hours: decimal(i).times(24).toNumber(),
      }).epochMilliseconds,
    ).toNumber();
    const expectedTo = minimum(
      roundHalfHour(now, 'floor'),
      Temporal.Instant.from('2026-11-07T00:00:00Z').subtract({
        hours: decimal(i).times(24).toNumber(),
      }).epochMilliseconds,
    ).toNumber();
    expect(milliseconds(window.start)).toBe(expectedFrom);
    expect(milliseconds(window.end)).toBe(expectedTo);
  });
  expect(
    result.readings.every(
      (r) =>
        milliseconds(r.interval_start) >= oldest &&
        milliseconds(r.interval_end) <= roundHalfHour(now, 'floor'),
    ),
  ).toBe(true);
});

it('ignores wrong serials, null metadata and export meter points during discovery', async () => {
  const f = vi
    .fn()
    .mockResolvedValueOnce(
      discovery([
        {
          mpan: 'MPAN',
          meters: [meter('OLD', 'wrong-serial'), meter('SERIAL', null), meter('SERIAL', 'right')],
        },
        { mpan: 'EXPORT', meters: [meter('SERIAL', 'wrong-export')] },
      ]),
    )
    .mockResolvedValueOnce({ ok: true, json: async () => ({ data: raw(row(start, '125')) }) });
  vi.stubGlobal('fetch', f);
  expect((await fillHomeMiniGaps(options())).readings).toHaveLength(1);
  expect(JSON.parse(f.mock.calls[1][1].body).variables.device).toBe('right');
});

it.each([
  [meter('OLD', 'wrong')],
  [meter('SERIAL', null)],
  [meter('SERIAL', 'first'), meter('SERIAL', 'second')],
])('preserves standard data when discovery has no unique matching device', async (...meters) => {
  const f = vi.fn().mockResolvedValue(discovery([{ mpan: 'MPAN', meters }]));
  vi.stubGlobal('fetch', f);
  const readings = [
    {
      interval_start: instantString(start),
      interval_end: instantString(addMilliseconds(start, 1_800_000)),
      consumption: 0.2,
    },
  ];
  expect(await fillHomeMiniGaps({ ...options(), readings })).toEqual({
    readings,
    unavailable: false,
  });
  expect(f).toHaveBeenCalledTimes(1);
});

it('plans newest-first immutable windows, skips failed agreements when no recent gaps exist, and merges results idempotently', async () => {
  expect(
    planHomeMiniFallback({
      agreements: { status: 'failed' },
      mpan: 'MPAN',
      serial: 'SERIAL',
      from: '2026-09-01T00:00:00Z',
      to: '2026-09-10T00:00:00Z',
      readings: [],
      now: milliseconds('2026-11-06T10:00:00Z'),
    }),
  ).toEqual({ status: 'none' });

  const plan = planHomeMiniFallback({
    agreements: {
      status: 'ready',
      agreements: [
        {
          meterPoint: {
            mpan: 'MPAN',
            meters: [
              {
                serialNumber: 'SERIAL',
                smartImportElectricityMeter: { deviceId: 'mini-1' },
              },
            ],
          },
        },
      ],
    },
    mpan: 'MPAN',
    serial: 'SERIAL',
    from: '2026-11-04T00:00:00Z',
    to: '2026-11-06T00:00:00Z',
    readings: [],
    now: milliseconds('2026-11-06T00:00:00Z'),
  });

  expect(plan.status).toBe('ready');
  if (plan.status !== 'ready') throw new Error('Expected ready plan');
  expect(plan.job.windows).toEqual([
    [milliseconds('2026-11-05T00:00:00Z'), milliseconds('2026-11-06T00:00:00Z')],
    [milliseconds('2026-11-04T00:00:00Z'), milliseconds('2026-11-05T00:00:00Z')],
  ]);
  expect(plan.job.range).toEqual({
    start: milliseconds('2026-11-04T00:00:00Z'),
    end: milliseconds('2026-11-06T00:00:00Z'),
  });

  const requestedStarts: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { variables: { start: string } };
      requestedStarts.push(body.variables.start);
      return {
        ok: true,
        json: async () => ({
          data: raw(row(milliseconds(body.variables.start), '200')),
        }),
      };
    }),
  );

  const first = await fetchHomeMiniTelemetry({
    deviceId: plan.job.deviceId,
    windows: plan.job.windows,
    token: 'jwt',
    signal: new AbortController().signal,
  });
  const second = await fetchHomeMiniTelemetry({
    deviceId: plan.job.deviceId,
    windows: plan.job.windows,
    token: 'jwt',
    signal: new AbortController().signal,
  });

  expect(requestedStarts).toEqual([
    '2026-11-05T00:00:00.000Z',
    '2026-11-04T00:00:00.000Z',
    '2026-11-05T00:00:00.000Z',
    '2026-11-04T00:00:00.000Z',
  ]);
  expect(first.readings).toHaveLength(2);
  expect(second.readings).toHaveLength(2);

  const baseDataset = {
    sessions: [],
    eventDays: [],
    imports: [
      {
        interval_start: '2026-11-05T00:00:00.000Z',
        interval_end: '2026-11-05T00:30:00.000Z',
        consumption: 0.9,
      },
    ],
    exports: null,
    holidays: [],
    baselineIssues: [],
    warnings: [],
    fetchedAt: '2026-11-06T00:00:00Z',
    mpan: 'MPAN',
  };

  const merged = applyHomeMiniResult(baseDataset, { readings: first.readings, unavailable: true });
  expect(merged.imports).toEqual([
    baseDataset.imports[0],
    {
      interval_start: '2026-11-04T00:00:00.000Z',
      interval_end: '2026-11-04T00:30:00.000Z',
      consumption: '0.2',
      source: 'home-mini',
    },
  ]);
  expect(merged.warnings).toEqual([HOME_MINI_WARNING]);
  expect(applyHomeMiniResult(baseDataset, { readings: [], unavailable: false })).toBe(baseDataset);
});

it('prioritizes session and baseline days first and bounds telemetry batches to 3 concurrent requests', async () => {
  const plan = planHomeMiniFallback({
    agreements: {
      status: 'ready',
      agreements: [
        {
          meterPoint: {
            mpan: 'MPAN',
            meters: [
              {
                serialNumber: 'SERIAL',
                smartImportElectricityMeter: { deviceId: 'mini-1' },
              },
            ],
          },
        },
      ],
    },
    mpan: 'MPAN',
    serial: 'SERIAL',
    from: '2026-11-01T00:00:00Z',
    to: '2026-11-06T00:00:00Z',
    readings: [],
    priorityDays: new Set(['2026-11-02']),
    now: milliseconds('2026-11-06T00:00:00Z'),
  });

  expect(plan.status).toBe('ready');
  if (plan.status !== 'ready') throw new Error('Expected ready plan');
  expect(plan.job.windows.map(([windowStart]) => instantString(windowStart).slice(0, 10))).toEqual([
    '2026-11-02',
    '2026-11-05',
    '2026-11-04',
    '2026-11-03',
    '2026-11-01',
  ]);

  let inFlight = 0;
  let peakInFlight = 0;
  const requestedDays: string[] = [];

  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      const { start: from } = JSON.parse(String(init?.body)).variables as { start: string };
      requestedDays.push(from.slice(0, 10));
      inFlight = decimal(inFlight).plus(1).toNumber();
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      await Promise.resolve();
      inFlight = decimal(inFlight).minus(1).toNumber();

      if (from.startsWith('2026-11-04')) {
        return { ok: false, status: 429 };
      }

      return {
        ok: true,
        json: async () => ({ data: raw(row(milliseconds(from), '150')) }),
      };
    }),
  );

  const result = await fetchHomeMiniTelemetry({
    deviceId: plan.job.deviceId,
    windows: plan.job.windows,
    token: 'jwt',
    signal: new AbortController().signal,
  });

  expect(peakInFlight).toBe(3);
  expect(requestedDays).toEqual(['2026-11-02', '2026-11-05', '2026-11-04']);
  expect(result.unavailable).toBe(true);
  expect(result.readings.map((r) => r.interval_start.slice(0, 10))).toEqual([
    '2026-11-02',
    '2026-11-05',
  ]);
});

it('merges cached Home Mini days without losing prior days and prunes intervals covered by standard data', () => {
  const day1 = {
    interval_start: '2026-11-28T00:00:00.000Z',
    interval_end: '2026-11-28T00:30:00.000Z',
    consumption: '0.1',
    source: 'home-mini' as const,
  };
  const day2 = {
    interval_start: '2026-11-29T00:00:00.000Z',
    interval_end: '2026-11-29T00:30:00.000Z',
    consumption: '0.2',
    source: 'home-mini' as const,
  };
  const day3 = {
    interval_start: '2026-11-30T00:00:00.000Z',
    interval_end: '2026-11-30T00:30:00.000Z',
    consumption: '0.3',
    source: 'home-mini' as const,
  };
  const standardDay1 = {
    interval_start: '2026-11-28T00:00:00.000Z',
    interval_end: '2026-11-28T00:30:00.000Z',
    consumption: '0.12',
  };

  expect(
    mergeHomeMiniCache({
      existing: [day1, day2],
      incoming: [day3],
      standardImports: [standardDay1],
    }),
  ).toEqual([day2, day3]);
});

it('throws the abort reason when cancelled mid-batch even if an earlier sibling rejected with HTTP 429', async () => {
  const controller = new AbortController();

  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 429 })
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
              once: true,
            });
            controller.abort(new Error('Cancelled by user'));
          }),
      ),
  );

  await expect(
    fetchHomeMiniTelemetry({
      deviceId: 'mini-1',
      windows: [
        [milliseconds('2026-11-05T00:00:00Z'), milliseconds('2026-11-06T00:00:00Z')],
        [milliseconds('2026-11-04T00:00:00Z'), milliseconds('2026-11-05T00:00:00Z')],
      ],
      token: 'jwt',
      signal: controller.signal,
    }),
  ).rejects.toThrow('Cancelled by user');
});
