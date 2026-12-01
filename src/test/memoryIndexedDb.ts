import { decimal } from '../domain/decimal';

export function createMemoryIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>();
  let failDelete = false;
  let deleteCalls = 0;
  let openHandles = 0;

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
        openHandles = decimal(openHandles).plus(1).toNumber();
        let closed = false;
        const db = {
          onversionchange: null as (() => void) | null,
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
          close: () => {
            if (!closed) {
              closed = true;
              openHandles = decimal(openHandles).minus(1).toNumber();
            }
          },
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
      deleteCalls = decimal(deleteCalls).plus(1).toNumber();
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
    getDeleteCalls: () => deleteCalls,
    getOpenHandles: () => openHandles,
    setFailDelete: (value: boolean) => {
      failDelete = value;
    },
  };
}
