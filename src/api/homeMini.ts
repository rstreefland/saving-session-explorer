import { decimal, type Decimal } from '../domain/decimal';
import {
  Temporal,
  milliseconds,
  instantString,
  addMilliseconds,
  roundHalfHour,
  alignedHalfHour,
} from '../domain/time';
import { numericSchema } from './numericSchema';
import { z } from 'zod';
import { withKrakenToken, type KrakenTokenProvider } from './krakenAuth';
import { AUTH, graphql } from './transport';
import type { Dataset, Reading } from '../domain/types';

// Configure before constructing schemas: this module loads before client.ts.
z.config({ jitless: true });

const HALF_HOUR = 1_800_000;
const HOME_MINI_CONCURRENCY = 3;

export const HOME_MINI_WARNING =
  'Home Mini fallback could not be loaded completely. Standard meter readings are still used.';

export const DEVICE_QUERY = `query HomeMiniDevices($account: String!) {
  account(accountNumber: $account) {
    electricityAgreements(active: true) {
      meterPoint { mpan meters(includeInactive: false) {
        serialNumber smartImportElectricityMeter { deviceId }
      } }
    }
  }
}`;
export const TELEMETRY_QUERY = `query HomeMiniReadings($device: String!, $start: DateTime!, $end: DateTime!) {
  smartMeterTelemetry(deviceId: $device, grouping: HALF_HOURLY, start: $start, end: $end) {
    readAt consumptionDelta
  }
}`;
export const electricityAgreementsSchema = z.array(
  z.object({
    meterPoint: z.object({
      mpan: z.string(),
      meters: z.array(
        z.object({
          serialNumber: z.string(),
          smartImportElectricityMeter: z.object({ deviceId: z.string() }).nullable(),
        }),
      ),
    }),
  }),
);

export type ElectricityAgreement = z.infer<typeof electricityAgreementsSchema>[number];

export type HomeMiniAgreements =
  { status: 'ready'; agreements: ElectricityAgreement[] } | { status: 'failed' };

export type HomeMiniWindow = readonly [number, number];

export interface HomeMiniPendingRange {
  readonly start: number;
  readonly end: number;
}

export interface HomeMiniJob {
  readonly deviceId: string;
  readonly windows: readonly HomeMiniWindow[];
  readonly range: HomeMiniPendingRange;
}

export type HomeMiniPlan =
  { status: 'none' } | { status: 'failed' } | { status: 'ready'; job: HomeMiniJob };

export interface HomeMiniTelemetryResult {
  readings: Reading[];
  unavailable: boolean;
}

const devicesSchema = z.object({
  account: z.object({
    electricityAgreements: electricityAgreementsSchema,
  }),
});
const telemetrySchema = z.object({
  smartMeterTelemetry: z.array(
    z.object({
      readAt: z.string().datetime({ offset: true }),
      consumptionDelta: z.union([z.string(), z.number()]).nullable(),
    }),
  ),
});

function parseHomeMiniCandidates(raw: unknown, start: number, end: number): Reading[] {
  const telemetry = telemetrySchema.parse(raw).smartMeterTelemetry;
  const counts = new Map<number, Decimal>();
  // Count raw timestamps before discarding unusable values: an invalid duplicate
  // still makes the interval ambiguous, including equivalent timestamp offsets.
  for (const row of telemetry) {
    const time = milliseconds(row.readAt);
    counts.set(time, decimal(counts.get(time) ?? 0).plus(1));
  }
  return telemetry.flatMap<Reading>((row) => {
    const time = milliseconds(row.readAt);
    const parsed = numericSchema.safeParse(
      typeof row.consumptionDelta === 'string' ? row.consumptionDelta.trim() : row.consumptionDelta,
    );
    const value = parsed.success ? decimal(parsed.data).div(1000) : null;
    return time >= start &&
      addMilliseconds(time, HALF_HOUR) <= end &&
      alignedHalfHour(row.readAt) &&
      counts.get(time)?.eq(1) === true &&
      value !== null &&
      value.gte(0)
      ? [
          {
            interval_start: instantString(time),
            interval_end: instantString(addMilliseconds(time, HALF_HOUR)),
            consumption: value.toString(),
            source: 'home-mini',
          },
        ]
      : [];
  });
}

/** Never replace an existing meter row, even an invalid or conflicting one. */
export function appendHomeMiniReadings({
  standard,
  fallback,
}: {
  standard: Reading[];
  fallback: Reading[];
}): Reading[] {
  if (fallback.length === 0) return standard;

  const occupied = new Set(standard.map((r) => milliseconds(r.interval_start)));
  const additions = fallback.filter((r) => !occupied.has(milliseconds(r.interval_start)));
  return additions.length === 0 ? standard : [...standard, ...additions];
}

