import { QueryClient } from '@tanstack/react-query';

export const HOLIDAYS_CACHE_MS = 3_600_000;

export function createQueryClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60_000,
        gcTime: 300_000,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  });

  client.setQueryDefaults(['bank-holidays'], {
    gcTime: HOLIDAYS_CACHE_MS,
  });

  return client;
}
