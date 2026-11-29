import {
  AUTH,
  GRAPHQL,
  HttpError,
  KrakenAuthError,
  graphql,
  graphqlEnvelope,
  hasGraphqlAuthError,
  json,
} from './transport';
export { AUTH, GRAPHQL, graphql } from './transport';
import { decimal } from '../domain/decimal';
import {
  alignedHalfHour,
  elapsedHalfHour,
  Temporal,
  midnight,
  local,
  milliseconds,
} from '../domain/time';
import { numericSchema } from './numericSchema';
import { z } from 'zod';
import {
  HOME_MINI_WARNING,
  applyHomeMiniResult,
  electricityAgreementsSchema,
  fetchHomeMiniTelemetry,
  planHomeMiniFallback,
  type HomeMiniAgreements,
  type HomeMiniJob,
} from './homeMini';
import { isAuthFailure, withKrakenToken, type KrakenTokenProvider } from './krakenAuth';
import { inferHolidayRegion } from '../domain/region';
import type { BaselineIssue, Dataset, Reading } from '../domain/types';

// Avoid runtime code generation, including Zod's eval probe, under the production CSP.
z.config({ jitless: true });

const REST = 'https://api.oegb-kraken.energy/v1/';

const nullable = numericSchema.nullable();
const iso = z.string().datetime({ offset: true });

const sessionSchema = z.object({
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
});

const readingSchema = z.object({
  interval_start: iso,
  interval_end: iso,
  consumption: numericSchema,
});

const meterPoint = z.object({
  mpan: z.string(),
  is_export: z.boolean(),
  meters: z.array(z.object({ serial_number: z.string() })),
});

