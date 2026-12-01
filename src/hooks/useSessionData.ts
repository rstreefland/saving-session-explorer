import { decimal } from '../domain/decimal';
import { Temporal } from '../domain/time';
import { useEffect, useMemo, useRef, useState } from 'react';
import { skipToken, useIsRestoring, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchHappyHourTokens } from '../api/happyHourTokens';
import {
  fetchBankHolidays,
  loadAccountSnapshot,
  loadRangeDataset,
  type AccountSnapshot,
  type loadDataset,
  type LoadOptions,
} from '../api/client';
import {
  applyHomeMiniResult,
  fetchHomeMiniTelemetry,
  type HomeMiniJob,
  type HomeMiniPendingRange,
} from '../api/homeMini';
import { createKrakenTokenProvider, type KrakenTokenProvider } from '../api/krakenAuth';
import type { Dataset } from '../domain/types';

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
  expiresAt: string;
}

interface LoadedAccount {
  snapshot: AccountSnapshot;
  revision: string;
}

interface LoadedBase {
  dataset: Dataset;
  homeMiniJob: HomeMiniJob | null;
  revision: string;
}

const HOLIDAYS_TTL_HOURS = 1;
const ACCOUNT_STALE_MS = 300_000;

let fallbackRevisionCounter = 0;

function createRevisionId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (randomUuid) return randomUuid;

  fallbackRevisionCounter = decimal(fallbackRevisionCounter).plus(1).toNumber();
  return `${Temporal.Now.instant().epochMilliseconds}-${fallbackRevisionCounter}`;
}

const accountKey = (request: Request | null) =>
  request ? ['account', request.scope, request.options.region] : ['account', 'idle'];

const rangeKey = (request: Request | null, accountRevision: string) =>
  request
    ? [
        'sessions',
        request.scope,
        request.options.region,
        request.options.from,
        request.options.to,
        accountRevision,
      ]
    : ['sessions', 'idle'];

