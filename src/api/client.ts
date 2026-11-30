import {
  AUTH,
  GRAPHQL,
  HttpError,
  KrakenAuthError,
  graphqlEnvelope,
  hasGraphqlAuthError,
  json,
} from './transport';
export { AUTH, GRAPHQL, graphql } from './transport';
import { decimal } from '../domain/decimal';
import {
  addMilliseconds,
  alignedHalfHour,
  elapsedHalfHour,
  instantString,
  local,
  midnight,
  milliseconds,
  roundHalfHour,
  Temporal,
} from '../domain/time';
import { numericSchema } from './numericSchema';
import { z } from 'zod';
import {
  HOME_MINI_WARNING,
  applyHomeMiniResult,
  fetchHomeMiniTelemetry,
  planHomeMiniFallback,
  type ElectricityAgreement,
  type HomeMiniAgreements,
  type HomeMiniJob,
} from './homeMini';
import { isAuthFailure, withKrakenToken, type KrakenTokenProvider } from './krakenAuth';
import { inferHolidayRegion } from '../domain/region';
import { referenceDays } from '../domain/calculate';
import { isHappyHour } from '../domain/session';
import type { BaselineIssue, Dataset, Reading, Session } from '../domain/types';

// Avoid runtime code generation, including Zod's eval probe, under the production CSP.
z.config({ jitless: true });

const REST = 'https://api.oegb-kraken.energy/v1/';
const HALF_HOUR = 1_800_000;
const RECENT_GAP_LOOKBACK_MS = 604_800_000;
const GRAPHQL_ERROR_MESSAGE =
  'Octopus could not complete the query. Check credentials and account access; its API may have changed.';

const nullable = numericSchema.nullable();
const iso = z.string().datetime({ offset: true });

export const sessionSchema = z.object({
  eventId: z.number(),
  startAt: iso,
  endAt: iso,
  eventType: z.string(),
  resultsStatus: z.string().nullable(),
  resultsSetAt: iso.nullable(),
  energyDeltaKwh: nullable,
  baselineConsumptionDeltaKwh: nullable,
  consumptionDeltaKwh: nullable,
  rewardGivenInOctoPoints: nullable,
  rewardGivenInPence: nullable.nullish(),
  energyUsedInKwh: nullable.nullish(),
  rewardPerKwhInOctoPoints: nullable.nullish(),
});

export const readingSchema = z.object({
  interval_start: iso,
  interval_end: iso,
  consumption: numericSchema,
  source: z.literal('home-mini').optional(),
});

export const meterPointSchema = z.object({
  mpan: z.string(),
  is_export: z.boolean(),
  meters: z.array(z.object({ serial_number: z.string() })),
});

export type MeterPoint = z.infer<typeof meterPointSchema>;

export const accountSchema = z.object({
  properties: z.array(
    z.object({
      electricity_meter_points: z.array(meterPointSchema),
    }),
  ),
});

export type Account = z.infer<typeof accountSchema>;

const holidaysSchema = z.record(
  z.string(),
  z.object({ events: z.array(z.object({ date: z.string().date() })) }),
);

export type BankHolidays = z.infer<typeof holidaysSchema>;

export async function fetchBankHolidays(signal: AbortSignal): Promise<BankHolidays> {
  return holidaysSchema.parse(await json('https://www.gov.uk/bank-holidays.json', {}, signal));
}

export const SESSION_QUERY = `query Sessions($account: String!) {
  savingSessions {
    events { id startAt endAt rewardPerKwhInOctoPoints }
    eventCount
    account(accountNumber: $account) {
      tokenBalance
      signedUpMeterPoint { mpan gspGroupId }
      joinedEvents { eventId startAt endAt eventType resultsStatus resultsSetAt
        energyDeltaKwh baselineConsumptionDeltaKwh consumptionDeltaKwh rewardGivenInOctoPoints rewardGivenInPence energyUsedInKwh }
    }
  }
}`;

export const ACCOUNT_CONTEXT_QUERY = `query AccountContext($account: String!) {
  account(accountNumber: $account) {
    number
    billingName
    properties(activeFrom: "2000-01-01T00:00:00Z") {
      electricityMeterPoints {
        mpan
        direction
        meters(includeInactive: true) {
          serialNumber
          smartImportElectricityMeter { deviceId }
        }
      }
    }
  }
}`;

const errorPathSchema = z.object({
  path: z.array(z.union([z.string(), z.number()])).optional(),
});

const profileFieldsSchema = z.object({
  number: z.string().nullable().optional(),
  billingName: z.string().nullable().optional(),
});

