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
  mergeHomeMiniCache,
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
  refreshId: number;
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
  cachedHomeMini: Reading[];
}

interface ScopeDataCache {
  scope: number;
  snapshot: AccountSnapshot;
  importMeter: MeterReadingCache;
  exportMeter: ExportMeterCache;
  homeMini: { serial: string; readings: Reading[] } | null;
}

interface HydratedCacheState {
  scope: number;
  cached: CachedAccountEntry;
}

const HOLIDAYS_TTL_HOURS = 1;

const queryKey = (request: Request | null) =>
  request
    ? [
        'sessions',
        request.scope,
        request.refreshId,
        request.options.region,
        request.options.from,
        request.options.to,
      ]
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

    return options ? { options, scope: 1, refreshId: 0 } : null;
  });

  const [hydratedCache, setHydratedCache] = useState<HydratedCacheState | null>(null);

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
  const committedRefreshRef = useRef<{ scope: number; refreshId: number }>({
    scope: request ? 1 : 0,
    refreshId: 0,
  });
  const nextScope = useRef(request ? 1 : 0);
  const nextRevision = useRef(0);
  const activeScope = useRef<number | null>(request ? request.scope : null);

  useEffect(
    () => () => {
      identity.current?.tokenProvider.clear();
    },
    [],
  );

  function persistScopeCache({
    account,
    key,
    cache,
  }: {
    account: string;
    key: string;
    cache: ScopeDataCache;
  }) {
    scopeCache.current = cache;
    void writeAccountCache({
      account,
      key,
      entry: {
        cachedAt: Temporal.Now.instant().toString(),
        snapshot: cache.snapshot,
        importMeter: cache.importMeter,
        exportMeter: cache.exportMeter,
        homeMini: cache.homeMini,
      },
    });
  }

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
              cachedHomeMini: [],
            };
          }

          const requestScope = request.scope;
          const needsFullRefresh =
            request.refreshId > 0 &&
            (committedRefreshRef.current.scope !== requestScope ||
              committedRefreshRef.current.refreshId < request.refreshId);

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
          if (!needsFullRefresh && inMemory) {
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

            const preservedHomeMini =
              inMemory.homeMini && inMemory.homeMini.serial === rangeResult.importMeter.serial
                ? {
                    serial: rangeResult.importMeter.serial,
                    readings: mergeHomeMiniCache({
                      existing: inMemory.homeMini.readings,
                      incoming: [],
                      standardImports: rangeResult.importMeter.readings,
                    }),
                  }
                : null;

            if (activeScope.current === requestScope && !signal.aborted) {
              persistScopeCache({
                account: request.options.account,
                key: request.options.key,
                cache: {
                  scope: requestScope,
                  snapshot: inMemory.snapshot,
                  importMeter: rangeResult.importMeter,
                  exportMeter: rangeResult.exportMeter,
                  homeMini: preservedHomeMini,
                },
              });
            }

            return {
              dataset: rangeResult.dataset,
              homeMiniJob: rangeResult.homeMiniJob,
              happyHourTokens: inMemory.snapshot.happyHourTokens,
              revision,
              cachedHomeMini: preservedHomeMini?.readings ?? [],
            };
          }

          let diskCached: CachedAccountEntry | null = null;
          if (!needsFullRefresh) {
            diskCached = await readAccountCache({
              account: request.options.account,
              key: request.options.key,
            });
            signal.throwIfAborted();

            if (diskCached && activeScope.current === requestScope) {
              setHydratedCache({ scope: requestScope, cached: diskCached });
            }
          }

          try {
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
              existingImport: !needsFullRefresh ? diskCached?.importMeter : null,
              existingExport: !needsFullRefresh ? diskCached?.exportMeter : null,
              incremental: Boolean(!needsFullRefresh && diskCached),
            });

            const preservedHomeMini =
              !needsFullRefresh &&
              diskCached?.homeMini &&
              diskCached.homeMini.serial === rangeResult.importMeter.serial
                ? {
                    serial: rangeResult.importMeter.serial,
                    readings: mergeHomeMiniCache({
                      existing: diskCached.homeMini.readings,
                      incoming: [],
                      standardImports: rangeResult.importMeter.readings,
                    }),
                  }
                : null;

            if (activeScope.current === requestScope && !signal.aborted) {
              committedRefreshRef.current = {
                scope: requestScope,
                refreshId: request.refreshId,
              };
              setHydratedCache(null);
              persistScopeCache({
                account: request.options.account,
                key: request.options.key,
                cache: {
                  scope: requestScope,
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
              cachedHomeMini: preservedHomeMini?.readings ?? [],
            };
          } catch (error) {
            if (!signal.aborted && activeScope.current === requestScope) {
              setHydratedCache(null);
            }
            throw error;
          }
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
            request.refreshId,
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
              currentCache?.scope === requestScope
            ) {
              const existingMini =
                currentCache.homeMini &&
                currentCache.homeMini.serial === currentCache.importMeter.serial
                  ? currentCache.homeMini.readings
                  : [];

              const mergedReadings = mergeHomeMiniCache({
                existing: existingMini,
                incoming: result.readings,
                standardImports: currentCache.importMeter.readings,
              });

              const updatedHomeMini =
                mergedReadings.length > 0
                  ? { serial: currentCache.importMeter.serial, readings: mergedReadings }
                  : null;

              persistScopeCache({
                account: request.options.account,
                key: request.options.key,
                cache: {
                  ...currentCache,
                  homeMini: updatedHomeMini,
                },
              });
            }

            return result;
          }
        : skipToken,
  });

  const activeHydrated = useMemo(() => {
    if (
      request === null ||
      base !== null ||
      query.isError ||
      hydratedCache === null ||
      hydratedCache.scope !== request.scope
    ) {
      return null;
    }

    return {
      dataset: buildHydratedDataset({
        cached: hydratedCache.cached,
        from: request.options.from,
        to: request.options.to,
      }),
      happyHourTokens: hydratedCache.cached.snapshot.happyHourTokens,
    };
  }, [request, base, query.isError, hydratedCache]);

  const data = useMemo(() => {
    if (base) {
      const mergedFallback = homeMini.data
        ? mergeHomeMiniCache({
            existing: base.cachedHomeMini,
            incoming: homeMini.data.readings,
            standardImports: base.dataset.imports,
          })
        : base.cachedHomeMini;

      if (mergedFallback.length === 0 && !homeMini.data?.unavailable) return base.dataset;

      return applyHomeMiniResult(base.dataset, {
        readings: mergedFallback,
        unavailable: homeMini.data?.unavailable ?? false,
      });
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

  function reset(forget = false, onCacheError?: (error: Error) => void): void {
    activeScope.current = null;
    scopeCache.current = null;
    setHydratedCache(null);
    void client.cancelQueries({ queryKey: ['sessions'] });
    void client.cancelQueries({ queryKey: ['home-mini'] });
    void client.cancelQueries({ queryKey: ['happy-hour-tokens'] });
    client.removeQueries({ queryKey: ['sessions'] });
    client.removeQueries({ queryKey: ['home-mini'] });
    setRequest(null);

    if (forget) {
      identity.current?.tokenProvider.clear();
      client.clear();
      identity.current = null;
      if (!load) {
        void clearAccountCache().catch((error: unknown) => {
          if (error instanceof Error) onCacheError?.(error);
        });
      }
    }
  }

  function connect(options: LoadOptions) {
    let current = identity.current;

    if (!current || current.key !== options.key || current.account !== options.account) {
      current?.tokenProvider.clear();
      scopeCache.current = null;
      setHydratedCache(null);
      void client.cancelQueries();
      client.clear();
      if (!load && current) void clearAccountCache().catch(() => {});
      current = {
        key: options.key,
        account: options.account,
        scope: (nextScope.current = decimal(nextScope.current).plus(1).toNumber()),
        tokenProvider: createKrakenTokenProvider({ key: options.key }),
      };
      committedRefreshRef.current = { scope: current.scope, refreshId: 0 };
    }

    activeScope.current = current.scope;

    const isManualRefresh = request?.scope === current.scope;
    const nextRefreshId = isManualRefresh ? decimal(request.refreshId).plus(1).toNumber() : 0;

    if (isManualRefresh) {
      scopeCache.current = null;
      setHydratedCache(null);
      void client.cancelQueries({ queryKey: ['sessions', current.scope] });
      void client.cancelQueries({ queryKey: ['home-mini', current.scope] });
      client.removeQueries({ queryKey: ['sessions', current.scope] });
      client.removeQueries({ queryKey: ['home-mini', current.scope] });
      if (load) void tokens.refetch();
    }

    identity.current = current;
    setRequest({ options, scope: current.scope, refreshId: nextRefreshId });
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
    : false;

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
