# Architecture decisions

High-level choices whose reversal would materially change the app. Coding rules live in
[AGENTS.md](../AGENTS.md); calculation assumptions live in [methodology.md](methodology.md).

## ADR-001: Browser-only, read-only access

- **Date:** 2026-11-08 · **Status:** Accepted (partially superseded by ADR-004 for local reading cache)
- **Decision:** Keep account access read-only and run the app entirely in the browser.
- **Rationale & consequences:** Avoids operating a backend that holds credentials or account data.
  Credentials stay in browser storage; readings and results originally stayed in memory only
  (local browser caching is now governed by ADR-004). A backend, analytics, credential-storage
  changes, or write operations still require revisiting this decision.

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

## ADR-004: Local browser cache for account snapshots and meter readings

- **Date:** 2026-11-30 · **Status:** Accepted; implemented
- **Decision:** Cache fetched account snapshots and half-hourly meter readings locally in browser
  IndexedDB (keyed by a SHA-256 digest of the account number and API key, never storing raw API keys
  or JWTs) to hydrate returning visits immediately and fetch only incremental deltas.
- **Rationale & consequences:** Historical half-hourly readings rarely change once settled, while
  re-fetching multi-month history on every page load adds avoidable latency. Keeping the cache
  strictly browser-local preserves read-only, backend-free operation. Forgetting an account or
  switching accounts clears the local cache alongside browser credentials, and missing or blocked
  IndexedDB degrades cleanly to in-memory operation.
