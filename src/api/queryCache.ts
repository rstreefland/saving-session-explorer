import { hashKey, type Query } from '@tanstack/react-query';
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';
import type {
  AsyncStorage,
  PersistedClient,
  Persister,
} from '@tanstack/react-query-persist-client';
import { del, get, set } from 'idb-keyval';
import { z } from 'zod';
import { decimal } from '../domain/decimal';
import { electricityAgreementsSchema } from './homeMini';
import { numericSchema } from './numericSchema';

// Avoid runtime code generation under the production CSP.
z.config({ jitless: true });

export const QUERY_CACHE_KEY = 'saving-session-explorer-query-cache-v1';
export const QUERY_CACHE_BUSTER = 'v1';

const SCOPED_PREFIXES = new Set(['account', 'sessions', 'home-mini']);
const PERSISTED_PREFIXES = new Set(['account', 'sessions', 'home-mini', 'bank-holidays']);

const isoString = z.string().datetime({ offset: true });
const nullableNumeric = numericSchema.nullable();

const readingSchema = z.object({
  source: z.literal('home-mini').optional(),
  interval_start: isoString,
  interval_end: isoString,
  consumption: numericSchema,
});

const sessionSchema = z.object({
  eventId: z.number(),
  startAt: isoString,
  endAt: isoString,
  eventType: z.string(),
  resultsStatus: z.string().nullable(),
  resultsSetAt: isoString.nullable(),
  energyDeltaKwh: nullableNumeric,
  baselineConsumptionDeltaKwh: nullableNumeric,
  consumptionDeltaKwh: nullableNumeric,
  rewardGivenInOctoPoints: nullableNumeric,
  rewardPerKwhInOctoPoints: nullableNumeric.optional(),
  rewardGivenInPence: nullableNumeric.nullish(),
  energyUsedInKwh: nullableNumeric.nullish(),
});

const meterPointSchema = z.object({
  mpan: z.string(),
  is_export: z.boolean(),
  meters: z.array(z.object({ serial_number: z.string() })),
});

const homeMiniAgreementsSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('failed') }),
  z.object({ status: z.literal('ready'), agreements: electricityAgreementsSchema }),
]);

const homeMiniJobSchema = z.object({
  deviceId: z.string(),
  windows: z.array(z.tuple([z.number().finite(), z.number().finite()])),
  range: z.object({ start: z.number().finite(), end: z.number().finite() }),
});

const accountSnapshotDataSchema = z.object({
  revision: z.string().min(1),
  snapshot: z.object({
    mpan: z.string(),
    accountNumber: z.string(),
    accountHolderName: z.string().nullable(),
    selectedRegion: z.string().optional(),
    holidayRegionSource: z.enum(['Octopus grid supply point', 'Manual override']),
    holidays: z.array(z.string()),
    holidaysAvailable: z.boolean(),
    eventDays: z.array(z.string()),
    eventHistoryIncomplete: z.boolean(),
    joinedEvents: z.array(sessionSchema),
    importPoint: meterPointSchema,
    exportPoints: z.array(meterPointSchema),
    homeMiniAgreements: homeMiniAgreementsSchema,
    happyHourTokens: z.number().int().nonnegative().nullable(),
    fetchedAt: isoString,
  }),
});

const rangeDatasetDataSchema = z.object({
  revision: z.string().min(1),
  homeMiniJob: homeMiniJobSchema.nullable(),
  dataset: z.object({
    accountNumber: z.string().optional(),
    accountHolderName: z.string().nullable().optional(),
    meterSerials: z.object({ import: z.string(), export: z.string().nullable() }).optional(),
    holidayRegion: z.string().optional(),
    holidayRegionSource: z.string().optional(),
    sessions: z.array(sessionSchema),
    eventDays: z.array(z.string()),
    imports: z.array(readingSchema),
    exports: z.array(readingSchema).nullable(),
    holidays: z.array(z.string()),
    baselineIssues: z.array(z.enum(['holidays', 'exports', 'event-history'])),
    warnings: z.array(z.string()),
    fetchedAt: isoString,
    mpan: z.string(),
  }),
});

const homeMiniResultDataSchema = z.object({
  readings: z.array(readingSchema),
  unavailable: z.boolean(),
});

const bankHolidaysDataSchema = z.object({
  expiresAt: isoString,
  value: z.record(z.string(), z.object({ events: z.array(z.object({ date: z.string().date() })) })),
});

const successState = <T extends z.ZodType>(data: T) =>
  z.object({
    status: z.literal('success'),
    dataUpdatedAt: z.number().finite(),
    data,
  });

const persistedQuerySchema = z.union([
  z.object({
    dehydratedAt: z.number().finite(),
    queryHash: z.string(),
    queryKey: z.tuple([z.literal('account'), z.literal(1), z.string()]),
    state: successState(accountSnapshotDataSchema),
  }),
  z.object({
    dehydratedAt: z.number().finite(),
    queryHash: z.string(),
    queryKey: z.tuple([
      z.literal('sessions'),
      z.literal(1),
      z.string(),
      z.string(),
      z.string(),
      z.string().min(1),
    ]),
    state: successState(rangeDatasetDataSchema),
  }),
  z.object({
    dehydratedAt: z.number().finite(),
    queryHash: z.string(),
    queryKey: z.tuple([
      z.literal('home-mini'),
      z.literal(1),
      z.string(),
      z.string(),
      z.string(),
      z.string().min(1),
      z.string().min(1),
    ]),
    state: successState(homeMiniResultDataSchema),
  }),
  z.object({
    dehydratedAt: z.number().finite(),
    queryHash: z.string(),
    queryKey: z.tuple([z.literal('bank-holidays')]),
    state: successState(bankHolidaysDataSchema),
  }),
]);