const graphqlPropertiesSchema = z.array(
  z.object({
    electricityMeterPoints: z.array(
      z.object({
        mpan: z.string(),
        direction: z.enum(['IMPORT', 'EXPORT']),
        meters: z.array(
          z.object({
            serialNumber: z.string(),
            smartImportElectricityMeter: z.object({ deviceId: z.string() }).nullable().optional(),
          }),
        ),
      }),
    ),
  }),
);

const tokenBalanceSchema = z.number().int().nonnegative().safe();

interface AccountContextResult {
  profile: { number: string | null; billingName: string | null } | null;
  accountDetails: Account | null;
  homeMiniAgreements: HomeMiniAgreements;
}

export type ReadingSpan = readonly [number, number];

export interface MeterReadingCache {
  readonly serial: string;
  readonly readings: Reading[];
  readonly covered: readonly ReadingSpan[];
}

export type ExportMeterCache =
  | { readonly status: 'none' }
  | { readonly status: 'failed' }
  | {
      readonly status: 'ready';
      readonly serial: string;
      readonly readings: Reading[];
      readonly covered: readonly ReadingSpan[];
    };

export interface AccountSnapshot {
  readonly mpan: string;
  readonly accountNumber: string;
  readonly accountHolderName: string | null;
  readonly selectedRegion?: string;
  readonly holidayRegionSource: 'Octopus grid supply point' | 'Manual override';
  readonly holidays: string[];
  readonly holidaysAvailable: boolean;
  readonly eventDays: string[];
  readonly eventHistoryIncomplete: boolean;
  readonly joinedEvents: Session[];
  readonly importPoint: MeterPoint;
  readonly exportPoints: MeterPoint[];
  readonly homeMiniAgreements: HomeMiniAgreements;
  readonly happyHourTokens: number | null;
  readonly fetchedAt: string;
}

export interface LoadOptions {
  key: string;
  account: string;
  from: string;
  to: string;
  region: string;
}

export interface LoadDependencies {
  tokenProvider?: KrakenTokenProvider;
  loadHolidays?: (signal: AbortSignal) => Promise<BankHolidays>;
  now?: number;
}

export interface BaseDatasetResult {
  dataset: Dataset;
  homeMiniJob: HomeMiniJob | null;
}

export interface RangeReadingsResult extends BaseDatasetResult {
  importMeter: MeterReadingCache;
  exportMeter: ExportMeterCache;
  token: string;
}

function restAuthHeader({ key, token }: { key: string; token?: string }): string {
  return token ? `JWT ${token}` : `Basic ${btoa(key + ':')}`;
}

export async function fetchAccount(
  key: string,
  account: string,
  signal: AbortSignal,
  token?: string,
): Promise<Account> {
  return accountSchema.parse(
    await json(
      `${REST}accounts/${encodeURIComponent(account)}/`,
      { headers: { Authorization: restAuthHeader({ key, token }) } },
      signal,
    ),
  );
}

function consumptionUrl(mpan: string, serial: string, parameters: Record<string, string>) {
  return `${REST}electricity-meter-points/${encodeURIComponent(mpan)}/meters/${encodeURIComponent(serial)}/consumption/?${new URLSearchParams(parameters)}`;
}

async function* readingPages(
  key: string,
  firstUrl: string,
  signal: AbortSignal,
  maxPages = 100,
  token?: string,
) {
  let next: string | null = firstUrl;
  const seen = new Set<string>();

  while (next) {
    if (!next.startsWith(REST) || seen.has(next) || seen.size >= maxPages)
      throw new Error('Unexpected Octopus pagination link.');

    seen.add(next);

    const page = z
      .object({ next: z.string().nullable(), results: z.array(readingSchema) })
      .parse(
        await json(next, { headers: { Authorization: restAuthHeader({ key, token }) } }, signal),
      );

    yield page.results;
    next = page.next;
  }
}

export async function fetchReadings(
  key: string,
  mpan: string,
  serial: string,
  from: string,
  to: string,
  signal: AbortSignal,
  token?: string,
): Promise<Reading[]> {
  const readings: Reading[] = [];

  const url = consumptionUrl(mpan, serial, {
    period_from: from,
    period_to: to,
    page_size: '25000',
    order_by: 'period',
  });

  for await (const page of readingPages(key, url, signal, 100, token)) readings.push(...page);

  return readings;
}

function latestValidReadingEnd(readings: readonly Reading[]): number | null {
  let latest: number | null = null;

  for (const reading of readings) {
    if (
      decimal(reading.consumption).gte(0) &&
      alignedHalfHour(reading.interval_start) &&
      elapsedHalfHour(reading.interval_start, reading.interval_end)
    ) {
      const end = milliseconds(reading.interval_end);
      if (latest === null || end > latest) latest = end;
    }
  }

  return latest;
}

