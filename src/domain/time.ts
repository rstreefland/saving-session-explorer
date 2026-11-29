import { Temporal } from 'temporal-polyfill';

// Import explicitly rather than patching globals, for consistent browser and test support.
export { Temporal };

export const ZONE = 'Europe/London';
export const local = (iso: string) => Temporal.Instant.from(iso).toZonedDateTimeISO(ZONE);
export const day = (iso: string) => local(iso).toPlainDate().toString();
export const midnight = (date: string) => Temporal.PlainDate.from(date).toZonedDateTime(ZONE);
export const milliseconds = (iso: string) => Temporal.Instant.from(iso).epochMilliseconds;
export const iso = (time: Temporal.ZonedDateTime) => time.toString({ timeZoneName: 'never' });
export const todayInLondon = () => Temporal.Now.plainDateISO(ZONE);

const PLAIN_DATE_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

const LONDON_DATE_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: ZONE,
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

const CLOCK_TIME_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: ZONE,
  hour: 'numeric',
  minute: '2-digit',
  hourCycle: 'h12',
});

const CLOCK_TIME_ZONE_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: ZONE,
  hour: 'numeric',
  minute: '2-digit',
  hourCycle: 'h12',
  timeZoneName: 'short',
});

export const formatLocal = (value: string, options: Intl.DateTimeFormatOptions) =>
  local(value).toLocaleString('en-GB', options);

/** Calendar dates stay as written; timestamps use their UK local calendar date. */
export const formatDate = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? PLAIN_DATE_FORMATTER.format(
        Temporal.PlainDate.from(value).toZonedDateTime('UTC').epochMilliseconds,
      )
    : LONDON_DATE_FORMATTER.format(milliseconds(value));

/** Display times consistently in UK local time, including across clock changes. */
export const clockTime = (value: string, includeZone = false) =>
  (includeZone ? CLOCK_TIME_ZONE_FORMATTER : CLOCK_TIME_FORMATTER)
    .format(milliseconds(value))
    .replace(/\s(?=[ap]m)/g, '');

export const formatTimeRange = (start: string, end: string) =>
  `${clockTime(start)} – ${clockTime(end)}`;

/** Reject both nonexistent spring times and repeated autumn times instead of guessing. */
export function referenceTime(date: string, time: Temporal.PlainTime): number | null {
  try {
    return Temporal.PlainDate.from(date)
      .toPlainDateTime(time)
      .toZonedDateTime(ZONE, { disambiguation: 'reject' }).epochMilliseconds;
  } catch (error) {
    if (error instanceof RangeError) return null;

    throw error;
  }
}

/** UTC aligned half-hours, independent of civil-day length. */
export const alignedHalfHour = (value: string) => {
  const instant = Temporal.Instant.from(value);
  return instant.equals(
    instant.round({ smallestUnit: 'minute', roundingIncrement: 30, roundingMode: 'floor' }),
  );
};
export const elapsedHalfHour = (start: string, end: string) =>
  Temporal.Instant.from(start).add({ minutes: 30 }).equals(Temporal.Instant.from(end));
export const instantString = (milliseconds: number) =>
  Temporal.Instant.fromEpochMilliseconds(milliseconds).toString({ fractionalSecondDigits: 3 });
export const addMilliseconds = (value: number, milliseconds: number) =>
  Temporal.Instant.fromEpochMilliseconds(value).add({ milliseconds }).epochMilliseconds;
export const roundHalfHour = (value: number, roundingMode: 'floor' | 'ceil') =>
  Temporal.Instant.fromEpochMilliseconds(value).round({
    smallestUnit: 'minute',
    roundingIncrement: 30,
    roundingMode,
  }).epochMilliseconds;
