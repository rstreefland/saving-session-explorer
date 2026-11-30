import { decimal } from '../domain/decimal';
import { Temporal } from '../domain/time';
import { useEffect, useMemo, useRef, useState } from 'react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchHappyHourTokens } from '../api/happyHourTokens';
import {
  assembleDataset,
  fetchBankHolidays,
  loadAccountSnapshot,
  loadRangeReadings,
  type AccountSnapshot,
  type ExportMeterCache,
  type loadDataset,
  type LoadOptions,
  type MeterReadingCache,
} from '../api/client';
import {
  applyHomeMiniResult,
  fetchHomeMiniTelemetry,
  type HomeMiniJob,
  type HomeMiniPendingRange,
} from '../api/homeMini';
import { createKrakenTokenProvider, type KrakenTokenProvider } from '../api/krakenAuth';
import {
  clearAccountCache,
  readAccountCache,
  writeAccountCache,
  type CachedAccountEntry,
} from '../api/localCache';
import type { Dataset, Reading } from '../domain/types';

interface Request {
  options: LoadOptions;
  scope: number;
}

interface AccountIdentity {
  key: string;
  account: string;
  scope: number;
  tokenProvider: KrakenTokenProvider;
}

interface CachedBankHolidays {
  value: Awaited<ReturnType<typeof fetchBankHolidays>>;
  expiresAt: Temporal.Instant;
}

interface LoadedBase {
  dataset: Dataset;
  homeMiniJob: HomeMiniJob | null;
  happyHourTokens: number | null;
  revision: number;
}

interface ScopeDataCache {
  scope: number;
  snapshot: AccountSnapshot | null;
  importMeter: MeterReadingCache | null;
  exportMeter: ExportMeterCache | null;
  homeMini: { serial: string; readings: Reading[] } | null;
}

interface HydratedView {
  scope: number;
  from: string;
  to: string;
  region: string;
  dataset: Dataset;
  happyHourTokens: number | null;
}

const HOLIDAYS_TTL_HOURS = 1;

const queryKey = (request: Request | null) =>
  request
    ? ['sessions', request.scope, request.options.region, request.options.from, request.options.to]
    : ['sessions', 'idle'];

function buildHydratedDataset({
  cached,
  from,
  to,
}: {
  cached: CachedAccountEntry;
  from: string;
  to: string;
}): Dataset {
  const base = assembleDataset({
    snapshot: cached.snapshot,
    from,
    to,
    importMeter: cached.importMeter,
    exportMeter: cached.exportMeter,
  });

  if (cached.homeMini && cached.homeMini.serial === cached.importMeter.serial) {
    return applyHomeMiniResult(base.dataset, {
      readings: cached.homeMini.readings,
      unavailable: false,
    });
  }

  return base.dataset;
}

