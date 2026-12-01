# External APIs and data loading

All network requests run directly from the browser and are restricted by the production CSP
`connect-src` in [vite.config.ts](../vite.config.ts) to three origins:

- `https://api.oegb-kraken.energy`
- `https://api.backend.octopus.energy`
- `https://www.gov.uk`

## Endpoints and authentication

| Endpoint                                                                          | Auth                          | Purpose                                                                                                   | Required?             |
| --------------------------------------------------------------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------- |
| `POST https://api.oegb-kraken.energy/v1/graphql/`                                 | API key (`obtainKrakenToken`) | Exchange API key for a Kraken JWT (shared in-memory per account scope)                                    | Required              |
| `POST https://api.backend.octopus.energy/v1/graphql/`                             | Kraken JWT                    | Saving Sessions calendar, `eventCount`, signed-up MPAN, joined events, and optional `tokenBalance`        | Required              |
| `POST https://api.oegb-kraken.energy/v1/graphql/`                                 | Kraken JWT                    | Account number, billing name, property meter points, directions, serials, and Home Mini `deviceId`        | Optional (falls back) |
| `GET https://api.oegb-kraken.energy/v1/accounts/{account}/`                       | Kraken JWT (`JWT <token>`)    | Fallback property and electricity meter point lookup when GraphQL `properties` is unavailable             | Fallback only         |
| `GET https://api.oegb-kraken.energy/v1/electricity-meter-points/.../consumption/` | Kraken JWT (`JWT <token>`)    | Half-hourly import (and optional linked export) kWh readings                                              | Import yes; export no |
| `GET https://www.gov.uk/bank-holidays.json`                                       | None                          | UK bank holiday dates by region (cached for 1 hour, including in the local IndexedDB query cache)         | Optional (baselines)  |
| `POST https://api.oegb-kraken.energy/v1/graphql/`                                 | Kraken JWT                    | Home Mini daily half-hourly Wh telemetry (and `deviceId` lookup when unpreloaded)                         | Optional              |
| `POST https://api.backend.octopus.energy/v1/graphql/`                             | Kraken JWT (shared cache)     | Standalone Happy Hours `tokenBalance` helper (used only when custom loaders bypass `loadAccountSnapshot`) | Optional              |

## Request safety, pagination, and cancellation

Defined in [transport.ts](../src/api/transport.ts), [krakenAuth.ts](../src/api/krakenAuth.ts), and
[client.ts](../src/api/client.ts):

- **Shared in-memory Kraken JWT:** [krakenAuth.ts](../src/api/krakenAuth.ts) deduplicates
  concurrent `obtainKrakenToken` calls within the active account scope using a waiter `Set` (so
  aborting one caller does not cancel sibling callers), caches the 60-minute JWT in memory for a
  45-minute client TTL (`Temporal.Now.instant()`), retries once on `401`/`403` or GraphQL auth
  errors when using a cached token, and clears on account switch, forget, or unmount.
- **JWT auth on Kraken REST endpoints:** Kraken REST endpoints accept `Authorization: JWT <token>`,
  avoiding the ~500 ms per-request API-key hashing overhead observed with Basic Auth on
  `api.oegb-kraken.energy`.
- **Combined parallel initial loading:** `loadAccountSnapshot` starts UK bank-holiday loading
  immediately alongside Kraken JWT acquisition, then fetches Saving Sessions (including optional
  `tokenBalance` with field-level partial error isolation) and `AccountContext` (profile plus
  `properties(activeFrom: "2000-01-01T00:00:00Z")` meter points, directions, serials, and Home Mini
  device IDs) in parallel. REST `GET /v1/accounts/{account}/` is requested only if GraphQL
  `properties` is unavailable or omits the registered import MPAN.
- **Split account and range queries:** [useSessionData.ts](../src/hooks/useSessionData.ts) caches
  the account snapshot independently of the selected dates (`staleTime: 5 min`), so date range
  changes only fetch meter consumption for the new range (or serve from TanStack Query's cache if
  already visited).
- **Encoding and pagination:** Path segments (`account`, `mpan`, `serial`) are URI-encoded.
  Authenticated pagination verifies every `next` link stays under
  `https://api.oegb-kraken.energy/v1/`, rejects repeated URLs, and stops at 100 pages (10 pages
  during meter discovery).
- **Tightened reading window:** Standard readings are fetched with `page_size=25000` and
  `order_by=period`. Instead of unconditionally requesting 60 days before `from`, the start date is
  computed from the earliest eligible baseline reference day required by joined Power down/up
  sessions in `[from, to]` (falling back to `from` when only Happy Hours or no sessions are in
  range).
