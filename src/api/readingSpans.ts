import { decimal } from '../domain/decimal';
import { addMilliseconds, milliseconds, roundHalfHour, Temporal } from '../domain/time';
import type { Reading } from '../domain/types';

const HALF_HOUR = 1_800_000;
const RECENT_GAP_LOOKBACK_MS = 604_800_000;

export type ReadingSpan = readonly [number, number];

export function mergeSpans(spans: readonly ReadingSpan[]): ReadingSpan[] {
  const valid = spans
    .filter(([start, end]) => start < end)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));

  const merged: ReadingSpan[] = [];

  for (const [start, end] of valid) {
    const last = merged.at(-1);
    if (last && start <= last[1]) {
      merged[decimal(merged.length).minus(1).toNumber()] = [last[0], end > last[1] ? end : last[1]];
    } else {
      merged.push([start, end]);
    }
  }

  return merged;
}

export function subtractCoveredSpans({
  start,
  end,
  covered,
}: {
  start: number;
  end: number;
  covered: readonly ReadingSpan[];
}): ReadingSpan[] {
  if (start >= end) return [];

  const merged = mergeSpans(covered);
  const missing: ReadingSpan[] = [];
  let cursor = start;

  for (const [covStart, covEnd] of merged) {
    if (covEnd <= cursor) continue;
    if (covStart >= end) break;
    if (covStart > cursor) missing.push([cursor, covStart]);
    if (covEnd > cursor) cursor = covEnd;
    if (cursor >= end) break;
  }

  if (cursor < end) missing.push([cursor, end]);
  return missing;
}

export function mergeSpanReadings({
  existing,
  incoming,
  spanStart,
  spanEnd,
}: {
  existing: readonly Reading[];
  incoming: readonly Reading[];
  spanStart: number;
  spanEnd: number;
}): Reading[] {
  const kept = existing.filter((reading) => {
    const start = milliseconds(reading.interval_start);
    return start < spanStart || start >= spanEnd;
  });

  const scopedIncoming = incoming.filter((reading) => {
    const start = milliseconds(reading.interval_start);
    return start >= spanStart && start < spanEnd;
  });

  return [...kept, ...scopedIncoming];
}

/**
 * Cap the settled upper bound of a fetched span so future half-hours and unsettled
 * recent DCC-lag tails are never marked permanently covered.
 */
export function settledUpperBound({
  startMs,
  endMs,
  readings,
  now,
}: {
  startMs: number;
  endMs: number;
  readings: readonly Reading[];
  now: number;
}): number {
  const completedEnd = roundHalfHour(now, 'floor');
  const cappedEnd = endMs < completedEnd ? endMs : completedEnd;

  if (cappedEnd <= startMs) return startMs;

  const recentCutoff = Temporal.Instant.fromEpochMilliseconds(now).subtract({
    milliseconds: RECENT_GAP_LOOKBACK_MS,
  }).epochMilliseconds;
  const checkStart = roundHalfHour(startMs > recentCutoff ? startMs : recentCutoff, 'ceil');

  if (checkStart >= cappedEnd) return cappedEnd;

  const occupied = new Set(readings.map((reading) => milliseconds(reading.interval_start)));
  for (let time = checkStart; time < cappedEnd; time = addMilliseconds(time, HALF_HOUR)) {
    if (!occupied.has(time)) {
      return time > startMs ? time : startMs;
    }
  }

  return cappedEnd;
}

export function incrementalSyncSpans({
  start,
  end,
  covered,
  readings,
  now,
}: {
  start: number;
  end: number;
  covered: readonly ReadingSpan[];
  readings: readonly Reading[];
  now: number;
}): ReadingSpan[] {
  const spans: ReadingSpan[] = [...subtractCoveredSpans({ start, end, covered })];

  const completedEnd = roundHalfHour(now, 'floor');
  const checkEnd = end < completedEnd ? end : completedEnd;
  const recentCutoff = Temporal.Instant.fromEpochMilliseconds(now).subtract({
    milliseconds: RECENT_GAP_LOOKBACK_MS,
  }).epochMilliseconds;
  const checkStart = roundHalfHour(start > recentCutoff ? start : recentCutoff, 'ceil');

  if (checkStart < checkEnd) {
    const occupied = new Set(readings.map((reading) => milliseconds(reading.interval_start)));
    let earliestMissing: number | null = null;

    for (let time = checkStart; time < checkEnd; time = addMilliseconds(time, HALF_HOUR)) {
      if (!occupied.has(time)) {
        earliestMissing = time;
        break;
      }
    }

    if (earliestMissing !== null) {
      spans.push([earliestMissing, end]);
    }
  }

  return mergeSpans(spans);
}