/** Credentials live in closures, never query keys or persisted caches. */
export function useSessionData(
  load?: typeof loadDataset,
  initialOptions: () => LoadOptions | null = () => null,
) {
  const client = useQueryClient();

  const [request, setRequest] = useState<Request | null>(() => {
    const options = initialOptions();

    return options ? { options, scope: 1 } : null;
  });

  const [hydratedView, setHydratedView] = useState<HydratedView | null>(null);

  const identity = useRef<AccountIdentity | null>(null);
  if (identity.current === null && request) {
    identity.current = {
      key: request.options.key,
      account: request.options.account,
      scope: 1,
      tokenProvider: createKrakenTokenProvider({ key: request.options.key }),
    };
  }

  const scopeCache = useRef<ScopeDataCache | null>(null);
  const forceRefreshRef = useRef(false);
  const nextScope = useRef(request ? 1 : 0);
  const nextRevision = useRef(0);
  const activeScope = useRef<number | null>(request ? request.scope : null);

  useEffect(
    () => () => {
      identity.current?.tokenProvider.clear();
    },
    [],
  );

  const query = useQuery<LoadedBase>({
    queryKey: queryKey(request),
    enabled: request !== null,
    queryFn: request
      ? async ({ signal }) => {
          const revision = (nextRevision.current = decimal(nextRevision.current)
            .plus(1)
            .toNumber());

          if (load) {
            const dataset = await load(request.options, signal);
            return {
              dataset,
              homeMiniJob: null,
              happyHourTokens: null,
              revision,
            };
          }

          const requestScope = request.scope;
          const forceRefresh = forceRefreshRef.current;
          forceRefreshRef.current = false;

          const tokenProvider =
            identity.current?.scope === requestScope ? identity.current.tokenProvider : undefined;

          const loadHolidays = (holidaySignal: AbortSignal) => {
            holidaySignal.throwIfAborted();
            const cached = client.getQueryData<CachedBankHolidays>(['bank-holidays']);
            if (cached && Temporal.Instant.compare(Temporal.Now.instant(), cached.expiresAt) < 0) {
              return Promise.resolve(cached.value);
            }

            return fetchBankHolidays(holidaySignal).then((value) => {
              if (!holidaySignal.aborted && activeScope.current === requestScope) {
                client.setQueryData<CachedBankHolidays>(['bank-holidays'], {
                  value,
                  expiresAt: Temporal.Now.instant().add({ hours: HOLIDAYS_TTL_HOURS }),
                });
              }
              return value;
            });
          };

          const inMemory = scopeCache.current?.scope === requestScope ? scopeCache.current : null;

          // On in-session range changes, reuse the cached account snapshot and already-loaded
          // meter readings without re-fetching account metadata or re-probing meters.
          if (!forceRefresh && inMemory?.snapshot && inMemory.importMeter && inMemory.exportMeter) {
            const rangeResult = await loadRangeReadings({
              key: request.options.key,
              snapshot: inMemory.snapshot,
              from: request.options.from,
              to: request.options.to,
              signal,
              tokenProvider,
              existingImport: inMemory.importMeter,
              existingExport: inMemory.exportMeter,
              incremental: false,
            });

            if (activeScope.current === requestScope && !signal.aborted) {
              scopeCache.current = {
                scope: requestScope,
                snapshot: inMemory.snapshot,
                importMeter: rangeResult.importMeter,
                exportMeter: rangeResult.exportMeter,
                homeMini: inMemory.homeMini,
              };

              void writeAccountCache({
                account: request.options.account,
                key: request.options.key,
                entry: {
                  cachedAt: Temporal.Now.instant().toString(),
                  snapshot: inMemory.snapshot,
                  importMeter: rangeResult.importMeter,
                  exportMeter: rangeResult.exportMeter,
                  homeMini: inMemory.homeMini,
                },
              });
            }

            return {
              dataset: rangeResult.dataset,
              homeMiniJob: rangeResult.homeMiniJob,
              happyHourTokens: inMemory.snapshot.happyHourTokens,
              revision,
            };
          }

          let diskCached: CachedAccountEntry | null = null;
          if (!forceRefresh) {
            diskCached = await readAccountCache({
              account: request.options.account,
              key: request.options.key,
            });
            signal.throwIfAborted();

            if (diskCached && activeScope.current === requestScope) {
              setHydratedView({
                scope: requestScope,
                from: request.options.from,
                to: request.options.to,
                region: request.options.region,
                dataset: buildHydratedDataset({
                  cached: diskCached,
                  from: request.options.from,
                  to: request.options.to,
                }),
                happyHourTokens: diskCached.snapshot.happyHourTokens,
              });
            }
          }

          const { snapshot, token } = await loadAccountSnapshot({
            key: request.options.key,
            account: request.options.account,
            region: request.options.region,
            signal,
            tokenProvider,
            loadHolidays,
          });

          const rangeResult = await loadRangeReadings({
            key: request.options.key,
            snapshot,
            from: request.options.from,
            to: request.options.to,
            signal,
            tokenProvider,
            initialToken: token,
            existingImport: !forceRefresh ? diskCached?.importMeter : null,
            existingExport: !forceRefresh ? diskCached?.exportMeter : null,
            incremental: Boolean(!forceRefresh && diskCached),
          });

          if (activeScope.current === requestScope && !signal.aborted) {
            const preservedHomeMini =
              !forceRefresh &&
              diskCached?.homeMini &&
              diskCached.homeMini.serial === rangeResult.importMeter.serial
                ? diskCached.homeMini
                : null;

            scopeCache.current = {
              scope: requestScope,
              snapshot,
              importMeter: rangeResult.importMeter,
              exportMeter: rangeResult.exportMeter,
              homeMini: preservedHomeMini,
            };
            setHydratedView(null);

            void writeAccountCache({
              account: request.options.account,
              key: request.options.key,
              entry: {
                cachedAt: Temporal.Now.instant().toString(),
                snapshot,
                importMeter: rangeResult.importMeter,
                exportMeter: rangeResult.exportMeter,
                homeMini: preservedHomeMini,
              },
            });
          }

          return {
            dataset: rangeResult.dataset,
            homeMiniJob: rangeResult.homeMiniJob,
            happyHourTokens: snapshot.happyHourTokens,
            revision,
          };
        }
      : skipToken,
  });

  const base = request ? (query.data ?? null) : null;
  const homeMiniJob = base && !query.isFetching && !query.isError ? base.homeMiniJob : null;

  const homeMini = useQuery({
    queryKey:
      request && base
        ? [
            'home-mini',
            request.scope,
            request.options.region,
            request.options.from,
            request.options.to,
            base.revision,
          ]
        : ['home-mini', 'idle'],
    enabled: request !== null && homeMiniJob !== null,
    staleTime: Infinity,
    queryFn:
      request && homeMiniJob
        ? async ({ signal }) => {
            const requestScope = request.scope;
            const tokenProvider =
              identity.current?.scope === requestScope ? identity.current.tokenProvider : undefined;

            const result = await fetchHomeMiniTelemetry({
              deviceId: homeMiniJob.deviceId,
              windows: homeMiniJob.windows,
              key: request.options.key,
              tokenProvider,
              signal,
            });

            const currentCache = scopeCache.current;
            if (
              activeScope.current === requestScope &&
              !signal.aborted &&
              currentCache?.scope === requestScope &&
              currentCache.snapshot &&
              currentCache.importMeter &&
              currentCache.exportMeter
            ) {
              const { snapshot, importMeter, exportMeter } = currentCache;
              const updatedHomeMini = {
                serial: importMeter.serial,
                readings: result.readings,
              };
              scopeCache.current = {
                ...currentCache,
                homeMini: updatedHomeMini,
              };

              void writeAccountCache({
                account: request.options.account,
                key: request.options.key,
                entry: {
                  cachedAt: Temporal.Now.instant().toString(),
                  snapshot,
                  importMeter,
                  exportMeter,
                  homeMini: updatedHomeMini,
                },
              });
            }

            return result;
          }
        : skipToken,
  });

  const activeHydrated =
    request !== null &&
    base === null &&
    !query.isError &&
    hydratedView !== null &&
    hydratedView.scope === request.scope &&
    hydratedView.from === request.options.from &&
    hydratedView.to === request.options.to &&
    hydratedView.region === request.options.region
      ? hydratedView
      : null;

  const data = useMemo(() => {
    if (base) {
      if (!homeMini.data) return base.dataset;
      return applyHomeMiniResult(base.dataset, homeMini.data);
    }
    return activeHydrated?.dataset ?? null;
  }, [base, homeMini.data, activeHydrated]);

  const homeMiniPendingRange: HomeMiniPendingRange | null =
    request !== null && homeMiniJob !== null && !homeMini.isError && homeMini.isFetching
      ? homeMiniJob.range
      : null;

  const tokens = useQuery({
    queryKey: ['happy-hour-tokens', request?.scope ?? 'idle'],
    enabled: Boolean(load) && request !== null,
    queryFn:
      load && request
        ? ({ signal }) =>
            fetchHappyHourTokens({
              key: request.options.key,
              account: request.options.account,
              signal,
              tokenProvider:
                identity.current?.scope === request.scope
                  ? identity.current.tokenProvider
                  : undefined,
            })
        : skipToken,
  });

  function reset(forget = false) {
    activeScope.current = null;
    scopeCache.current = null;
    forceRefreshRef.current = false;
    setHydratedView(null);
    void client.cancelQueries({ queryKey: ['sessions'] });
    void client.cancelQueries({ queryKey: ['home-mini'] });
    void client.cancelQueries({ queryKey: ['happy-hour-tokens'] });
    setRequest(null);

    if (forget) {
      identity.current?.tokenProvider.clear();
      client.clear();
      identity.current = null;
      if (!load) void clearAccountCache().catch(() => {});
    }
  }

  function connect(options: LoadOptions) {
    let current = identity.current;

    if (!current || current.key !== options.key || current.account !== options.account) {
      current?.tokenProvider.clear();
      scopeCache.current = null;
      setHydratedView(null);
      void client.cancelQueries();
      client.clear();
      if (!load && current) void clearAccountCache().catch(() => {});
      current = {
        key: options.key,
        account: options.account,
        scope: (nextScope.current = decimal(nextScope.current).plus(1).toNumber()),
        tokenProvider: createKrakenTokenProvider({ key: options.key }),
      };
    }

    activeScope.current = current.scope;

    const isManualRefresh = request?.scope === current.scope;
    if (isManualRefresh) {
      forceRefreshRef.current = true;
      scopeCache.current = null;
      setHydratedView(null);
      void client.cancelQueries({ queryKey: ['home-mini'] });
      if (load) void tokens.refetch();
    }

    identity.current = current;
    const next = { options, scope: current.scope };

    if (JSON.stringify(queryKey(next)) === JSON.stringify(queryKey(request))) {
      void query.refetch();
    } else {
      setRequest(next);
    }
  }

  function changeRange(from: string, to: string) {
    if (!request || (request.options.from === from && request.options.to === to)) return;

    void client.cancelQueries({ queryKey: ['home-mini'] });
    setRequest({ ...request, options: { ...request.options, from, to } });
  }

  const happyHourTokens = load
    ? request && !tokens.isError
      ? (tokens.data ?? null)
      : null
    : base
      ? base.happyHourTokens
      : (activeHydrated?.happyHourTokens ?? null);

  const happyHourTokensLoading = load
    ? request !== null && tokens.isPending && tokens.isFetching
    : request !== null && !base && !activeHydrated && query.isFetching;

  return {
    changeRange,
    data,
    homeMiniPendingRange,
    happyHourTokens,
    happyHourTokensLoading,
    busy: request !== null && query.isFetching && !activeHydrated,
    error: request && query.error ? query.error.message : '',
    connect,
    reset,
  };
}