- **Sanitised errors:** Upstream HTTP bodies and GraphQL `errors` arrays are never echoed to the UI
  or logs so credentials and personal data cannot leak. HTTP `401`/`403`, `429`, and network/CORS
  failures map to fixed user-facing messages.
- **Cancellation:** `AbortSignal` flows through every request and optional dependency. Aborted
  requests are always rethrown rather than converted into warnings or partial results.

## Meter discovery and selection

Defined in `selectMeter`, `resolveMeterReadings`, and `loadAccountSnapshot` in
[client.ts](../src/api/client.ts):

- Locates the property containing the signed-up import MPAN (`!is_export` / `direction === 'IMPORT'`)
  and checks for export meter points (`is_export` / `direction === 'EXPORT'`) on that same property.
- When a meter point lists multiple serials, unique serials are sorted lexicographically:
  - When the requested window extends to or past the current time, each candidate serial's required
    window is fetched in parallel (skipping HTTP `404` on inactive serials, while other errors fail
    discovery). If at least one serial returns valid, aligned, non-negative half-hour readings, the
    serial with the latest valid `interval_end` is selected directly from those fetched readings
    without an extra probe round-trip; only if none has in-window readings does it fall back to
    `selectMeter`.
  - For historical ranges ending in the past, `selectMeter` probes first (`page_size=100`,
    `order_by=-period`, up to 10 pages per serial) and fetches history only for the winning serial.
- Readings from different serials are never combined, and candidate serials are re-evaluated on
  refresh.
- **Linked export:** zero export meter points means no export meter (`exports: null`); one export
  meter point runs meter resolution and reading fetch; multiple export meter points fail as
  ambiguous (blocking baselines without failing Happy Hours).

## Home Mini fallback

Defined in [homeMini.ts](../src/api/homeMini.ts) and [useSessionData.ts](../src/hooks/useSessionData.ts):

- Planned synchronously once standard import readings and `AccountContext` finish, running only when
  standard import readings have missing half-hours inside a rolling **29-day (696-hour)** window up
  to the latest completed half-hour.
- Resolves `deviceId` strictly by matching both `mpan` and selected import `serial`, proceeding
  only when exactly one unique device ID matches.
- Missing UTC days are prioritized so days containing joined sessions or their reference days run
  first (newest first within each tier). Telemetry runs in a dependent account-scoped query,
  fetching up to 3 UTC days concurrently per batch. On error or rate limit, no further batches are
  started and any fulfilled days are preserved with a non-blocking warning. Standard rows are never
  overwritten, and refreshing, changing ranges, switching accounts, or forgetting cancels in-flight
  telemetry so fresh standard readings replace previous fallbacks.

## Happy Hours token balance

Defined in [client.ts](../src/api/client.ts), [happyHourTokens.ts](../src/api/happyHourTokens.ts),
and [useSessionData.ts](../src/hooks/useSessionData.ts):

- Fetched as part of the account-scoped `Sessions` GraphQL query (`savingSessions.account.tokenBalance`)
  with field-level partial error isolation so a failure leaves the badge unavailable without
  blocking session data.
- Refetched on manual refresh; errors leave the badge unavailable (showing the usual placeholder).

## Local query cache persistence

Defined in [queryCache.ts](../src/api/queryCache.ts), [queryClient.ts](../src/api/queryClient.ts),
and [App.tsx](../src/App.tsx) (see ADR-004 in [ADR.md](ADR.md)):

- Successful `account`, `sessions`, `home-mini`, and `bank-holidays` queries are persisted to
  browser IndexedDB via `@tanstack/react-query-persist-client`,
  `@tanstack/query-async-storage-persister`, and `idb-keyval` with a 24-hour `maxAge` and matching
  `gcTime`.
- Each persisted snapshot is tagged with a SHA-256 digest of the active account number and API key
  (raw credentials are never written to IndexedDB or query keys). On reload, cached queries hydrate
  immediately only when the stored digest matches the active credentials and the payload passes
  schema validation; stale queries then revalidate in the background.
- Switching accounts or credentials discards the persisted entry, **Forget account** deletes it
  alongside `localStorage` (surfacing storage removal errors), and unavailable IndexedDB or Web
  Crypto degrades cleanly to in-memory caching.

## Failure modes

| Dependency failure                                            | Effect                                                                                   |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Auth, Saving Sessions query, account lookup, import meter     | Fails the load and shows an error.                                                       |
| GOV.UK holidays, linked export meter, incomplete `eventCount` | Recorded in `baselineIssues`; blocks Power down/up estimates, leaves Happy Hours usable. |
| Account profile, Home Mini telemetry, Happy Hours tokens      | Degrades gracefully (optional warning or placeholder); does not block any estimate.      |