export const accountSchema = z.object({
  properties: z.array(
    z.object({
      electricity_meter_points: z.array(meterPoint),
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
    electricityAgreements(active: true) {
      meterPoint {
        mpan
        meters(includeInactive: false) {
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

interface AccountContextResult {
  profile: { number: string | null; billingName: string | null } | null;
  homeMiniAgreements: HomeMiniAgreements;
}

export async function fetchAccount(
  key: string,
  account: string,
  signal: AbortSignal,
): Promise<Account> {
  return accountSchema.parse(
    await json(
      `${REST}accounts/${encodeURIComponent(account)}/`,
      { headers: { Authorization: `Basic ${btoa(key + ':')}` } },
      signal,
    ),
  );
}

function consumptionUrl(mpan: string, serial: string, parameters: Record<string, string>) {
  return `${REST}electricity-meter-points/${encodeURIComponent(mpan)}/meters/${encodeURIComponent(serial)}/consumption/?${new URLSearchParams(parameters)}`;
}

async function* readingPages(key: string, firstUrl: string, signal: AbortSignal, maxPages = 100) {
  let next: string | null = firstUrl;
  const seen = new Set<string>();

  while (next) {
    if (!next.startsWith(REST) || seen.has(next) || seen.size >= maxPages)
      throw new Error('Unexpected Octopus pagination link.');

    seen.add(next);

    const page = z
      .object({ next: z.string().nullable(), results: z.array(readingSchema) })
      .parse(await json(next, { headers: { Authorization: `Basic ${btoa(key + ':')}` } }, signal));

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
): Promise<Reading[]> {
  const readings: Reading[] = [];

  const url = consumptionUrl(mpan, serial, {
    period_from: from,
    period_to: to,
    page_size: '25000',
    order_by: 'period',
  });

  for await (const page of readingPages(key, url, signal)) readings.push(...page);

  return readings;
}

type MeterPoint = z.infer<typeof meterPoint>;

/** Compare actual half-hour readings, rather than account API ordering or installation dates. */
export async function selectMeter(
  key: string,
  point: MeterPoint,
  signal: AbortSignal,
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
        for await (const page of readingPages(key, url, signal, 10)) {
          const valid = page.filter((reading) => {
            return (
              decimal(reading.consumption).gte(0) &&
              alignedHalfHour(reading.interval_start) &&
              elapsedHalfHour(reading.interval_start, reading.interval_end)
            );
          });

          if (valid.length)
            return {
              serial,
              latest: valid
                .map((reading) => milliseconds(reading.interval_end))
                .reduce((latest, time) => (time > latest ? time : latest)),
            };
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
    let hasAgreementsError = false;

    for (const entry of envelope.errors) {
      const parsed = errorPathSchema.safeParse(entry);
      const path = parsed.success ? parsed.data.path : undefined;

      if (!path || path.length < 2 || path[0] !== 'account') {
        hasTopLevelError = true;
      } else if (path[1] === 'number' || path[1] === 'billingName') {
        hasProfileError = true;
      } else if (path[1] === 'electricityAgreements') {
        hasAgreementsError = true;
      } else {
        hasTopLevelError = true;
      }
    }

    const accountContainer = z
      .object({ account: z.record(z.string(), z.unknown()).nullable() })
      .safeParse(envelope.data);

    if (!accountContainer.success) {
      return { profile: null, homeMiniAgreements: { status: 'failed' } };
    }

    const accountData = accountContainer.data.account;
    if (accountData === null) {
      return { profile: null, homeMiniAgreements: { status: 'failed' } };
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

    let homeMiniAgreements: HomeMiniAgreements = { status: 'failed' };
    if (!hasTopLevelError && !hasAgreementsError) {
      const parsedAgreements = electricityAgreementsSchema.safeParse(
        accountData.electricityAgreements,
      );
      if (parsedAgreements.success) {
        homeMiniAgreements = { status: 'ready', agreements: parsedAgreements.data };
      }
    }

    return { profile, homeMiniAgreements };
  } catch (error) {
    if (parentSignal.aborted || signal.aborted) throw error;
    if (fromCache && isAuthFailure(error)) throw error;

    // Profile and Home Mini discovery are optional; they must not prevent meter results from loading.
    return { profile: null, homeMiniAgreements: { status: 'failed' } };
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

export interface BaseDatasetResult {
  dataset: Dataset;
  homeMiniJob: HomeMiniJob | null;
}

async function loadBaseWithToken(
  options: LoadOptions,
  signal: AbortSignal,
  deps?: LoadDependencies,
): Promise<BaseDatasetResult & { token: string }> {
  const { key, account, from, to, region } = options;

  const stageController = new AbortController();
  const onParentAbort = () => stageController.abort(signal.reason);

  if (signal.aborted) {
    stageController.abort(signal.reason);
  } else {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  let token = '';
  let rawSessions: unknown;
  let accountContext: AccountContextResult;
  let details: Account;
  let rawHolidays: { available: true; value: BankHolidays } | { available: false };

  try {
    const authBranch = withKrakenToken({
      key,
      tokenProvider: deps?.tokenProvider,
      signal: stageController.signal,
      run: async (resolvedToken, lease) => {
        token = resolvedToken;
        const [sessionsData, contextData] = await Promise.all([
          graphql(GRAPHQL, SESSION_QUERY, { account }, stageController.signal, resolvedToken),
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

    const holidaysLoader = deps?.loadHolidays ?? fetchBankHolidays;
    const holidaysBranch = optionalDependency(() => holidaysLoader(stageController.signal), signal);

    const [authResult, accountDetails, holidaysResult] = await Promise.all([
      authBranch,
      fetchAccount(key, account, stageController.signal),
      holidaysBranch,
    ]);

    rawSessions = authResult.sessionsData;
    accountContext = authResult.contextData;
    details = accountDetails;
    rawHolidays = holidaysResult;
  } catch (error) {
    if (!signal.aborted) stageController.abort(error);
    throw error;
  } finally {
    signal.removeEventListener('abort', onParentAbort);
  }

  const data = z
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
            signedUpMeterPoint: z.object({ mpan: z.string(), gspGroupId: z.string() }).nullable(),
            joinedEvents: z.array(sessionSchema),
          })
          .nullable(),
      }),
    })
    .parse(rawSessions).savingSessions;

  if (!data.account?.signedUpMeterPoint)
    throw new Error(
      'No electricity meter is registered for Saving Sessions. Join Octoplus with a smart meter sending half-hourly readings.',
    );

  const mpan = data.account.signedUpMeterPoint.mpan;

  const property = details.properties.find((p) =>
    p.electricity_meter_points.some((m) => m.mpan === mpan),
  );

  const imports = property?.electricity_meter_points.find((m) => m.mpan === mpan && !m.is_export);
  const exports = property?.electricity_meter_points.filter((m) => m.is_export) ?? [];

  if (!imports) throw new Error('Could not identify the registered import meter point.');

  const selectedRegion =
    region === 'auto' ? inferHolidayRegion(data.account.signedUpMeterPoint.gspGroupId) : region;

  const baselineIssues: BaselineIssue[] = [];

  const holidays =
    rawHolidays.available && selectedRegion
      ? rawHolidays.value[selectedRegion]?.events.map((e) => e.date)
      : undefined;

  if (!holidays) baselineIssues.push('holidays');

  const start = midnight(from);
  const end = midnight(to).add({ days: 1 });
  const historyStart = start.subtract({ days: 60 }).toInstant().toString();

  const [importMeter, linkedExport] = await Promise.all([
    (async () => {
      const serial = await selectMeter(key, imports, signal);

      const readings = await fetchReadings(
        key,
        mpan,
        serial,
        historyStart,
        end.toInstant().toString(),
        signal,
      );

      return { serial, readings };
    })(),
    optionalDependency(async () => {
      if (exports.length === 0) return null;
      if (exports.length !== 1) throw new Error('Ambiguous export meter points.');

      const serial = await selectMeter(key, exports[0], signal);

      const readings = await fetchReadings(
        key,
        exports[0].mpan,
        serial,
        historyStart,
        end.toInstant().toString(),
        signal,
      );

      return { serial, readings };
    }, signal),
  ]);

  const homeMiniPlan = planHomeMiniFallback({
    agreements: accountContext.homeMiniAgreements,
    mpan,
    serial: importMeter.serial,
    from: historyStart,
    to: end.toInstant().toString(),
    readings: importMeter.readings,
  });

  if (!linkedExport.available) baselineIssues.push('exports');
  // The API count establishes completeness; the oldest event is not a coverage boundary.
  if (data.events.length !== data.eventCount) baselineIssues.push('event-history');

  const eventDays = new Set<string>();

  for (const event of [...data.events, ...data.account.joinedEvents]) {
    for (
      let d = local(event.startAt).startOfDay();
      d.epochMilliseconds < milliseconds(event.endAt);
      d = d.add({ days: 1 })
    )
      eventDays.add(d.toPlainDate().toString());
  }

  const eventRates = new Map(
    data.events.map((event) => [event.id, event.rewardPerKwhInOctoPoints]),
  );

  const profile = accountContext.profile;

  return {
    dataset: {
      sessions: data.account.joinedEvents
        .filter(
          (s) =>
            milliseconds(s.startAt) >= start.epochMilliseconds &&
            milliseconds(s.startAt) < end.epochMilliseconds,
        )
        .map((session) => ({
          ...session,
          rewardPerKwhInOctoPoints: eventRates.get(session.eventId) ?? null,
        })),
      eventDays: [...eventDays],
      imports: importMeter.readings,
      exports: linkedExport.available ? (linkedExport.value?.readings ?? null) : [],
      holidays: holidays ?? [],
      baselineIssues,
      warnings: homeMiniPlan.status === 'failed' ? [HOME_MINI_WARNING] : [],
      fetchedAt: Temporal.Now.instant().toString(),
      mpan,
      accountNumber: profile?.number?.trim() || account,
      accountHolderName: profile?.billingName?.trim() || null,
      meterSerials: {
        import: importMeter.serial,
        export: linkedExport.available ? (linkedExport.value?.serial ?? null) : null,
      },
      holidayRegion: selectedRegion ?? undefined,
      holidayRegionSource: region === 'auto' ? 'Octopus grid supply point' : 'Manual override',
    },
    homeMiniJob: homeMiniPlan.status === 'ready' ? homeMiniPlan.job : null,
    token,
  };
}

export async function loadBaseDataset(
  options: LoadOptions,
  signal: AbortSignal,
  deps?: LoadDependencies,
): Promise<BaseDatasetResult> {
  const { dataset, homeMiniJob } = await loadBaseWithToken(options, signal, deps);
  return { dataset, homeMiniJob };
}

export async function loadDataset(
  options: LoadOptions,
  signal: AbortSignal,
  deps?: LoadDependencies,
): Promise<Dataset> {
  const { dataset, homeMiniJob, token } = await loadBaseWithToken(options, signal, deps);

  if (!homeMiniJob) return dataset;

  const homeMini = await fetchHomeMiniTelemetry({
    deviceId: homeMiniJob.deviceId,
    windows: homeMiniJob.windows,
    token,
    key: options.key,
    tokenProvider: deps?.tokenProvider,
    signal,
  });

  return applyHomeMiniResult(dataset, homeMini);
}
