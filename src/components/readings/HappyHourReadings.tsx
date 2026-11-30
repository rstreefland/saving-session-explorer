import type { Calculation } from '../../domain/types';
import { PLACEHOLDER } from '../placeholder';
import { ProvisionalIndicator } from '../ProvisionalIndicator';
import { halfHourRange, number } from './format';

export function HappyHourReadings({ result }: { result: Calculation }) {
  return (
    <section className="happy-hour-readings" aria-label="Half-hour imported readings">
      {result.rewarded === null && (
        <p className="reading-note">
          This estimate is incomplete. Available readings are shown; missing figures appear as{' '}
          {PLACEHOLDER}.
        </p>
      )}
      {result.slots.length > 0 && (
        <table className="reading-table happy-hour-table" aria-label="Half-hour imported readings">
          <thead>
            <tr>
              <th scope="col">Half-hour</th>
              <th scope="col">Imported (kWh)</th>
            </tr>
          </thead>
          <tbody>
            {result.slots.map((slot) => (
              <tr key={slot.start}>
                <th scope="row">
                  <time dateTime={slot.start}>{halfHourRange(slot.start)}</time>
                </th>
                <td>
                  <span className="reading-value">
                    {number(slot.actual)}
                    {slot.actualProvisional && slot.actual !== null && <ProvisionalIndicator />}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Total imported</th>
              <td>
                <span className="reading-value">
                  {number(result.rewarded)}
                  {result.provisional && result.rewarded !== null && <ProvisionalIndicator />}
                </span>
              </td>
            </tr>
          </tfoot>
        </table>
      )}
      <div className="reading-explanation">
        <p>
          Imported electricity is added up half-hour by half-hour. No baseline comparison is needed.
        </p>
        <p>Octopus calculates the bill credit using your tariff and the session rules.</p>
      </div>
    </section>
  );
}
