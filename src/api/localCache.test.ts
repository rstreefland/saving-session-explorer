import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearAccountCache, readAccountCache, writeAccountCache } from './localCache';
import type { AccountSnapshot, ExportMeterCache, MeterReadingCache } from './client';
import { createMemoryIndexedDb } from '../test/memoryIndexedDb';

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
  happyHourTokens: null,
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
  vi.restoreAllMocks();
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

  it('persists entries including null happyHourTokens, isolates credentials, validates schemas, and wipes on clear', async () => {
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
        homeMini: {
          serial: 'ABC',
          readings: [
            {
              interval_start: '2026-11-29T00:00:00Z',
              interval_end: '2026-11-29T00:30:00Z',
              consumption: '0.1',
              source: 'home-mini',
            },
          ],
        },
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
    expect(loaded?.snapshot.happyHourTokens).toBeNull();
    expect(loaded?.importMeter.readings).toEqual(importMeterFixture.readings);
    expect(loaded?.homeMini?.readings).toHaveLength(1);

    expect(await readAccountCache({ account: 'A-123', key: 'wrong-key' })).toBeNull();
    expect(await readAccountCache({ account: 'A-OTHER', key: 'secret-key' })).toBeNull();

    idb.stores
      .get('saving-session-explorer-cache:accounts')
      ?.set(storedKeys[0], { version: 999, broken: true });
    expect(await readAccountCache({ account: 'A-123', key: 'secret-key' })).toBeNull();

    const [clearOne, clearTwo] = [clearAccountCache(), clearAccountCache()];
    await Promise.all([clearOne, clearTwo]);
    expect(idb.getDeleteCalls()).toBe(1);
    expect(idb.stores.size).toBe(0);
    expect(idb.getOpenHandles()).toBe(0);

    idb.setFailDelete(true);
    await expect(clearAccountCache()).rejects.toThrow('cached readings could not be removed');
  });

  it('prevents an in-flight writeAccountCache from recreating the cache after clearAccountCache', async () => {
    const idb = createMemoryIndexedDb();
    vi.stubGlobal('indexedDB', idb.factory);

    let releaseDigest: (buf: ArrayBuffer) => void = () => {};
    vi.spyOn(globalThis.crypto.subtle, 'digest').mockImplementationOnce(
      () =>
        new Promise<ArrayBuffer>((resolve) => {
          releaseDigest = resolve;
        }),
    );

    const pendingWrite = writeAccountCache({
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

    await clearAccountCache();
    releaseDigest(new Uint8Array([1, 2, 3, 4]).buffer);
    await pendingWrite;

    expect(idb.stores.size).toBe(0);
    expect(await readAccountCache({ account: 'A-123', key: 'secret-key' })).toBeNull();
  });
});
