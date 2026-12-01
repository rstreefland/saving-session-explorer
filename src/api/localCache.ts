import { z } from 'zod';
import { decimal } from '../domain/decimal';
import {
  meterPointSchema,
  readingSchema,
  sessionSchema,
  type AccountSnapshot,
  type ExportMeterCache,
  type MeterReadingCache,
} from './client';
import { electricityAgreementsSchema } from './homeMini';
import { numericSchema } from './numericSchema';
import type { Reading } from '../domain/types';

z.config({ jitless: true });

const DB_NAME = 'saving-session-explorer-cache';
const DB_VERSION = 1;
const STORE_NAME = 'accounts';
const CACHE_VERSION = 1;

const iso = z.string().datetime({ offset: true });
const plainDate = z.string().date();

const readingSpanSchema = z.tuple([z.number(), z.number()]);

const cachedSessionSchema = sessionSchema.extend({
  rewardPerKwhInOctoPoints: numericSchema.nullable().nullish(),
});

const cachedHomeMiniReadingSchema = readingSchema.extend({
  source: z.literal('home-mini'),
});

const meterReadingCacheSchema = z.object({
  serial: z.string(),
  readings: z.array(readingSchema),
  covered: z.array(readingSpanSchema),
});

const exportMeterCacheSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('none') }),
  z.object({ status: z.literal('failed') }),
  z.object({
    status: z.literal('ready'),
    serial: z.string(),
    readings: z.array(readingSchema),
    covered: z.array(readingSpanSchema),
  }),
]);

const homeMiniAgreementsSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('failed') }),
  z.object({
    status: z.literal('ready'),
    agreements: electricityAgreementsSchema,
  }),
]);

const accountSnapshotSchema = z.object({
  mpan: z.string(),
  accountNumber: z.string(),
  accountHolderName: z.string().nullable(),
  selectedRegion: z.string().optional(),
  holidayRegionSource: z.union([
    z.literal('Octopus grid supply point'),
    z.literal('Manual override'),
  ]),
  holidays: z.array(plainDate),
  holidaysAvailable: z.boolean(),
  eventDays: z.array(plainDate),
  eventHistoryIncomplete: z.boolean(),
  joinedEvents: z.array(cachedSessionSchema),
  importPoint: meterPointSchema,
  exportPoints: z.array(meterPointSchema),
  homeMiniAgreements: homeMiniAgreementsSchema,
  happyHourTokens: z.number().int().nonnegative().safe().nullable(),
  fetchedAt: iso,
});

const cachedAccountSchema = z.object({
  version: z.literal(CACHE_VERSION),
  cachedAt: iso,
  snapshot: accountSnapshotSchema,
  importMeter: meterReadingCacheSchema,
  exportMeter: exportMeterCacheSchema,
  homeMini: z
    .object({
      serial: z.string(),
      readings: z.array(cachedHomeMiniReadingSchema),
    })
    .nullable(),
});

export interface CachedAccountEntry {
  readonly version: typeof CACHE_VERSION;
  readonly cachedAt: string;
  readonly snapshot: AccountSnapshot;
  readonly importMeter: MeterReadingCache;
  readonly exportMeter: ExportMeterCache;
  readonly homeMini: { readonly serial: string; readonly readings: Reading[] } | null;
}

const openDatabases = new Set<IDBDatabase>();
let cacheEpoch = 0;
let pendingClear: Promise<void> | null = null;

function getIndexedDb(): IDBFactory | null {
  try {
    return typeof globalThis.indexedDB === 'undefined' ? null : globalThis.indexedDB;
  } catch {
    return null;
  }
}

async function cacheKey({
  account,
  key,
}: {
  account: string;
  key: string;
}): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;

  try {
    const input = new TextEncoder().encode(`${account.trim().toUpperCase()}\0${key.trim()}`);
    const digest = await subtle.digest('SHA-256', input);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
      '',
    );
  } catch {
    return null;
  }
}

function closeDatabase(db: IDBDatabase) {
  openDatabases.delete(db);
  db.close();
}

function openCacheDb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      openDatabases.add(db);
      db.onversionchange = () => closeDatabase(db);
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open local cache.'));
  });
}

export async function readAccountCache({
  account,
  key,
}: {
  account: string;
  key: string;
}): Promise<CachedAccountEntry | null> {
  const factory = getIndexedDb();
  if (!factory) return null;

  if (pendingClear) {
    await pendingClear.catch(() => {});
  }

  const epoch = cacheEpoch;
  const id = await cacheKey({ account, key });
  if (!id || epoch !== cacheEpoch) return null;

  let db: IDBDatabase | null = null;

  try {
    const opened = await openCacheDb(factory);
    db = opened;
    if (epoch !== cacheEpoch) return null;

    const raw = await new Promise<unknown>((resolve, reject) => {
      const tx = opened.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('Could not read local cache.'));
    });

    if (epoch !== cacheEpoch || raw == null) return null;
    const parsed = cachedAccountSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  } finally {
    if (db) closeDatabase(db);
  }
}

export async function writeAccountCache({
  account,
  key,
  entry,
}: {
  account: string;
  key: string;
  entry: Omit<CachedAccountEntry, 'version'>;
}): Promise<void> {
  const factory = getIndexedDb();
  if (!factory) return;

  const epoch = cacheEpoch;
  if (pendingClear) {
    await pendingClear.catch(() => {});
    if (epoch !== cacheEpoch) return;
  }

  const id = await cacheKey({ account, key });
  if (!id || epoch !== cacheEpoch) return;

  let db: IDBDatabase | null = null;

  try {
    const opened = await openCacheDb(factory);
    db = opened;
    if (epoch !== cacheEpoch) return;

    await new Promise<void>((resolve, reject) => {
      const tx = opened.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put({ version: CACHE_VERSION, ...entry }, id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Could not write local cache.'));
      tx.onabort = () => reject(tx.error ?? new Error('Local cache write aborted.'));
    });
  } catch {
    // Ignore storage quota or private-mode failures; the app still operates in memory.
  } finally {
    if (db) closeDatabase(db);
  }
}

export function clearAccountCache(): Promise<void> {
  cacheEpoch = decimal(cacheEpoch).plus(1).toNumber();

  const factory = getIndexedDb();
  if (!factory) return Promise.resolve();

  if (pendingClear) return pendingClear;

  for (const db of [...openDatabases]) {
    closeDatabase(db);
  }

  const clearPromise = new Promise<void>((resolve, reject) => {
    const request = factory.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () =>
      reject(
        new Error(
          'The account was disconnected, but cached readings could not be removed. Clear this site’s browser data to remove them.',
        ),
      );
    request.onblocked = () =>
      reject(
        new Error(
          'The account was disconnected, but cached readings could not be removed. Clear this site’s browser data to remove them.',
        ),
      );
  }).finally(() => {
    if (pendingClear === clearPromise) pendingClear = null;
  });

  pendingClear = clearPromise;
  return clearPromise;
}