/** Compare actual half-hour readings, rather than account API ordering or installation dates. */
export async function selectMeter(
  key: string,
  point: MeterPoint,
  signal: AbortSignal,
  token?: string,
): Promise<string> {
  signal.throwIfAborted();

  const serials = [...new Set(point.meters.map((meter) => meter.serial_number))].sort();

  if (serials.length === 0)
    throw new Error('Octopus returned no electricity meter for the registered meter point.');

  if (serials.length === 1) return serials[0];

  const candidates = await Promise.all(
    serials.map(async (serial) => {
      const url = consumptionUrl(point.mpan, serial, { page_size: '100', order_by: '-period' });

      try {
        for await (const page of readingPages(key, url, signal, 10, token)) {
          const latest = latestValidReadingEnd(page);
          if (latest !== null) return { serial, latest };
        }
      } catch (error) {
        if (signal.aborted || !(error instanceof HttpError) || error.status !== 404) throw error;
      }

      return { serial, latest: null };
    }),
  );

  signal.throwIfAborted();

  // Sorting serials first makes ties deterministic, independent of API response order.
  const selected = candidates.reduce<(typeof candidates)[number] | null>(
    (best, candidate) =>
      candidate.latest !== null &&
      (best === null || best.latest === null || candidate.latest > best.latest)
        ? candidate
        : best,
    null,
  );

  if (!selected)
    throw new Error(
      'No half-hourly readings were found for these electricity meters. Check that your smart meter is sending half-hourly data.',
    );

  return selected.serial;
}

async function resolveMeterReadings({
  key,
  token,
  point,
  from,
  to,
  signal,
  now,
}: {
  key: string;
  token?: string;
  point: MeterPoint;
  from: string;
  to: string;
  signal: AbortSignal;
  now: number;
}): Promise<{ serial: string; readings: Reading[] }> {
  signal.throwIfAborted();

  const serials = [...new Set(point.meters.map((meter) => meter.serial_number))].sort();

  if (serials.length === 0)
    throw new Error('Octopus returned no electricity meter for the registered meter point.');

  if (serials.length === 1) {
    const readings = await fetchReadings(key, point.mpan, serials[0], from, to, signal, token);
    return { serial: serials[0], readings };
  }

  // Fetch the required window for every candidate serial in parallel so active-window
  // meter selection finishes in one round-trip without discarding fetched readings.
  const fetched = await Promise.all(
    serials.map(async (serial) => {
      try {
        const readings = await fetchReadings(key, point.mpan, serial, from, to, signal, token);
        return { serial, readings, latest: latestValidReadingEnd(readings) };
      } catch (error) {
        if (signal.aborted || !(error instanceof HttpError) || error.status !== 404) throw error;
        return { serial, readings: [] as Reading[], latest: null };
      }
    }),
  );

  signal.throwIfAborted();

  const toMs = milliseconds(to);
  if (toMs >= now) {
    const selected = fetched.reduce<(typeof fetched)[number] | null>(
      (best, candidate) =>
        candidate.latest !== null &&
        (best === null || best.latest === null || candidate.latest > best.latest)
          ? candidate
          : best,
      null,
    );

    if (selected) {
      return { serial: selected.serial, readings: selected.readings };
    }
  }

  const serial = await selectMeter(key, point, signal, token);
  const matched = fetched.find((item) => item.serial === serial);
  return { serial, readings: matched ? matched.readings : [] };
}

export function mergeSpans(spans: readonly ReadingSpan[]): ReadingSpan[] {
  const valid = spans
    .filter(([start, end]) => start < end)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));

  const merged: ReadingSpan[] = [];

  for (const [start, end] of valid) {
    const last = merged.at(-1);
    if (last && start <= last[1]) {
      merged[decimal(merged.length).minus(1).toNumber()] = [last[0], end > last[1] ? end : last[1]];
    } else {
      merged.push([start, end]);
    }
  }

  return merged;
}

export function subtractCoveredSpans({
  start,
  end,
  covered,
}: {
  start: number;
  end: number;
  covered: readonly ReadingSpan[];
}): ReadingSpan[] {
  if (start >= end) return [];

  const merged = mergeSpans(covered);
  const missing: ReadingSpan[] = [];
  let cursor = start;

  for (const [covStart, covEnd] of merged) {
    if (covEnd <= cursor) continue;
    if (covStart >= end) break;
    if (covStart > cursor) missing.push([cursor, covStart]);
    if (covEnd > cursor) cursor = covEnd;
    if (cursor >= end) break;
  }

  if (cursor < end) missing.push([cursor, end]);
  return missing;
}

