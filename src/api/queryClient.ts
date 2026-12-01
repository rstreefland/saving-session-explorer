import { QueryClient } from '@tanstack/react-query';

export const HOLIDAYS_CACHE_MS = 3_600_000;
export const QUERY_CACHE_MAX_AGE_MS = 86_400_000;

export function createQueryClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60_000,
        gcTime: QUERY_CACHE_MAX_AGE_MS,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  });

  client.setQueryDefaults(['bank-holidays'], {
    gcTime: QUERY_CACHE_MAX_AGE_MS,
  });

  return client;
}