export function applyHomeMiniResult(dataset: Dataset, result: HomeMiniTelemetryResult): Dataset {
  const imports = appendHomeMiniReadings({ standard: dataset.imports, fallback: result.readings });
  const addWarning = result.unavailable && !dataset.warnings.includes(HOME_MINI_WARNING);

  if (imports === dataset.imports && !addWarning) return dataset;

  return {
    ...dataset,
    imports,
    warnings: addWarning ? [...dataset.warnings, HOME_MINI_WARNING] : dataset.warnings,
  };
}

/** Never replace an existing meter row, even an invalid or conflicting one. */
export function mergeHomeMini(
  readings: Reading[],
  raw: unknown,
  start: number,
  end: number,
): Reading[] {
  return appendHomeMiniReadings({
    standard: readings,
    fallback: parseHomeMiniCandidates(raw, start, end),
  });
}

export function mergeHomeMiniCache({
  existing,
  incoming,
  standardImports,
}: {
  existing: readonly Reading[];
  incoming: readonly Reading[];
  standardImports: readonly Reading[];
}): Reading[] {
  const standardTimes = new Set(
    standardImports.map((reading) => milliseconds(reading.interval_start)),
  );
  const byStart = new Map<number, Reading>();

  for (const reading of existing) {
    const time = milliseconds(reading.interval_start);
    if (!standardTimes.has(time)) byStart.set(time, reading);
  }

  for (const reading of incoming) {
    const time = milliseconds(reading.interval_start);
    if (!standardTimes.has(time)) byStart.set(time, reading);
  }

  return [...byStart.values()];
}

function missingHomeMiniWindows({
  from,
  to,
  readings,
  now = Temporal.Now.instant().epochMilliseconds,
}: {
  from: string;
  to: string;
  readings: Reading[];
  now?: number;
}): HomeMiniWindow[] {
  // Stay inside the rolling 30-day retention boundary, including during requests.
  const oldest = Temporal.Instant.fromEpochMilliseconds(now).subtract({
    hours: 696,
  }).epochMilliseconds;
  const fromTime = milliseconds(from);
  const toTime = milliseconds(to);
  const start = roundHalfHour(fromTime > oldest ? fromTime : oldest, 'ceil');
  const end = roundHalfHour(toTime < now ? toTime : now, 'floor');
  if (start >= end) return [];
  const occupied = new Set(readings.map((r) => milliseconds(r.interval_start)));
  const windows: HomeMiniWindow[] = [];

  for (
    let day = Temporal.Instant.fromEpochMilliseconds(start).toZonedDateTimeISO('UTC').startOfDay();
    day.epochMilliseconds < end;
    day = day.add({ days: 1 })
  ) {
    const windowStart = start > day.epochMilliseconds ? start : day.epochMilliseconds;
    const nextDay = day.add({ days: 1 }).epochMilliseconds;
    const windowEnd = end < nextDay ? end : nextDay;
    for (let time = windowStart; time < windowEnd; time = addMilliseconds(time, HALF_HOUR)) {
      if (!occupied.has(time)) {
        windows.push([windowStart, windowEnd]);
        break;
      }
    }
  }

  return windows;
}

export function planHomeMiniFallback({
  agreements,
  mpan,
  serial,
  from,
  to,
  readings,
  priorityDays,
  now,
}: {
  agreements: HomeMiniAgreements;
  mpan: string;
  serial: string;
  from: string;
  to: string;
  readings: Reading[];
  priorityDays?: ReadonlySet<string>;
  now?: number;
}): HomeMiniPlan {
  const ascendingWindows = missingHomeMiniWindows({ from, to, readings, now });
  if (ascendingWindows.length === 0) return { status: 'none' };
  if (agreements.status === 'failed') return { status: 'failed' };

  const ids = new Set(
    agreements.agreements.flatMap((a) =>
      a.meterPoint.mpan === mpan
        ? a.meterPoint.meters
            .filter((m) => m.serialNumber === serial)
            .flatMap((m) =>
              m.smartImportElectricityMeter ? [m.smartImportElectricityMeter.deviceId] : [],
            )
        : [],
    ),
  );
  if (ids.size !== 1) return { status: 'none' };

  const deviceId = [...ids][0];
  const range: HomeMiniPendingRange = {
    start: ascendingWindows[0][0],
    end: ascendingWindows[decimal(ascendingWindows.length).minus(1).toNumber()][1],
  };

  const descending = [...ascendingWindows].reverse();
  const windows =
    priorityDays && priorityDays.size > 0
      ? [
          ...descending.filter(([windowStart]) =>
            priorityDays.has(instantString(windowStart).slice(0, 10)),
          ),
          ...descending.filter(
            ([windowStart]) => !priorityDays.has(instantString(windowStart).slice(0, 10)),
          ),
        ]
      : descending;

  return {
    status: 'ready',
    job: {
      deviceId,
      windows,
      range,
    },
  };
}