export function mergeSpanReadings({
  existing,
  incoming,
  spanStart,
  spanEnd,
}: {
  existing: readonly Reading[];
  incoming: readonly Reading[];
  spanStart: number;
  spanEnd: number;
}): Reading[] {
  const kept = existing.filter((reading) => {
    const start = milliseconds(reading.interval_start);
    return start < spanStart || start >= spanEnd;
  });

  const scopedIncoming = incoming.filter((reading) => {
    const start = milliseconds(reading.interval_start);
    return start >= spanStart && start < spanEnd;
  });

  return [...kept, ...scopedIncoming];
}

export function incrementalSyncSpans({
  start,
  end,
  covered,
  readings,
  now,
}: {
  start: number;
  end: number;
  covered: readonly ReadingSpan[];
  readings: readonly Reading[];
  now: number;
}): ReadingSpan[] {
  const spans: ReadingSpan[] = [...subtractCoveredSpans({ start, end, covered })];

  const completedEnd = roundHalfHour(now, 'floor');
  const checkEnd = end < completedEnd ? end : completedEnd;
  const recentCutoff = Temporal.Instant.fromEpochMilliseconds(now).subtract({
    milliseconds: RECENT_GAP_LOOKBACK_MS,
  }).epochMilliseconds;
  const checkStart = roundHalfHour(start > recentCutoff ? start : recentCutoff, 'ceil');

  if (checkStart < checkEnd) {
    const occupied = new Set(readings.map((reading) => milliseconds(reading.interval_start)));
    let earliestMissing: number | null = null;

    for (let time = checkStart; time < checkEnd; time = addMilliseconds(time, HALF_HOUR)) {
      if (!occupied.has(time)) {
        earliestMissing = time;
        break;
      }
    }

    if (earliestMissing !== null) {
      spans.push([earliestMissing, end]);
    }
  }

  return mergeSpans(spans);
}

function isTokenBalanceError(entry: unknown): boolean {
  const parsed = errorPathSchema.safeParse(entry);
  if (!parsed.success || !parsed.data.path) return false;
  const path = parsed.data.path;
  return (
    path.length === 3 &&
    path[0] === 'savingSessions' &&
    path[1] === 'account' &&
    path[2] === 'tokenBalance'
  );
}

async function fetchSessionsEnvelope({
  account,
  token,
  signal,
}: {
  account: string;
  token: string;
  signal: AbortSignal;
}): Promise<{ data: unknown; tokenBalanceError: boolean }> {
  const envelope = await graphqlEnvelope({
    url: GRAPHQL,
    query: SESSION_QUERY,
    variables: { account },
    signal,
    token,
  });

  if (envelope.errors.length && hasGraphqlAuthError(envelope.errors)) {
    throw new KrakenAuthError();
  }

  const nonTokenErrors = envelope.errors.filter((entry) => !isTokenBalanceError(entry));
  if (nonTokenErrors.length > 0 || !envelope.data) {
    throw new Error(GRAPHQL_ERROR_MESSAGE);
  }

  return {
    data: envelope.data,
    tokenBalanceError: envelope.errors.length > 0,
  };
}

async function fetchAccountContext({
  account,
  token,
  fromCache,
  signal,
  parentSignal,
}: {
  account: string;
  token: string;
  fromCache: boolean;
  signal: AbortSignal;
  parentSignal: AbortSignal;
}): Promise<AccountContextResult> {
  try {
    const envelope = await graphqlEnvelope({
      url: AUTH,
      query: ACCOUNT_CONTEXT_QUERY,
      variables: { account },
      signal,
      token,
    });

    if (fromCache && envelope.errors.length && hasGraphqlAuthError(envelope.errors)) {
      throw new KrakenAuthError();
    }

    let hasTopLevelError = false;
    let hasProfileError = false;
    let hasPropertiesError = false;

    for (const entry of envelope.errors) {
      const parsed = errorPathSchema.safeParse(entry);
      const path = parsed.success ? parsed.data.path : undefined;

      if (!path || path.length < 2 || path[0] !== 'account') {
        hasTopLevelError = true;
      } else if (path[1] === 'number' || path[1] === 'billingName') {
        hasProfileError = true;
      } else if (path[1] === 'properties') {
        hasPropertiesError = true;
      } else {
        hasTopLevelError = true;
      }
    }

    const accountContainer = z
      .object({ account: z.record(z.string(), z.unknown()).nullable() })
      .safeParse(envelope.data);

    if (!accountContainer.success) {
      return { profile: null, accountDetails: null, homeMiniAgreements: { status: 'failed' } };
    }

    const accountData = accountContainer.data.account;
    if (accountData === null) {
      return { profile: null, accountDetails: null, homeMiniAgreements: { status: 'failed' } };
    }

    let profile: { number: string | null; billingName: string | null } | null = null;
    if (!hasTopLevelError && !hasProfileError) {
      const parsedProfile = profileFieldsSchema.safeParse(accountData);
      if (parsedProfile.success) {
        profile = {
          number: parsedProfile.data.number ?? null,
          billingName: parsedProfile.data.billingName ?? null,
        };
      }
    }

    let accountDetails: Account | null = null;
    let homeMiniAgreements: HomeMiniAgreements = { status: 'failed' };

    if (!hasTopLevelError && !hasPropertiesError) {
      const parsedProperties = graphqlPropertiesSchema.safeParse(accountData.properties);
      if (parsedProperties.success) {
        accountDetails = {
          properties: parsedProperties.data.map((property) => ({
            electricity_meter_points: property.electricityMeterPoints.map((mp) => ({
              mpan: mp.mpan,
              is_export: mp.direction === 'EXPORT',
              meters: mp.meters.map((meter) => ({ serial_number: meter.serialNumber })),
            })),
          })),
        };

        const agreements: ElectricityAgreement[] = parsedProperties.data.flatMap((property) =>
          property.electricityMeterPoints
            .filter((mp) => mp.direction === 'IMPORT')
            .map((mp) => ({
              meterPoint: {
                mpan: mp.mpan,
                meters: mp.meters.map((meter) => ({
                  serialNumber: meter.serialNumber,
                  smartImportElectricityMeter: meter.smartImportElectricityMeter ?? null,
                })),
              },
            })),
        );

        homeMiniAgreements = { status: 'ready', agreements };
      }
    }

    return { profile, accountDetails, homeMiniAgreements };
  } catch (error) {
    if (parentSignal.aborted || signal.aborted) throw error;
    if (fromCache && isAuthFailure(error)) throw error;

    // Profile and GraphQL property discovery are optional; REST account lookup remains as fallback.
    return { profile: null, accountDetails: null, homeMiniAgreements: { status: 'failed' } };
  }
}

