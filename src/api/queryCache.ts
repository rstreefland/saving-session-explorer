import type { Query } from '@tanstack/react-query';
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';
import type { AsyncStorage, Persister } from '@tanstack/react-query-persist-client';
import { del, get, set } from 'idb-keyval';
import { z } from 'zod';
import { decimal } from '../domain/decimal';

// Avoid runtime code generation under the production CSP.
z.config({ jitless: true });

export const QUERY_CACHE_KEY = 'saving-session-explorer-query-cache-v1';
export const QUERY_CACHE_BUSTER = 'v1';

const PERSISTED_PREFIXES = new Set(['account', 'sessions', 'home-mini', 'bank-holidays']);

const persistedClientSchema = z.object({
  timestamp: z.number().finite(),
  buster: z.string(),
  clientState: z.object({
    mutations: z.array(z.unknown()),
    queries: z.array(z.unknown()),
  }),
});

export interface CacheCredentials {
  account: string;
  key: string;
}

export interface CredentialQueryPersister {
  persister: Persister;
  clear: () => Promise<void>;
  invalidate: () => void;
  pause: () => void;
  resume: () => void;
}

export function shouldPersistQuery(query: Query): boolean {
  if (query.state.status !== 'success') return false;
  const prefix = query.queryKey[0];
  return (
    typeof prefix === 'string' && PERSISTED_PREFIXES.has(prefix) && query.queryKey[1] !== 'idle'
  );
}

export async function credentialDigest(credentials: CacheCredentials): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;

  try {
    const encoded = new TextEncoder().encode(`${credentials.account}\0${credentials.key}`);
    const digest = await subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
      '',
    );
  } catch {
    return null;
  }
}

function hasIndexedDb(): boolean {
  return typeof globalThis.indexedDB !== 'undefined';
}

export async function clearPersistedQueryCache(): Promise<void> {
  if (!hasIndexedDb()) return;
  try {
    await del(QUERY_CACHE_KEY);
  } catch {
    // Best-effort cleanup for test resets and unavailable storage.
  }
}

export function createQueryPersister({
  getCredentials,
  throttleTime = 250,
}: {
  getCredentials: () => CacheCredentials | null;
  throttleTime?: number;
}): CredentialQueryPersister {
  let epoch = 0;
  let pendingSaveEpoch = -1;
  let paused = false;

  const storage: AsyncStorage<string> | undefined = hasIndexedDb()
    ? {
        getItem: async (key) => {
          try {
            const value = await get(key);
            return typeof value === 'string' ? value : null;
          } catch {
            return null;
          }
        },
        setItem: async (key, value) => {
          if (paused || pendingSaveEpoch !== epoch || !getCredentials()) return;
          try {
            await set(key, value);
          } catch {
            // Unavailable or quota-limited storage degrades to in-memory caching.
          }
        },
        removeItem: async (key) => {
          try {
            await del(key);
          } catch {
            // Automatic cache discard never blocks loading.
          }
        },
      }
    : undefined;

  const base = createAsyncStoragePersister({
    storage,
    key: QUERY_CACHE_KEY,
    throttleTime,
  });

  function bumpEpoch() {
    epoch = decimal(epoch).plus(1).toNumber();
  }

  const persister: Persister = {
    restoreClient: async () => {
      const credentials = getCredentials();
      if (!credentials) return undefined;

      const digest = await credentialDigest(credentials);
      if (!digest) return undefined;

      const stored = await base.restoreClient();
      if (!stored) return undefined;

      if (!persistedClientSchema.safeParse(stored).success || stored.buster !== digest) {
        await base.removeClient();
        return undefined;
      }

      return { ...stored, buster: QUERY_CACHE_BUSTER };
    },
    persistClient: async (client) => {
      const credentials = getCredentials();
      if (paused || !credentials || client.clientState.queries.length === 0) return;

      const saveEpoch = epoch;
      const digest = await credentialDigest(credentials);
      if (paused || !digest || saveEpoch !== epoch) return;

      const latest = getCredentials();
      if (!latest || latest.account !== credentials.account || latest.key !== credentials.key) {
        return;
      }

      pendingSaveEpoch = saveEpoch;
      await base.persistClient({ ...client, buster: digest });
    },
    removeClient: () => {
      bumpEpoch();
      return base.removeClient();
    },
  };

  return {
    persister,
    invalidate: bumpEpoch,
    pause: () => {
      paused = true;
      bumpEpoch();
    },
    resume: () => {
      paused = false;
    },
    clear: async () => {
      bumpEpoch();
      if (!hasIndexedDb()) return;
      try {
        await del(QUERY_CACHE_KEY);
      } catch {
        throw new Error('Saved results could not be removed from this browser.');
      }
    },
  };
}
