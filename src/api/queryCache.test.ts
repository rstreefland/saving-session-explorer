import { hashKey } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistedClient } from '@tanstack/react-query-persist-client';
import { del, get, set } from 'idb-keyval';
import { Temporal } from '../domain/time';
import { createQueryClient } from './queryClient';
import {
  clearPersistedQueryCache,
  createQueryPersister,
  credentialDigest,
  QUERY_CACHE_BUSTER,
  QUERY_CACHE_KEY,
  shouldPersistQuery,
} from './queryCache';

vi.mock('idb-keyval', () => ({
  get: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
}));

const store = new Map<string, unknown>();

const sampleAccountData = () => ({
  revision: 'rev-1',
  snapshot: {
    mpan: '123',
    accountNumber: 'A-123',
    accountHolderName: 'Example Holder',
    selectedRegion: 'england-and-wales',
    holidayRegionSource: 'Octopus grid supply point' as const,
    holidays: ['2026-08-31'],
    holidaysAvailable: true,
    eventDays: ['2026-11-04'],
    eventHistoryIncomplete: false,
    joinedEvents: [],
    importPoint: { mpan: '123', is_export: false, meters: [{ serial_number: 'ABC' }] },
    exportPoints: [],
    homeMiniAgreements: { status: 'ready' as const, agreements: [] },
    happyHourTokens: 3,
    fetchedAt: '2026-11-05T12:00:00Z',
  },
});

const sampleClient = (scope = 1): PersistedClient => {
  const accountKey = ['account', scope, 'auto'];
  return {
    timestamp: Temporal.Now.instant().epochMilliseconds,
    buster: QUERY_CACHE_BUSTER,
    clientState: {
      mutations: [],
      queries: [
        {
          dehydratedAt: Temporal.Now.instant().epochMilliseconds,
          queryKey: accountKey,
          queryHash: hashKey(accountKey),
          state: {
            data: sampleAccountData(),
            dataUpdateCount: 1,
            dataUpdatedAt: Temporal.Now.instant().epochMilliseconds,
            error: null,
            errorUpdateCount: 0,
            errorUpdatedAt: 0,
            fetchFailureCount: 0,
            fetchFailureReason: null,
            fetchMeta: null,
            isInvalidated: false,
            status: 'success',
            fetchStatus: 'idle',
          },
        },
        {
          dehydratedAt: Temporal.Now.instant().epochMilliseconds,
          queryKey: ['bank-holidays'],
          queryHash: hashKey(['bank-holidays']),
          state: {
            data: {
              expiresAt: '2026-11-05T13:00:00Z',
              value: { 'england-and-wales': { events: [{ date: '2026-08-31' }] } },
            },
            dataUpdateCount: 1,
            dataUpdatedAt: Temporal.Now.instant().epochMilliseconds,
            error: null,
            errorUpdateCount: 0,
            errorUpdatedAt: 0,
            fetchFailureCount: 0,
            fetchFailureReason: null,
            fetchMeta: null,
            isInvalidated: false,
            status: 'success',
            fetchStatus: 'idle',
          },
        },
      ],
    },
  };
};

