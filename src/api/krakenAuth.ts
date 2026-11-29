import { z } from 'zod';
import { Temporal } from '../domain/time';
import { AUTH, HttpError, KrakenAuthError, graphql } from './transport';

z.config({ jitless: true });

const TOKEN_TTL_MINUTES = 5;

const tokenResponseSchema = z.object({
  obtainKrakenToken: z.object({
    token: z.string().min(1),
  }),
});

export interface TokenLease {
  token: string;
  fromCache: boolean;
}

export interface KrakenTokenProvider {
  getToken: (signal: AbortSignal) => Promise<TokenLease>;
  invalidate: (staleToken?: string) => void;
  clear: () => void;
}

export async function obtainKrakenToken({
  key,
  signal,
}: {
  key: string;
  signal: AbortSignal;
}): Promise<string> {
  const raw = await graphql(
    AUTH,
    'mutation Token($key: String!) { obtainKrakenToken(input: { APIKey: $key }) { token } }',
    { key },
    signal,
  );

  return tokenResponseSchema.parse(raw).obtainKrakenToken.token;
}

export function isAuthFailure(error: unknown): boolean {
  return (
    error instanceof KrakenAuthError ||
    (error instanceof HttpError && (error.status === 401 || error.status === 403))
  );
}

export function createKrakenTokenProvider({ key }: { key: string }): KrakenTokenProvider {
  let cached: { token: string; expiresAt: Temporal.Instant } | null = null;
  let generation = Symbol();
  let inFlight: {
    promise: Promise<string>;
    controller: AbortController;
    waiters: Set<symbol>;
    generation: symbol;
  } | null = null;

  function startFetch(): NonNullable<typeof inFlight> {
    const controller = new AbortController();
    const waiters = new Set<symbol>();
    const fetchGeneration = generation;

    const entry: NonNullable<typeof inFlight> = {
      controller,
      waiters,
      generation: fetchGeneration,
      promise: obtainKrakenToken({ key, signal: controller.signal }).then(
        (token) => {
          if (inFlight === entry) inFlight = null;
          if (generation === fetchGeneration) {
            cached = {
              token,
              expiresAt: Temporal.Now.instant().add({ minutes: TOKEN_TTL_MINUTES }),
            };
          }
          return token;
        },
        (error) => {
          if (inFlight === entry) inFlight = null;
          throw error;
        },
      ),
    };

    inFlight = entry;
    return entry;
  }

  async function getToken(signal: AbortSignal): Promise<TokenLease> {
    signal.throwIfAborted();

    if (cached && Temporal.Instant.compare(Temporal.Now.instant(), cached.expiresAt) < 0) {
      return { token: cached.token, fromCache: true };
    }

    cached = null;
    const active = inFlight ?? startFetch();
    const waiter = Symbol();
    active.waiters.add(waiter);

    return new Promise<TokenLease>((resolve, reject) => {
      const onAbort = () => {
        active.waiters.delete(waiter);
        if (active.waiters.size === 0 && inFlight === active) {
          inFlight = null;
          active.controller.abort(signal.reason);
        }
        reject(signal.reason);
      };

      signal.addEventListener('abort', onAbort, { once: true });

      active.promise.then(
        (token) => {
          signal.removeEventListener('abort', onAbort);
          active.waiters.delete(waiter);
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          resolve({ token, fromCache: false });
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          active.waiters.delete(waiter);
          reject(signal.aborted ? signal.reason : error);
        },
      );
    });
  }

  function invalidate(staleToken?: string) {
    if (!staleToken || cached?.token === staleToken) {
      cached = null;
    }
  }

  function clear() {
    generation = Symbol();
    cached = null;
    const active = inFlight;
    inFlight = null;
    active?.controller.abort();
  }

  return { getToken, invalidate, clear };
}

export async function withKrakenToken<T>({
  key,
  tokenProvider,
  signal,
  invalidateOnAnyError = false,
  run,
}: {
  key: string;
  tokenProvider?: KrakenTokenProvider;
  signal: AbortSignal;
  invalidateOnAnyError?: boolean;
  run: (token: string, lease: TokenLease) => Promise<T>;
}): Promise<T> {
  if (!tokenProvider) {
    const token = await obtainKrakenToken({ key, signal });
    return run(token, { token, fromCache: false });
  }

  const lease = await tokenProvider.getToken(signal);

  try {
    return await run(lease.token, lease);
  } catch (error) {
    if (signal.aborted) throw error;

    if (lease.fromCache && isAuthFailure(error)) {
      tokenProvider.invalidate(lease.token);
      const fresh = await tokenProvider.getToken(signal);
      return run(fresh.token, fresh);
    }

    if (lease.fromCache && invalidateOnAnyError) {
      tokenProvider.invalidate(lease.token);
    }

    throw error;
  }
}
