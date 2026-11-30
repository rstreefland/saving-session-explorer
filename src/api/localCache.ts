import { z } from 'zod';
import {
  meterPointSchema,
  readingSchema,
  sessionSchema,
  type AccountSnapshot,
  type ExportMeterCache,
  type MeterReadingCache,
} from './client';
import { electricityAgreementsSchema } from './homeMini';
import type { Reading } from '../domain/types';

z.config({ jitless: true });

const DB_NAME = 'saving-session-explorer-cache';
const DB_VERSION = 1;
const STORE_NAME = 'accounts';
const CACHE_VERSION = 1;

const readingSpanSchema = z.tuple([z.number(), z.number()]);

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
  holidays: z.array(z.string()),
  holidaysAvailable: z.boolean(),
  eventDays: z.array(z.string()),
  eventHistoryIncomplete: z.boolean(),
  joinedEvents: z.array(sessionSchema),
  importPoint: meterPointSchema,
  exportPoints: z.array(meterPointSchema),
  homeMiniAgreements: homeMiniAgreementsSchema,
  happyHourTokens: z.number().int().nonnegative().nullable(),
  fetchedAt: z.string(),
});

const cachedAccountSchema = z.object({
  version: z.literal(CACHE_VERSION),
  cachedAt: z.string(),
  snapshot: accountSnapshotSchema,
  importMeter: meterReadingCacheSchema,
  exportMeter: exportMeterCacheSchema,
  homeMini: z
    .object({
      serial: z.string(),
      readings: z.array(readingSchema),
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

function openCacheDb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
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

  const id = await cacheKey({ account, key });
  if (!id) return null;

  let db: IDBDatabase | null = null;

  try {
    db = await openCacheDb(factory);
    const raw = await new Promise<unknown>((resolve, reject) => {
      if (!db) {
        resolve(null);
        return;
      }
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('Could not read local cache.'));
    });

    if (raw == null) return null;
    const parsed = cachedAccountSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  } finally {
    db?.close();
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

  const id = await cacheKey({ account, key });
  if (!id) return;

  let db: IDBDatabase | null = null;

  try {
    db = await openCacheDb(factory);
    await new Promise<void>((resolve, reject) => {
      if (!db) {
        resolve();
        return;
      }
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put({ version: CACHE_VERSION, ...entry }, id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Could not write local cache.'));
      tx.onabort = () => reject(tx.error ?? new Error('Local cache write aborted.'));
    });
  } catch {
    // Ignore storage quota or private-mode failures; the app still operates in memory.
  } finally {
    db?.close();
  }
}

export async function clearAccountCache(): Promise<void> {
  const factory = getIndexedDb();
  if (!factory) return;

  await new Promise<void>((resolve, reject) => {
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
  });
}
