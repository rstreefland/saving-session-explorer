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
  type CacheCredentials,
} from './queryCache';

vi.mock('idb-keyval', () => ({
  get: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
}));

const store = new Map<string, unknown>();

const sampleClient = (): PersistedClient => ({
  timestamp: Temporal.Now.instant().epochMilliseconds,
  buster: QUERY_CACHE_BUSTER,
  clientState: {
    mutations: [],
    queries: [
      {
        dehydratedAt: Temporal.Now.instant().epochMilliseconds,
        queryKey: ['account', 1, 'auto'],
        queryHash: '["account",1,"auto"]',
        state: {
          data: { revision: 1 },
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
});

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
    client.setQueryData(['account', 1, 'auto'], { revision: 1 });
    client.setQueryData(['sessions', 1, 'auto', '2026-10-01', '2026-11-01', 1], { revision: 2 });
    client.setQueryData(['home-mini', 1, 'auto', '2026-10-01', '2026-11-01', 2], { readings: [] });
    client.setQueryData(['bank-holidays'], { value: {}, expiresAt: '2026-11-05T13:00:00Z' });
    client.setQueryData(['account', 'idle'], { revision: 0 });
    client.setQueryData(['happy-hour-tokens', 1], 3);

    const cache = client.getQueryCache();
    expect(shouldPersistQuery(cache.find({ queryKey: ['account', 1, 'auto'] })!)).toBe(true);
    expect(
      shouldPersistQuery(
        cache.find({ queryKey: ['sessions', 1, 'auto', '2026-10-01', '2026-11-01', 1] })!,
      ),
    ).toBe(true);
    expect(
      shouldPersistQuery(
        cache.find({ queryKey: ['home-mini', 1, 'auto', '2026-10-01', '2026-11-01', 2] })!,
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
  it('persists and restores matching credentials without storing the raw API key', async () => {
    let creds: CacheCredentials | null = { account: 'A-123', key: 'secret-key' };
    const cache = createQueryPersister({ getCredentials: () => creds, throttleTime: 0 });
    const client = sampleClient();

    await cache.persister.persistClient(client);

    const raw = store.get(QUERY_CACHE_KEY);
    expect(typeof raw).toBe('string');
    expect(String(raw)).not.toContain('secret-key');

    const restored = await cache.persister.restoreClient();
    expect(restored).toEqual(client);

    creds = { account: 'A-123', key: 'wrong-key' };
    const mismatched = await cache.persister.restoreClient();
    expect(mismatched).toBeUndefined();
    expect(store.has(QUERY_CACHE_KEY)).toBe(false);
  });

  it('discards corrupt persisted entries', async () => {
    store.set(QUERY_CACHE_KEY, JSON.stringify({ timestamp: 'bad', buster: 123 }));
    const cache = createQueryPersister({
      getCredentials: () => ({ account: 'A-123', key: 'secret-key' }),
      throttleTime: 0,
    });

    await expect(cache.persister.restoreClient()).resolves.toBeUndefined();
    expect(store.has(QUERY_CACHE_KEY)).toBe(false);
  });

  it('skips saving empty clients or when invalidated mid-save', async () => {
    const cache = createQueryPersister({
      getCredentials: () => ({ account: 'A-123', key: 'secret-key' }),
      throttleTime: 0,
    });

    await cache.persister.persistClient({
      ...sampleClient(),
      clientState: { mutations: [], queries: [] },
    });
    expect(store.has(QUERY_CACHE_KEY)).toBe(false);

    vi.mocked(set).mockImplementationOnce(async (key, value) => {
      store.set(String(key), value);
    });
    const originalDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    vi.spyOn(globalThis.crypto.subtle, 'digest').mockImplementationOnce(async (algorithm, data) => {
      cache.invalidate();
      return originalDigest(algorithm, data);
    });

    await cache.persister.persistClient(sampleClient());
    expect(store.has(QUERY_CACHE_KEY)).toBe(false);

    cache.pause();
    await cache.persister.persistClient(sampleClient());
    expect(store.has(QUERY_CACHE_KEY)).toBe(false);

    cache.resume();
    await cache.persister.persistClient(sampleClient());
    expect(store.has(QUERY_CACHE_KEY)).toBe(true);
  });

  it('surfaces a clean error when clear fails to remove IndexedDB storage', async () => {
    vi.mocked(del).mockRejectedValueOnce(new Error('IDB blocked'));
    const cache = createQueryPersister({
      getCredentials: () => ({ account: 'A-123', key: 'secret-key' }),
      throttleTime: 0,
    });

    await expect(cache.clear()).rejects.toThrow(
      'Saved results could not be removed from this browser.',
    );
  });

  it('degrades to a no-op when IndexedDB is unavailable', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const cache = createQueryPersister({
      getCredentials: () => ({ account: 'A-123', key: 'secret-key' }),
      throttleTime: 0,
    });

    await cache.persister.persistClient(sampleClient());
    await expect(cache.persister.restoreClient()).resolves.toBeUndefined();
    await expect(cache.clear()).resolves.toBeUndefined();
    await expect(clearPersistedQueryCache()).resolves.toBeUndefined();
    expect(set).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });
});
