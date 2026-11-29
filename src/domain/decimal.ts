import DecimalBase from 'decimal.js-light';

// Arithmetic truncates at 40 significant digits independently of the rounding default.
// Display and reward rounding modes remain explicit at their respective boundaries.
export const Decimal = DecimalBase.clone({ precision: 40, rounding: DecimalBase.ROUND_HALF_UP });
export type Decimal = DecimalBase;
export type Numeric = number | string;
export const decimal = (value: Numeric | Decimal) => new Decimal(value);
export const positive = (value: Decimal) => (value.isPositive() ? value : decimal(0));
export const total = (values: (Decimal | null)[]): Decimal | null => {
  if (!values.length || values.some((value) => value === null)) return null;
  return values.reduce<Decimal>((sum, value) => sum.plus(value ?? 0), decimal(0));
};

const INTEGER_FORMATTER = new Intl.NumberFormat('en-GB');

/** Round in Decimal; Intl groups the integer without a lossy Number conversion. */
export const formatNumeric = (value: Numeric | Decimal, maximumFractionDigits = 3) => {
  const [integer, fraction = ''] = decimal(value)
    .toFixed(maximumFractionDigits, Decimal.ROUND_HALF_UP)
    .split('.');
  const grouped = INTEGER_FORMATTER.format(BigInt(integer));
  const suffix = fraction.replace(/0+$/, '');
  return `${integer === '-0' ? '-' : ''}${grouped}${suffix ? `.${suffix}` : ''}`;
};
export const fixed = (value: Numeric | Decimal, places: number) =>
  decimal(value).toFixed(places, Decimal.ROUND_HALF_UP);

export const minimum = (...values: (Numeric | Decimal)[]) =>
  values.map(decimal).reduce((best, value) => (value.lt(best) ? value : best));
export const maximum = (...values: (Numeric | Decimal)[]) =>
  values.map(decimal).reduce((best, value) => (value.gt(best) ? value : best));