beforeEach(() => {
  store.clear();
  vi.stubGlobal('indexedDB', {});
  vi.mocked(get)
    .mockReset()
    .mockImplementation(async (key) => store.get(String(key)));
  vi.mocked(set)
    .mockReset()
    .mockImplementation(async (key, value) => {
      store.set(String(key), value);
    });
  vi.mocked(del)
    .mockReset()
    .mockImplementation(async (key) => {
      store.delete(String(key));
    });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('shouldPersistQuery', () => {
  it('persists only successful non-idle cacheable queries', () => {
    const client = createQueryClient();
    client.setQueryData(['account', 1, 'auto'], sampleAccountData());
    client.setQueryData(['sessions', 1, 'auto', '2026-10-01', '2026-11-01', 'rev-1'], {
      revision: 'rev-2',
    });
    client.setQueryData(['home-mini', 1, 'auto', '2026-10-01', '2026-11-01', 'rev-1', 'rev-2'], {
      readings: [],
      unavailable: false,
    });
    client.setQueryData(['bank-holidays'], { value: {}, expiresAt: '2026-11-05T13:00:00Z' });
    client.setQueryData(['account', 'idle'], { revision: 'rev-0' });
    client.setQueryData(['happy-hour-tokens', 1], 3);

    const cache = client.getQueryCache();
    expect(shouldPersistQuery(cache.find({ queryKey: ['account', 1, 'auto'] })!)).toBe(true);
    expect(
      shouldPersistQuery(
        cache.find({ queryKey: ['sessions', 1, 'auto', '2026-10-01', '2026-11-01', 'rev-1'] })!,
      ),
    ).toBe(true);
    expect(
      shouldPersistQuery(
        cache.find({
          queryKey: ['home-mini', 1, 'auto', '2026-10-01', '2026-11-01', 'rev-1', 'rev-2'],
        })!,
      ),
    ).toBe(true);
    expect(shouldPersistQuery(cache.find({ queryKey: ['bank-holidays'] })!)).toBe(true);
    expect(shouldPersistQuery(cache.find({ queryKey: ['account', 'idle'] })!)).toBe(false);
    expect(shouldPersistQuery(cache.find({ queryKey: ['happy-hour-tokens', 1] })!)).toBe(false);

    client.clear();
  });
});

describe('credentialDigest', () => {
  it('produces deterministic SHA-256 hex digests without exposing raw credentials', async () => {
    const first = await credentialDigest({ account: 'A-123', key: 'secret-key' });
    const same = await credentialDigest({ account: 'A-123', key: 'secret-key' });
    const otherKey = await credentialDigest({ account: 'A-123', key: 'other-key' });
    const otherAccount = await credentialDigest({ account: 'A-456', key: 'secret-key' });

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(first).toBe(same);
    expect(first).not.toBe(otherKey);
    expect(first).not.toBe(otherAccount);
    expect(first).not.toContain('A-123');
    expect(first).not.toContain('secret-key');
  });

  it('returns null when Web Crypto is unavailable', async () => {
    vi.stubGlobal('crypto', undefined);
    await expect(credentialDigest({ account: 'A-123', key: 'secret-key' })).resolves.toBeNull();
  });
});

describe('createQueryPersister', () => {
  it('persists normalized scopes, includes version buster, and isolates credentials', async () => {
    const creds = { account: 'A-123', key: 'secret-key' };
    const cache = createQueryPersister({ initialCredentials: creds, throttleTime: 0 });

    await cache.persister.persistClient(sampleClient(2));

    const raw = store.get(QUERY_CACHE_KEY);
    expect(typeof raw).toBe('string');
    expect(String(raw)).not.toContain('secret-key');

    const parsed = JSON.parse(String(raw)) as { buster: string };
    expect(parsed.buster).toMatch(new RegExp(`^${QUERY_CACHE_BUSTER}:[0-9a-f]{64}$`));

    const restored = await cache.persister.restoreClient();
    expect(restored?.clientState.queries[0]?.queryKey).toEqual(['account', 1, 'auto']);
    expect(restored?.clientState.queries[0]?.queryHash).toBe(hashKey(['account', 1, 'auto']));

    const mismatchedCache = createQueryPersister({
      initialCredentials: { account: 'A-123', key: 'wrong-key' },
      throttleTime: 0,
    });
    await expect(mismatchedCache.persister.restoreClient()).resolves.toBeUndefined();
    expect(store.has(QUERY_CACHE_KEY)).toBe(false);
  });

  it('rejects old buster versions and malformed query payloads on restore', async () => {
    const creds = { account: 'A-123', key: 'secret-key' };
    const digest = await credentialDigest(creds);
    const cache = createQueryPersister({ initialCredentials: creds, throttleTime: 0 });

    store.set(QUERY_CACHE_KEY, JSON.stringify({ ...sampleClient(), buster: `v0:${digest}` }));
    await expect(cache.persister.restoreClient()).resolves.toBeUndefined();
    expect(store.has(QUERY_CACHE_KEY)).toBe(false);

    const corruptBankHolidays = sampleClient();
    corruptBankHolidays.clientState.queries[1] = {
      ...corruptBankHolidays.clientState.queries[1],
      state: {
        ...corruptBankHolidays.clientState.queries[1].state,
        data: { expiresAt: 'not-a-timestamp', value: {} },
      },
    };
    store.set(
      QUERY_CACHE_KEY,
      JSON.stringify({ ...corruptBankHolidays, buster: `${QUERY_CACHE_BUSTER}:${digest}` }),
    );
    await expect(cache.persister.restoreClient()).resolves.toBeUndefined();
    expect(store.has(QUERY_CACHE_KEY)).toBe(false);
  });

  it('aborts an in-flight restore when credentials change or are cleared', async () => {
    const creds = { account: 'A-123', key: 'secret-key' };
    const cache = createQueryPersister({ initialCredentials: creds, throttleTime: 0 });
    await cache.persister.persistClient(sampleClient());

    let releaseGet: ((value: unknown) => void) | undefined;
    const saved = store.get(QUERY_CACHE_KEY);
    vi.mocked(get).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseGet = resolve;
        }),
    );

    const pendingRestore = cache.persister.restoreClient();
    await vi.waitFor(() => expect(releaseGet).toBeDefined());
    cache.setCredentials({ account: 'A-OTHER', key: 'other-key' });
    releaseGet!(saved);

    await expect(pendingRestore).resolves.toBeUndefined();
  });

  it('skips saving empty clients, pauses cleanly, and ignores out-of-order concurrent saves', async () => {
    const cache = createQueryPersister({
      initialCredentials: { account: 'A-123', key: 'secret-key' },
      throttleTime: 0,
    });

    await cache.persister.persistClient({
      ...sampleClient(),
      clientState: { mutations: [], queries: [] },
    });
    expect(store.has(QUERY_CACHE_KEY)).toBe(false);

    cache.pause();
    await cache.persister.persistClient(sampleClient());
    expect(store.has(QUERY_CACHE_KEY)).toBe(false);
    cache.resume();

    const originalDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    let releaseFirstDigest: (() => void) | undefined;
    vi.spyOn(globalThis.crypto.subtle, 'digest').mockImplementationOnce(async (algorithm, data) => {
      await new Promise<void>((resolve) => {
        releaseFirstDigest = resolve;
      });
      return originalDigest(algorithm, data);
    });

    const older = sampleClient();
    older.timestamp = 1000;
    const newer = sampleClient();
    newer.timestamp = 2000;

    const firstSave = cache.persister.persistClient(older);
    await vi.waitFor(() => expect(releaseFirstDigest).toBeDefined());
    await cache.persister.persistClient(newer);
    releaseFirstDigest!();
    await firstSave;

    const stored = JSON.parse(String(store.get(QUERY_CACHE_KEY))) as { timestamp: number };
    expect(stored.timestamp).toBe(2000);
  });

  it('proactively clears persisted storage when setCredentials transitions from null', async () => {
    store.set(QUERY_CACHE_KEY, 'stale-entry');
    const cache = createQueryPersister({ initialCredentials: null, throttleTime: 0 });
    cache.setCredentials({ account: 'A-123', key: 'secret-key' });
    await vi.waitFor(() => expect(store.has(QUERY_CACHE_KEY)).toBe(false));
  });

  it('surfaces a clean error when clear fails to remove IndexedDB storage', async () => {
    vi.mocked(del).mockRejectedValueOnce(new Error('IDB blocked'));
    const cache = createQueryPersister({
      initialCredentials: { account: 'A-123', key: 'secret-key' },
      throttleTime: 0,
    });

    await expect(cache.clear()).rejects.toThrow(
      'Saved results could not be removed from this browser.',
    );
  });

  it('degrades to a no-op when IndexedDB is unavailable, null, or throws SecurityError', async () => {
    vi.stubGlobal('indexedDB', null);
    const nullCache = createQueryPersister({
      initialCredentials: { account: 'A-123', key: 'secret-key' },
      throttleTime: 0,
    });

    await nullCache.persister.persistClient(sampleClient());
    await expect(nullCache.persister.restoreClient()).resolves.toBeUndefined();
    await expect(nullCache.clear()).resolves.toBeUndefined();
    await expect(clearPersistedQueryCache()).resolves.toBeUndefined();
    expect(set).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();

    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      get: () => {
        throw new DOMException('Blocked', 'SecurityError');
      },
    });
    const blockedCache = createQueryPersister({
      initialCredentials: { account: 'A-123', key: 'secret-key' },
      throttleTime: 0,
    });
    await expect(blockedCache.persister.restoreClient()).resolves.toBeUndefined();
  });
});