const persistedClientSchema = z.object({
  timestamp: z.number().finite(),
  buster: z.string(),
  clientState: z.object({
    mutations: z.array(z.never()),
    queries: z.array(persistedQuerySchema),
  }),
});

export interface CacheCredentials {
  account: string;
  key: string;
}

export interface CredentialQueryPersister {
  persister: Persister;
  setCredentials: (credentials: CacheCredentials | null) => void;
  clear: () => Promise<void>;
  pause: () => void;
  resume: () => void;
}

function sameCredentials(a: CacheCredentials | null, b: CacheCredentials | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.account === b.account && a.key === b.key;
}

function normalizePersistedScopes(client: PersistedClient): PersistedClient {
  return {
    ...client,
    clientState: {
      ...client.clientState,
      queries: client.clientState.queries.map((query) => {
        const prefix = query.queryKey[0];
        if (
          typeof prefix === 'string' &&
          SCOPED_PREFIXES.has(prefix) &&
          typeof query.queryKey[1] === 'number' &&
          query.queryKey[1] !== 1
        ) {
          const normalizedKey = [prefix, 1, ...query.queryKey.slice(2)];
          return { ...query, queryKey: normalizedKey, queryHash: hashKey(normalizedKey) };
        }
        return query;
      }),
    },
  };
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
  try {
    return Boolean(globalThis.indexedDB);
  } catch {
    return false;
  }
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
  initialCredentials = null,
  throttleTime = 250,
}: {
  initialCredentials?: CacheCredentials | null;
  throttleTime?: number;
} = {}): CredentialQueryPersister {
  let activeCredentials: CacheCredentials | null = initialCredentials;
  let cachedDigest: { account: string; key: string; buster: string } | null = null;
  let epoch = 0;
  let credentialGeneration = 0;
  let latestSaveSeq = 0;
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
          if (paused || pendingSaveEpoch !== epoch || !activeCredentials) return;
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

  function bumpCredentialGeneration() {
    credentialGeneration = decimal(credentialGeneration).plus(1).toNumber();
  }

  async function resolveBuster(credentials: CacheCredentials): Promise<string | null> {
    if (
      cachedDigest &&
      cachedDigest.account === credentials.account &&
      cachedDigest.key === credentials.key
    ) {
      return cachedDigest.buster;
    }

    const digest = await credentialDigest(credentials);
    if (!digest) return null;

    const buster = `${QUERY_CACHE_BUSTER}:${digest}`;
    if (sameCredentials(activeCredentials, credentials)) {
      cachedDigest = { account: credentials.account, key: credentials.key, buster };
    }
    return buster;
  }

  const persister: Persister = {
    restoreClient: async () => {
      if (!hasIndexedDb()) return undefined;

      const credentials = activeCredentials;
      if (!credentials) return undefined;

      const restoreGeneration = credentialGeneration;
      const expectedBuster = await resolveBuster(credentials);
      if (
        !expectedBuster ||
        paused ||
        restoreGeneration !== credentialGeneration ||
        !sameCredentials(activeCredentials, credentials)
      ) {
        return undefined;
      }

      const stored = await base.restoreClient();
      if (
        paused ||
        restoreGeneration !== credentialGeneration ||
        !sameCredentials(activeCredentials, credentials)
      ) {
        return undefined;
      }
      if (!stored) return undefined;

      if (!persistedClientSchema.safeParse(stored).success || stored.buster !== expectedBuster) {
        await base.removeClient();
        return undefined;
      }

      return { ...stored, buster: QUERY_CACHE_BUSTER };
    },
    persistClient: async (client) => {
      if (!hasIndexedDb()) return;

      const credentials = activeCredentials;
      if (paused || !credentials || client.clientState.queries.length === 0) return;

      const saveEpoch = epoch;
      const saveSeq = (latestSaveSeq = decimal(latestSaveSeq).plus(1).toNumber());
      const buster = await resolveBuster(credentials);
      if (
        paused ||
        !buster ||
        saveEpoch !== epoch ||
        saveSeq !== latestSaveSeq ||
        !sameCredentials(activeCredentials, credentials)
      ) {
        return;
      }

      pendingSaveEpoch = saveEpoch;
      const normalized = normalizePersistedScopes(client);
      await base.persistClient({ ...normalized, buster });
    },
    removeClient: () => {
      bumpEpoch();
      bumpCredentialGeneration();
      cachedDigest = null;
      return base.removeClient();
    },
  };

  return {
    persister,
    setCredentials: (next) => {
      if (sameCredentials(activeCredentials, next)) return;
      activeCredentials = next;
      cachedDigest = null;
      bumpEpoch();
      bumpCredentialGeneration();
      void base.removeClient();
    },
    pause: () => {
      paused = true;
      bumpEpoch();
    },
    resume: () => {
      paused = false;
    },
    clear: async () => {
      activeCredentials = null;
      cachedDigest = null;
      bumpEpoch();
      bumpCredentialGeneration();
      if (!hasIndexedDb()) return;
      try {
        await del(QUERY_CACHE_KEY);
      } catch {
        throw new Error('Saved results could not be removed from this browser.');
      }
    },
  };
}