/** A failed optional dependency must not hide usable import-only Happy Hour results. */
async function optionalDependency<T>(
  load: () => Promise<T>,
  signal: AbortSignal,
): Promise<{ available: true; value: T } | { available: false }> {
  try {
    return { available: true, value: await load() };
  } catch (error) {
    if (signal.aborted) throw error;

    return { available: false };
  }
}

function findMeterPoints(details: Account | null, mpan: string) {
  if (!details) return null;

  const property = details.properties.find((p) =>
    p.electricity_meter_points.some((m) => m.mpan === mpan),
  );
  const imports = property?.electricity_meter_points.find((m) => m.mpan === mpan && !m.is_export);

  if (!imports) return null;

  const exports = property?.electricity_meter_points.filter((m) => m.is_export) ?? [];
  return { imports, exports };
}

export async function loadAccountSnapshot({
  key,
  account,
  region,
  signal,
  tokenProvider,
  loadHolidays,
}: {
  key: string;
  account: string;
  region: string;
  signal: AbortSignal;
  tokenProvider?: KrakenTokenProvider;
  loadHolidays?: (signal: AbortSignal) => Promise<BankHolidays>;
}): Promise<{ snapshot: AccountSnapshot; token: string }> {
  const stageController = new AbortController();
  const onParentAbort = () => stageController.abort(signal.reason);

  if (signal.aborted) {
    stageController.abort(signal.reason);
  } else {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  let token = '';
  let sessionsResponse: { data: unknown; tokenBalanceError: boolean };
  let accountContext: AccountContextResult;
  let rawHolidays: { available: true; value: BankHolidays } | { available: false };

  try {
    const authBranch = withKrakenToken({
      key,
      tokenProvider,
      signal: stageController.signal,
      run: async (resolvedToken, lease) => {
        token = resolvedToken;
        const [sessionsData, contextData] = await Promise.all([
          fetchSessionsEnvelope({
            account,
            token: resolvedToken,
            signal: stageController.signal,
          }),
          fetchAccountContext({
            account,
            token: resolvedToken,
            fromCache: lease.fromCache,
            signal: stageController.signal,
            parentSignal: signal,
          }),
        ]);
        return { sessionsData, contextData };
      },
    });

    const holidaysLoader = loadHolidays ?? fetchBankHolidays;
    const holidaysBranch = optionalDependency(() => holidaysLoader(stageController.signal), signal);

    const [authResult, holidaysResult] = await Promise.all([authBranch, holidaysBranch]);

    sessionsResponse = authResult.sessionsData;
    accountContext = authResult.contextData;
    rawHolidays = holidaysResult;
  } catch (error) {
    if (!signal.aborted) stageController.abort(error);
    throw error;
  } finally {
    signal.removeEventListener('abort', onParentAbort);
  }

  const parsedSessions = z
    .object({
      savingSessions: z.object({
        events: z.array(
          z.object({
            id: z.number(),
            startAt: iso,
            endAt: iso,
            rewardPerKwhInOctoPoints: numericSchema
              .pipe(
                z.union([
                  z.number().nonnegative(),
                  z.string().refine((value) => decimal(value).gte(0)),
                ]),
              )
              .nullish()
              .catch(null),
          }),
        ),
        eventCount: z.number(),
        account: z
          .object({
            tokenBalance: z.unknown().optional(),
            signedUpMeterPoint: z.object({ mpan: z.string(), gspGroupId: z.string() }).nullable(),
            joinedEvents: z.array(sessionSchema),
          })
          .nullable(),
      }),
    })
    .parse(sessionsResponse.data).savingSessions;

  if (!parsedSessions.account?.signedUpMeterPoint)
    throw new Error(
      'No electricity meter is registered for Saving Sessions. Join Octoplus with a smart meter sending half-hourly readings.',
    );

  const mpan = parsedSessions.account.signedUpMeterPoint.mpan;

  let points = findMeterPoints(accountContext.accountDetails, mpan);
  if (!points) {
    const restAccount = tokenProvider
      ? await withKrakenToken({
          key,
          tokenProvider,
          signal,
          run: (resolvedToken) => {
            token = resolvedToken;
            return fetchAccount(key, account, signal, resolvedToken);
          },
        })
      : await fetchAccount(key, account, signal, token);
    points = findMeterPoints(restAccount, mpan);
  }

  if (!points) throw new Error('Could not identify the registered import meter point.');

  const selectedRegion =
    region === 'auto'
      ? (inferHolidayRegion(parsedSessions.account.signedUpMeterPoint.gspGroupId) ?? undefined)
      : region;

  const holidays =
    rawHolidays.available && selectedRegion
      ? rawHolidays.value[selectedRegion]?.events.map((e) => e.date)
      : undefined;

  const eventDays = new Set<string>();
  for (const event of [...parsedSessions.events, ...parsedSessions.account.joinedEvents]) {
    for (
      let d = local(event.startAt).startOfDay();
      d.epochMilliseconds < milliseconds(event.endAt);
      d = d.add({ days: 1 })
    )
      eventDays.add(d.toPlainDate().toString());
  }

  const eventRates = new Map(
    parsedSessions.events.map((event) => [event.id, event.rewardPerKwhInOctoPoints]),
  );

  const joinedEvents: Session[] = parsedSessions.account.joinedEvents.map((session) => ({
    ...session,
    rewardPerKwhInOctoPoints: eventRates.get(session.eventId) ?? null,
  }));

  const parsedTokenBalance = sessionsResponse.tokenBalanceError
    ? null
    : tokenBalanceSchema.safeParse(parsedSessions.account.tokenBalance);

  const happyHourTokens =
    parsedTokenBalance && parsedTokenBalance.success ? parsedTokenBalance.data : null;

  const profile = accountContext.profile;

  return {
    snapshot: {
      mpan,
      accountNumber: profile?.number?.trim() || account,
      accountHolderName: profile?.billingName?.trim() || null,
      selectedRegion,
      holidayRegionSource: region === 'auto' ? 'Octopus grid supply point' : 'Manual override',
      holidays: holidays ?? [],
      holidaysAvailable: Boolean(holidays),
      eventDays: [...eventDays],
      // The API count establishes completeness; the oldest event is not a coverage boundary.
      eventHistoryIncomplete: parsedSessions.events.length !== parsedSessions.eventCount,
      joinedEvents,
      importPoint: points.imports,
      exportPoints: points.exports,
      homeMiniAgreements: accountContext.homeMiniAgreements,
      happyHourTokens,
      fetchedAt: Temporal.Now.instant().toString(),
    },
    token,
  };
}

export function requiredHistoryWindow({
  snapshot,
  from,
  to,
}: {
  snapshot: AccountSnapshot;
  from: string;
  to: string;
}): {
  historyStart: string;
  end: string;
  sessions: Session[];
  priorityDays: Set<string>;
} {
  const start = midnight(from);
  const endZdt = midnight(to).add({ days: 1 });
  const sessions = snapshot.joinedEvents.filter(
    (session) =>
      milliseconds(session.startAt) >= start.epochMilliseconds &&
      milliseconds(session.startAt) < endZdt.epochMilliseconds,
  );

  const excluded = new Set(snapshot.eventDays);
  const holidays = new Set(snapshot.holidays);
  let earliestDate = from;
  const priorityDays = new Set<string>();

  for (const session of sessions) {
    for (
      let t = milliseconds(session.startAt);
      t < milliseconds(session.endAt);
      t = addMilliseconds(t, HALF_HOUR)
    ) {
      priorityDays.add(instantString(t).slice(0, 10));
    }

    if (isHappyHour(session)) continue;

    for (const refDate of referenceDays(session, excluded, holidays)) {
      if (refDate < earliestDate) earliestDate = refDate;
      const refStart = midnight(refDate).epochMilliseconds;
      const refEnd = midnight(refDate).add({ days: 1 }).epochMilliseconds;
      priorityDays.add(instantString(refStart).slice(0, 10));
      priorityDays.add(instantString(addMilliseconds(refEnd, -1)).slice(0, 10));
    }
  }

  return {
    historyStart: midnight(earliestDate).toInstant().toString(),
    end: endZdt.toInstant().toString(),
    sessions,
    priorityDays,
  };
}

export function assembleDataset({
  snapshot,
  from,
  to,
  importMeter,
  exportMeter,
  now,
}: {
  snapshot: AccountSnapshot;
  from: string;
  to: string;
  importMeter: MeterReadingCache;
  exportMeter: ExportMeterCache;
  now?: number;
}): BaseDatasetResult {
  const { historyStart, end, sessions, priorityDays } = requiredHistoryWindow({
    snapshot,
    from,
    to,
  });

  const baselineIssues: BaselineIssue[] = [];
  if (!snapshot.holidaysAvailable) baselineIssues.push('holidays');
  if (exportMeter.status === 'failed') baselineIssues.push('exports');
  if (snapshot.eventHistoryIncomplete) baselineIssues.push('event-history');

  const homeMiniPlan = planHomeMiniFallback({
    agreements: snapshot.homeMiniAgreements,
    mpan: snapshot.mpan,
    serial: importMeter.serial,
    from: historyStart,
    to: end,
    readings: importMeter.readings,
    priorityDays,
    now,
  });

  return {
    dataset: {
      sessions,
      eventDays: snapshot.eventDays,
      imports: importMeter.readings,
      exports:
        exportMeter.status === 'ready'
          ? exportMeter.readings
          : exportMeter.status === 'none'
            ? null
            : [],
      holidays: snapshot.holidays,
      baselineIssues,
      warnings: homeMiniPlan.status === 'failed' ? [HOME_MINI_WARNING] : [],
      fetchedAt: snapshot.fetchedAt,
      mpan: snapshot.mpan,
      accountNumber: snapshot.accountNumber,
      accountHolderName: snapshot.accountHolderName,
      meterSerials: {
        import: importMeter.serial,
        export: exportMeter.status === 'ready' ? exportMeter.serial : null,
      },
      holidayRegion: snapshot.selectedRegion,
      holidayRegionSource: snapshot.holidayRegionSource,
    },
    homeMiniJob: homeMiniPlan.status === 'ready' ? homeMiniPlan.job : null,
  };
}

async function fetchMissingSpansForMeter({
  key,
  token,
  mpan,
  existing,
  startMs,
  endMs,
  incremental,
  signal,
  now,
}: {
  key: string;
  token?: string;
  mpan: string;
  existing: MeterReadingCache;
  startMs: number;
  endMs: number;
  incremental: boolean;
  signal: AbortSignal;
  now: number;
}): Promise<MeterReadingCache> {
  const spans = incremental
    ? incrementalSyncSpans({
        start: startMs,
        end: endMs,
        covered: existing.covered,
        readings: existing.readings,
        now,
      })
    : subtractCoveredSpans({ start: startMs, end: endMs, covered: existing.covered });

  if (spans.length === 0) return existing;

  const fetched = await Promise.all(
    spans.map(async ([spanStart, spanEnd]) => ({
      spanStart,
      spanEnd,
      readings: await fetchReadings(
        key,
        mpan,
        existing.serial,
        instantString(spanStart),
        instantString(spanEnd),
        signal,
        token,
      ),
    })),
  );

  let readings = existing.readings;
  const newSpans: ReadingSpan[] = [...existing.covered];

  for (const part of fetched) {
    readings = mergeSpanReadings({
      existing: readings,
      incoming: part.readings,
      spanStart: part.spanStart,
      spanEnd: part.spanEnd,
    });
    newSpans.push([part.spanStart, part.spanEnd]);
  }

  return {
    serial: existing.serial,
    readings,
    covered: mergeSpans(newSpans),
  };
}

export async function loadRangeReadings({
  key,
  snapshot,
  from,
  to,
  signal,
  tokenProvider,
  initialToken,
  existingImport,
  existingExport,
  incremental = false,
  now = Temporal.Now.instant().epochMilliseconds,
}: {
  key: string;
  snapshot: AccountSnapshot;
  from: string;
  to: string;
  signal: AbortSignal;
  tokenProvider?: KrakenTokenProvider;
  initialToken?: string;
  existingImport?: MeterReadingCache | null;
  existingExport?: ExportMeterCache | null;
  incremental?: boolean;
  now?: number;
}): Promise<RangeReadingsResult> {
  const { historyStart, end } = requiredHistoryWindow({ snapshot, from, to });
  const startMs = milliseconds(historyStart);
  const endMs = milliseconds(end);

  const importSerialStillListed =
    existingImport &&
    snapshot.importPoint.meters.some((meter) => meter.serial_number === existingImport.serial);

  const exportPoint = snapshot.exportPoints.length === 1 ? snapshot.exportPoints[0] : null;
  const exportSerialStillListed =
    exportPoint &&
    existingExport?.status === 'ready' &&
    exportPoint.meters.some((meter) => meter.serial_number === existingExport.serial);

  const runWithToken = async (activeToken: string) => {
    const [importMeter, exportMeter] = await Promise.all([
      (async (): Promise<MeterReadingCache> => {
        if (importSerialStillListed && existingImport) {
          return fetchMissingSpansForMeter({
            key,
            token: activeToken,
            mpan: snapshot.mpan,
            existing: existingImport,
            startMs,
            endMs,
            incremental,
            signal,
            now,
          });
        }

        const resolved = await resolveMeterReadings({
          key,
          token: activeToken,
          point: snapshot.importPoint,
          from: historyStart,
          to: end,
          signal,
          now,
        });

        return {
          serial: resolved.serial,
          readings: resolved.readings,
          covered: [[startMs, endMs]],
        };
      })(),
      optionalDependency<ExportMeterCache>(async () => {
        if (snapshot.exportPoints.length === 0) return { status: 'none' };
        if (snapshot.exportPoints.length !== 1 || !exportPoint)
          throw new Error('Ambiguous export meter points.');

        if (exportSerialStillListed && existingExport?.status === 'ready') {
          const updated = await fetchMissingSpansForMeter({
            key,
            token: activeToken,
            mpan: exportPoint.mpan,
            existing: existingExport,
            startMs,
            endMs,
            incremental,
            signal,
            now,
          });
          return { status: 'ready', ...updated };
        }

        const resolved = await resolveMeterReadings({
          key,
          token: activeToken,
          point: exportPoint,
          from: historyStart,
          to: end,
          signal,
          now,
        });

        return {
          status: 'ready',
          serial: resolved.serial,
          readings: resolved.readings,
          covered: [[startMs, endMs]],
        };
      }, signal).then((result): ExportMeterCache =>
        result.available ? result.value : { status: 'failed' },
      ),
    ]);

    return { importMeter, exportMeter, token: activeToken };
  };

  const result = tokenProvider
    ? await withKrakenToken({
        key,
        tokenProvider,
        signal,
        run: (resolvedToken) => runWithToken(resolvedToken),
      })
    : initialToken
      ? await runWithToken(initialToken)
      : await withKrakenToken({
          key,
          signal,
          run: (resolvedToken) => runWithToken(resolvedToken),
        });

  const assembled = assembleDataset({
    snapshot,
    from,
    to,
    importMeter: result.importMeter,
    exportMeter: result.exportMeter,
    now,
  });

  return {
    ...assembled,
    importMeter: result.importMeter,
    exportMeter: result.exportMeter,
    token: result.token,
  };
}

export async function loadBaseDataset(
  options: LoadOptions,
  signal: AbortSignal,
  deps?: LoadDependencies,
): Promise<BaseDatasetResult> {
  const { snapshot, token } = await loadAccountSnapshot({
    key: options.key,
    account: options.account,
    region: options.region,
    signal,
    tokenProvider: deps?.tokenProvider,
    loadHolidays: deps?.loadHolidays,
  });

  const result = await loadRangeReadings({
    key: options.key,
    snapshot,
    from: options.from,
    to: options.to,
    signal,
    tokenProvider: deps?.tokenProvider,
    initialToken: token,
    now: deps?.now,
  });

  return { dataset: result.dataset, homeMiniJob: result.homeMiniJob };
}

export async function loadDataset(
  options: LoadOptions,
  signal: AbortSignal,
  deps?: LoadDependencies,
): Promise<Dataset> {
  const { snapshot, token } = await loadAccountSnapshot({
    key: options.key,
    account: options.account,
    region: options.region,
    signal,
    tokenProvider: deps?.tokenProvider,
    loadHolidays: deps?.loadHolidays,
  });

  const result = await loadRangeReadings({
    key: options.key,
    snapshot,
    from: options.from,
    to: options.to,
    signal,
    tokenProvider: deps?.tokenProvider,
    initialToken: token,
    now: deps?.now,
  });

  if (!result.homeMiniJob) return result.dataset;

  const homeMini = await fetchHomeMiniTelemetry({
    deviceId: result.homeMiniJob.deviceId,
    windows: result.homeMiniJob.windows,
    token: result.token,
    key: options.key,
    tokenProvider: deps?.tokenProvider,
    signal,
  });

  return applyHomeMiniResult(result.dataset, homeMini);
}
