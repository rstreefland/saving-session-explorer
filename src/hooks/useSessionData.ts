import { decimal } from '../domain/decimal';
import { Temporal } from '../domain/time';
import { useEffect, useMemo, useRef, useState } from 'react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchHappyHourTokens } from '../api/happyHourTokens';
import {
  fetchBankHolidays,
  loadBaseDataset,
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
  expiresAt: Temporal.Instant;
}

interface LoadedBase {
  dataset: Dataset;
  homeMiniJob: HomeMiniJob | null;
  revision: number;
}

const HOLIDAYS_TTL_HOURS = 1;

const queryKey = (request: Request | null) =>
  request
    ? ['sessions', request.scope, request.options.region, request.options.from, request.options.to]
    : ['sessions', 'idle'];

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
      ? ({ signal }) => {
          const revision = (nextRevision.current = decimal(nextRevision.current)
            .plus(1)
            .toNumber());

          if (load) {
            return load(request.options, signal).then((dataset) => ({
              dataset,
              homeMiniJob: null,
              revision,
            }));
          }

          const requestScope = request.scope;
          const tokenProvider =
            identity.current?.scope === requestScope ? identity.current.tokenProvider : undefined;

          return loadBaseDataset(request.options, signal, {
            tokenProvider,
            loadHolidays: (holidaySignal) => {
              holidaySignal.throwIfAborted();
              const cached = client.getQueryData<CachedBankHolidays>(['bank-holidays']);
              if (
                cached &&
                Temporal.Instant.compare(Temporal.Now.instant(), cached.expiresAt) < 0
              ) {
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
            },
          }).then((result) => ({ ...result, revision }));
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
    enabled: request !== null,
    queryFn: request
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

    if (request?.scope === current.scope) {
      void client.cancelQueries({ queryKey: ['home-mini'] });
      void tokens.refetch();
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

  return {
    changeRange,
    data,
    homeMiniPendingRange,
    happyHourTokens: request && !tokens.isError ? (tokens.data ?? null) : null,
    happyHourTokensLoading: request !== null && tokens.isPending && tokens.isFetching,
    busy: request !== null && query.isFetching,
    error: request && query.error ? query.error.message : '',
    connect,
    reset,
  };
}
