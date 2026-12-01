# Architecture decisions

High-level choices whose reversal would materially change the app. Coding rules live in
[AGENTS.md](../AGENTS.md); calculation assumptions live in [methodology.md](methodology.md).

## ADR-001: Browser-only, read-only access

- **Date:** 2026-11-08 · **Status:** Accepted (partially superseded by ADR-004 for local query caching)
- **Decision:** Keep account access read-only and run the app entirely in the browser.
- **Rationale & consequences:** Avoids operating a backend that holds credentials or account data.
  Credentials stay in browser storage; readings and results originally stayed in memory, and local
  IndexedDB caching of query results is now governed by ADR-004. A backend, analytics,
  credential-storage changes, or write operations still require revisiting this decision.

## ADR-002: Temporal for all dates and times

- **Date:** 2026-11-08 · **Status:** Accepted; implemented
- **Decision:** Use `temporal-polyfill` (via `src/domain/time.ts`) exclusively, with no JavaScript
  `Date` usage.
- **Rationale & consequences:** UK clock changes separate calendar dates from elapsed intervals.
  One Temporal model avoids host-timezone bugs and mixed representations without patching globals.

## ADR-003: Decimal arithmetic throughout

- **Date:** 2026-11-08 · **Status:** Accepted; implemented
- **Decision:** Use `decimal.js-light` for all numeric arithmetic.
- **Rationale & consequences:** Prevents binary floating-point artefacts in baselines, deltas, and
  reward boundaries. Values remain `Decimal` until display or serialisation; precision and rounding
  rules are in [methodology.md](methodology.md).

## ADR-004: Local IndexedDB query cache

- **Date:** 2026-12-01 · **Status:** Accepted; implemented
- **Decision:** Persist successful TanStack Query results (account snapshots, date-range datasets,
  Home Mini telemetry, and bank holidays) in browser IndexedDB via
  `@tanstack/react-query-persist-client`, `@tanstack/query-async-storage-persister`, and
  `idb-keyval`, scoped by a SHA-256 digest of the active credentials and bounded to 24 hours.
- **Rationale & consequences:** Reloads render recent results immediately while TanStack Query
  revalidates stale queries in the background, without maintaining custom delta-sync logic. Raw
  credentials never enter IndexedDB or query keys; switching accounts, changing credentials, or
  choosing **Forget account** clears the persisted cache, and unavailable IndexedDB or Web Crypto
  degrades to in-memory caching.
