import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearAccountCache, readAccountCache, writeAccountCache } from './localCache';
import type { AccountSnapshot, ExportMeterCache, MeterReadingCache } from './client';

function createMemoryIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>();
  let failDelete = false;

  const factory = {
    open(name: string) {
      const request = {
        result: null as unknown,
        error: null as DOMException | null,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
      };

      queueMicrotask(() => {
        const db = {
          objectStoreNames: {
            contains: (storeName: string) => stores.has(`${name}:${storeName}`),
          },
          createObjectStore: (storeName: string) => {
            stores.set(`${name}:${storeName}`, new Map());
          },
          transaction: (storeName: string) => {
            const tx = {
              oncomplete: null as (() => void) | null,
              onerror: null as (() => void) | null,
              onabort: null as (() => void) | null,
              objectStore: () => ({
                get: (key: string) => {
                  const getReq = {
                    result: undefined as unknown,
                    error: null as DOMException | null,
                    onsuccess: null as (() => void) | null,
                    onerror: null as (() => void) | null,
                  };
                  queueMicrotask(() => {
                    getReq.result = stores.get(`${name}:${storeName}`)?.get(key);
                    getReq.onsuccess?.();
                  });
                  return getReq;
                },
                put: (value: unknown, key: string) => {
                  queueMicrotask(() => {
                    stores.get(`${name}:${storeName}`)?.set(key, structuredClone(value));
                    tx.oncomplete?.();
                  });
                },
              }),
            };
            return tx;
          },
          close: () => {},
        };

        request.result = db;
        if (!stores.has(`${name}:accounts`)) {
          request.onupgradeneeded?.();
        }
        request.onsuccess?.();
      });

      return request;
    },
    deleteDatabase(name: string) {
      const request = {
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => {
        if (failDelete) {
          request.onerror?.();
          return;
        }
        for (const key of [...stores.keys()]) {
          if (key.startsWith(`${name}:`)) stores.delete(key);
        }
        request.onsuccess?.();
      });
      return request;
    },
  };

  return {
    factory,
    stores,
    setFailDelete: (value: boolean) => {
      failDelete = value;
    },
  };
}

const snapshotFixture: AccountSnapshot = {
  mpan: '123',
  accountNumber: 'A-123',
  accountHolderName: 'Test Holder',
  selectedRegion: 'england-and-wales',
  holidayRegionSource: 'Octopus grid supply point',
  holidays: ['2026-08-31'],
  holidaysAvailable: true,
  eventDays: ['2026-11-03'],
  eventHistoryIncomplete: false,
  joinedEvents: [],
  importPoint: { mpan: '123', is_export: false, meters: [{ serial_number: 'ABC' }] },
  exportPoints: [],
  homeMiniAgreements: { status: 'ready', agreements: [] },
  happyHourTokens: 3,
  fetchedAt: '2026-11-30T11:00:00Z',
};

const importMeterFixture: MeterReadingCache = {
  serial: 'ABC',
  readings: [
    {
      interval_start: '2026-11-28T00:00:00Z',
      interval_end: '2026-11-28T00:30:00Z',
      consumption: '0.25',
    },
  ],
  covered: [[1_795_824_000_000, 1_795_910_400_000]],
};

const exportMeterFixture: ExportMeterCache = { status: 'none' };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('localCache', () => {
  it('degrades cleanly when indexedDB is unavailable', async () => {
    vi.stubGlobal('indexedDB', undefined);

    await writeAccountCache({
      account: 'A-123',
      key: 'secret-key',
      entry: {
        cachedAt: '2026-11-30T11:00:00Z',
        snapshot: snapshotFixture,
        importMeter: importMeterFixture,
        exportMeter: exportMeterFixture,
        homeMini: null,
      },
    });

    expect(await readAccountCache({ account: 'A-123', key: 'secret-key' })).toBeNull();
    await expect(clearAccountCache()).resolves.toBeUndefined();
  });

  it('persists entries keyed by credential digest, isolates credentials, validates schema, and wipes on clear', async () => {
    const idb = createMemoryIndexedDb();
    vi.stubGlobal('indexedDB', idb.factory);

    await writeAccountCache({
      account: 'A-123',
      key: 'secret-key',
      entry: {
        cachedAt: '2026-11-30T11:00:00Z',
        snapshot: snapshotFixture,
        importMeter: importMeterFixture,
        exportMeter: exportMeterFixture,
        homeMini: null,
      },
    });

    const storedKeys = [
      ...(idb.stores.get('saving-session-explorer-cache:accounts')?.keys() ?? []),
    ];
    expect(storedKeys).toHaveLength(1);
    expect(storedKeys[0]).not.toContain('A-123');
    expect(storedKeys[0]).not.toContain('secret-key');

    const loaded = await readAccountCache({ account: 'a-123', key: 'secret-key' });
    expect(loaded).not.toBeNull();
    expect(loaded?.snapshot.accountNumber).toBe('A-123');
    expect(loaded?.importMeter.readings).toEqual(importMeterFixture.readings);

    expect(await readAccountCache({ account: 'A-123', key: 'wrong-key' })).toBeNull();
    expect(await readAccountCache({ account: 'A-OTHER', key: 'secret-key' })).toBeNull();

    idb.stores
      .get('saving-session-explorer-cache:accounts')
      ?.set(storedKeys[0], { version: 999, broken: true });
    expect(await readAccountCache({ account: 'A-123', key: 'secret-key' })).toBeNull();

    await clearAccountCache();
    expect(idb.stores.size).toBe(0);

    idb.setFailDelete(true);
    await expect(clearAccountCache()).rejects.toThrow('cached readings could not be removed');
  });
});