/** Credentials live in closures, never query keys or persisted caches. */
export function useSessionData(
  load?: typeof loadDataset,
  initialOptions: () => LoadOptions | null = () => null,
) {
  const client = useQueryClient();
  const isRestoring = useIsRestoring();

  const [request, setRequest] = useState<Request | null>(() => {
    const options = initialOptions();

    return options ? { options, scope: 1 } : null;
  });

  const identity = useRef<AccountIdentity | null>(null);
  if (identity.current === null && request) {
    identity.current = {
      key: request.options.key,
      account: request.options.account,
      scope: 1,
      tokenProvider: createKrakenTokenProvider({ key: request.options.key }),
    };
  }

  const nextScope = useRef(request ? 1 : 0);
  const activeScope = useRef<number | null>(request ? request.scope : null);

  useEffect(
    () => () => {
      identity.current?.tokenProvider.clear();
    },
    [],
  );

  const accountQuery = useQuery<LoadedAccount>({
    queryKey: accountKey(request),
    enabled: !load && request !== null,
    staleTime: ACCOUNT_STALE_MS,
    queryFn:
      !load && request
        ? async ({ signal }) => {
            const revision = createRevisionId();
            const requestScope = request.scope;
            const tokenProvider =
              identity.current?.scope === requestScope ? identity.current.tokenProvider : undefined;

            const { snapshot } = await loadAccountSnapshot({
              key: request.options.key,
              account: request.options.account,
              region: request.options.region,
              signal,
              tokenProvider,
              loadHolidays: (holidaySignal) => {
                holidaySignal.throwIfAborted();
                const cached = client.getQueryData<CachedBankHolidays>(['bank-holidays']);
                if (
                  cached &&
                  Temporal.Instant.compare(
                    Temporal.Now.instant(),
                    Temporal.Instant.from(cached.expiresAt),
                  ) < 0
                ) {
                  return Promise.resolve(cached.value);
                }

                return fetchBankHolidays(holidaySignal).then((value) => {
                  if (!holidaySignal.aborted && activeScope.current === requestScope) {
                    client.setQueryData<CachedBankHolidays>(['bank-holidays'], {
                      value,
                      expiresAt: Temporal.Now.instant()
                        .add({ hours: HOLIDAYS_TTL_HOURS })
                        .toString(),
                    });
                  }
                  return value;
                });
              },
            });

            return { snapshot, revision };
          }
        : skipToken,
  });

  const loadedAccount = !load && request ? (accountQuery.data ?? null) : null;
  const rangeAccountRevision = load ? 'custom' : (loadedAccount?.revision ?? 'pending');

  const query = useQuery<LoadedBase>({
    queryKey: rangeKey(request, rangeAccountRevision),
    enabled:
      request !== null &&
      (Boolean(load) ||
        (loadedAccount !== null && !accountQuery.isFetching && !accountQuery.isError)),
    placeholderData: (previousData, previousQuery) => {
      if (!request || !previousQuery) return undefined;
      const previousKey = previousQuery.queryKey;
      return previousKey[0] === 'sessions' &&
        previousKey[1] === request.scope &&
        previousKey[2] === request.options.region &&
        previousKey[3] === request.options.from &&
        previousKey[4] === request.options.to
        ? previousData
        : undefined;
    },
    queryFn: request
      ? async ({ signal }) => {
          const revision = createRevisionId();

          if (load) {
            const dataset = await load(request.options, signal);
            return { dataset, homeMiniJob: null, revision };
          }

          if (!loadedAccount) throw new Error('Account snapshot unavailable.');

          const requestScope = request.scope;
          const tokenProvider =
            identity.current?.scope === requestScope ? identity.current.tokenProvider : undefined;

          const { dataset, homeMiniJob } = await loadRangeDataset({
            key: request.options.key,
            snapshot: loadedAccount.snapshot,
            from: request.options.from,
            to: request.options.to,
            signal,
            tokenProvider,
          });

          return { dataset, homeMiniJob, revision };
        }
      : skipToken,
  });

  const fallbackBase =
    !load && request && !query.data && query.isError
      ? (client
          .getQueriesData<LoadedBase>({
            queryKey: [
              'sessions',
              request.scope,
              request.options.region,
              request.options.from,
              request.options.to,
            ],
          })
          .find(([, cached]) => cached !== undefined)?.[1] ?? null)
      : null;

  const base = request ? (query.data ?? fallbackBase) : null;

  useEffect(() => {
    if (!request || !loadedAccount || !query.data || query.isPlaceholderData) return;
    client.removeQueries({
      predicate: (cached) => {
        const [prefix, scope, region, , , accountRevision] = cached.queryKey;
        if (scope !== request.scope || region !== request.options.region) return false;
        return (
          (prefix === 'sessions' || prefix === 'home-mini') &&
          accountRevision !== loadedAccount.revision
        );
      },
    });
  }, [client, request, loadedAccount, query.data, query.isPlaceholderData]);

  const loadingBase =
    request !== null && (isRestoring || accountQuery.isFetching || query.isFetching);
  const baseError = request ? (accountQuery.error ?? query.error ?? null) : null;
  const homeMiniJob =
    base && !query.isPlaceholderData && !loadingBase && !baseError ? base.homeMiniJob : null;

  const homeMini = useQuery({
    queryKey:
      request && base
        ? [
            'home-mini',
            request.scope,
            request.options.region,
            request.options.from,
            request.options.to,
            rangeAccountRevision,
            base.revision,
          ]
        : ['home-mini', 'idle'],
    enabled: request !== null && homeMiniJob !== null,
    staleTime: Infinity,
    queryFn:
      request && homeMiniJob
        ? ({ signal }) => {
            const requestScope = request.scope;
            const tokenProvider =
              identity.current?.scope === requestScope ? identity.current.tokenProvider : undefined;

            return fetchHomeMiniTelemetry({
              deviceId: homeMiniJob.deviceId,
              windows: homeMiniJob.windows,
              key: request.options.key,
              tokenProvider,
              signal,
            });
          }
        : skipToken,
  });

  const data = useMemo(() => {
    if (!base) return null;
    if (!homeMini.data) return base.dataset;
    return applyHomeMiniResult(base.dataset, homeMini.data);
  }, [base, homeMini.data]);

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
    void client.cancelQueries({ queryKey: ['account'] });
    void client.cancelQueries({ queryKey: ['sessions'] });
    void client.cancelQueries({ queryKey: ['home-mini'] });
    void client.cancelQueries({ queryKey: ['happy-hour-tokens'] });
    setRequest(null);

    if (forget) {
      identity.current?.tokenProvider.clear();
      client.clear();
      identity.current = null;
    }
  }

  function connect(options: LoadOptions) {
    let current = identity.current;

    if (!current || current.key !== options.key || current.account !== options.account) {
      current?.tokenProvider.clear();
      void client.cancelQueries();
      client.clear();
      current = {
        key: options.key,
        account: options.account,
        scope: (nextScope.current = decimal(nextScope.current).plus(1).toNumber()),
        tokenProvider: createKrakenTokenProvider({ key: options.key }),
      };
    }

    activeScope.current = current.scope;

    const isManualRefresh = request?.scope === current.scope;
    identity.current = current;
    const next = { options, scope: current.scope };

    if (isManualRefresh) {
      void client.cancelQueries({ queryKey: ['home-mini'] });
      setRequest(next);
      if (load) {
        void tokens.refetch();
        if (
          JSON.stringify(rangeKey(next, 'custom')) === JSON.stringify(rangeKey(request, 'custom'))
        ) {
          void query.refetch();
        }
      } else if (next.options.region === request.options.region) {
        void accountQuery.refetch();
      }
      return;
    }

    setRequest(next);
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
    : (loadedAccount?.snapshot.happyHourTokens ?? null);

  return {
    changeRange,
    data,
    homeMiniPendingRange,
    happyHourTokens,
    happyHourTokensLoading: load
      ? request !== null && tokens.isPending && tokens.isFetching
      : false,
    busy: loadingBase,
    error: baseError ? baseError.message : '',
    connect,
    reset,
  };
}