function queryHomeMiniAuth({
  query,
  variables,
  token,
  key,
  tokenProvider,
  signal,
}: {
  query: string;
  variables: Record<string, unknown>;
  token?: string;
  key?: string;
  tokenProvider?: KrakenTokenProvider;
  signal: AbortSignal;
}) {
  return key && (tokenProvider || !token)
    ? withKrakenToken({
        key,
        tokenProvider,
        signal,
        run: (activeToken) => graphql(AUTH, query, variables, signal, activeToken),
      })
    : graphql(AUTH, query, variables, signal, token);
}

export async function fetchHomeMiniTelemetry({
  deviceId,
  windows,
  token,
  key,
  tokenProvider,
  signal,
}: {
  deviceId: string;
  windows: readonly HomeMiniWindow[];
  token?: string;
  key?: string;
  tokenProvider?: KrakenTokenProvider;
  signal: AbortSignal;
}): Promise<HomeMiniTelemetryResult> {
  const readings: Reading[] = [];

  // Daily requests work where larger telemetry ranges can fail. Run bounded batches
  // and stop scheduling further batches on failure (including rate limiting),
  // preserving any successful days and standard data.
  for (
    let index = 0;
    index < windows.length;
    index = decimal(index).plus(HOME_MINI_CONCURRENCY).toNumber()
  ) {
    signal.throwIfAborted();
    const batchEnd = decimal(index).plus(HOME_MINI_CONCURRENCY).toNumber();
    const batch = windows.slice(index, batchEnd);

    const settled = await Promise.allSettled(
      batch.map(async ([from, to]) => {
        const raw = await queryHomeMiniAuth({
          query: TELEMETRY_QUERY,
          variables: { device: deviceId, start: instantString(from), end: instantString(to) },
          token,
          key,
          tokenProvider,
          signal,
        });
        return parseHomeMiniCandidates(raw, from, to);
      }),
    );

    signal.throwIfAborted();

    let failed = false;
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        readings.push(...outcome.value);
      } else {
        failed = true;
      }
    }

    if (failed) return { readings, unavailable: true };
  }

  return { readings, unavailable: false };
}

export async function fillHomeMiniGaps(options: {
  account: string;
  token: string;
  key?: string;
  tokenProvider?: KrakenTokenProvider;
  mpan: string;
  serial: string;
  from: string;
  to: string;
  readings: Reading[];
  signal: AbortSignal;
  agreements?: HomeMiniAgreements;
  now?: number;
}): Promise<{ readings: Reading[]; unavailable: boolean }> {
  const { signal } = options;

  if (
    missingHomeMiniWindows({
      from: options.from,
      to: options.to,
      readings: options.readings,
      now: options.now,
    }).length === 0
  ) {
    return { readings: options.readings, unavailable: false };
  }

  let agreements: HomeMiniAgreements;
  if (options.agreements) {
    agreements = options.agreements;
  } else {
    try {
      const data = devicesSchema.parse(
        await queryHomeMiniAuth({
          query: DEVICE_QUERY,
          variables: { account: options.account },
          token: options.token,
          key: options.key,
          tokenProvider: options.tokenProvider,
          signal,
        }),
      );
      agreements = { status: 'ready', agreements: data.account.electricityAgreements };
    } catch (error) {
      if (signal.aborted) throw error;
      return { readings: options.readings, unavailable: true };
    }
  }

  const plan = planHomeMiniFallback({
    agreements,
    mpan: options.mpan,
    serial: options.serial,
    from: options.from,
    to: options.to,
    readings: options.readings,
    now: options.now,
  });

  if (plan.status === 'none') return { readings: options.readings, unavailable: false };
  if (plan.status === 'failed') return { readings: options.readings, unavailable: true };

  const result = await fetchHomeMiniTelemetry({
    deviceId: plan.job.deviceId,
    windows: plan.job.windows,
    token: options.token,
    key: options.key,
    tokenProvider: options.tokenProvider,
    signal,
  });

  return {
    readings: appendHomeMiniReadings({ standard: options.readings, fallback: result.readings }),
    unavailable: result.unavailable,
  };
}
