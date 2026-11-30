import { useMemo, useState } from 'react';
import { decimal, formatNumeric } from '../domain/decimal';
import {
  getSlotAction,
  groupSlotsByDay,
  type HappyHourSlot,
  type SlotAction,
} from '../domain/happyHours';
import { formatDate, formatTimeRange } from '../domain/time';
import type { BookingFeedback, BookingPending } from '../hooks/useSessionData';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { PLACEHOLDER } from './placeholder';

export interface HappyHourBookingProps {
  slots: HappyHourSlot[] | null;
  loading: boolean;
  error: boolean;
  tokenBalance: number | null;
  tokensLoading: boolean;
  pending: BookingPending | null;
  feedback: BookingFeedback | null;
  demo?: boolean;
  onBook: (slot: HappyHourSlot) => void;
  onCancel: (slot: HappyHourSlot) => void;
}

function tokenLabel(count: number) {
  return `${formatNumeric(count, 0)} ${decimal(count).eq(1) ? 'token' : 'tokens'}`;
}

function statusBadge(slot: HappyHourSlot) {
  if (slot.booked) {
    return <span className="happy-hour-badge happy-hour-badge-booked">Booked</span>;
  }
  if (slot.capacityStatus === 'LOW') {
    return <span className="happy-hour-badge happy-hour-badge-low">Filling fast</span>;
  }
  if (slot.capacityStatus === 'FULL') {
    return <span className="happy-hour-badge happy-hour-badge-full">Full</span>;
  }
  if (slot.capacityStatus === 'AVAILABLE') {
    return <span className="happy-hour-badge happy-hour-badge-available">Available</span>;
  }
  return null;
}

function actionLabel({
  slot,
  action,
  pendingAction,
}: {
  slot: HappyHourSlot;
  action: SlotAction;
  pendingAction: BookingPending['action'] | null;
}) {
  if (pendingAction !== null) {
    return pendingAction === 'cancel' ? 'Cancelling…' : 'Booking…';
  }
  if (action.kind === 'cancel') {
    return action.allowed ? 'Cancel' : 'Closed';
  }
  if (action.allowed) return 'Book';
  if (action.reason === 'full') return 'Full';
  if (action.reason === 'cutoff') return 'Closed';
  if (action.reason === 'insufficient-tokens' && slot.tokenCost !== null) {
    return `Need ${formatNumeric(slot.tokenCost, 0)}`;
  }
  return 'Unavailable';
}

function SlotCard({
  slot,
  tokenBalance,
  pending,
  onBook,
  onCancel,
}: {
  slot: HappyHourSlot;
  tokenBalance: number | null;
  pending: BookingPending | null;
  onBook: (slot: HappyHourSlot) => void;
  onCancel: (slot: HappyHourSlot) => void;
}) {
  const action = getSlotAction({ slot, tokenBalance });
  const pendingAction = pending?.eventId === slot.eventId ? pending.action : null;
  const anyPending = pending !== null;
  const dateLabel = formatDate(slot.startAt);
  const timeRange = formatTimeRange(slot.startAt, slot.endAt);
  const label = actionLabel({ slot, action, pendingAction });
  const effectiveKind = pendingAction ?? action.kind;
  const accessibleName =
    label === 'Book' || label === 'Cancel'
      ? `${label} ${dateLabel}, ${timeRange}`
      : `${label} (${dateLabel}, ${timeRange})`;

  return (
    <li
      className={
        'happy-hour-slot' +
        (slot.booked ? ' happy-hour-slot-booked' : '') +
        (!slot.booked && slot.capacityStatus === 'FULL' ? ' happy-hour-slot-full' : '')
      }
    >
      <div className="happy-hour-slot-info">
        <span className="happy-hour-slot-time">{timeRange}</span>
        <div className="happy-hour-slot-meta">
          <span className="numeric">
            {slot.tokenCost === null ? PLACEHOLDER : tokenLabel(slot.tokenCost)}
          </span>
          {statusBadge(slot)}
        </div>
      </div>
      <button
        type="button"
        className={effectiveKind === 'cancel' ? 'happy-hour-cancel' : 'primary'}
        aria-label={accessibleName}
        aria-busy={pendingAction !== null || undefined}
        disabled={!action.allowed || anyPending}
        onClick={() => (action.kind === 'cancel' ? onCancel(slot) : onBook(slot))}
      >
        {label}
      </button>
    </li>
  );
}

export function HappyHourBooking({
  slots,
  loading,
  error,
  tokenBalance,
  tokensLoading,
  pending,
  feedback,
  demo = false,
  onBook,
  onCancel,
}: HappyHourBookingProps) {
  const phone = useMediaQuery('(max-width: 600px)');
  const groups = useMemo(() => (slots ? groupSlotsByDay(slots) : []), [slots]);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);

  const activeDate =
    selectedDate && groups.some((group) => group.date === selectedDate)
      ? selectedDate
      : (groups[0]?.date ?? null);

  const visibleGroups =
    phone && groups.length > 1 && activeDate
      ? groups.filter((group) => group.date === activeDate)
      : groups;

  const balanceText =
    tokenBalance === null
      ? tokensLoading
        ? 'Loading tokens…'
        : `${PLACEHOLDER} tokens`
      : `${tokenLabel(tokenBalance)} available`;

  return (
    <section className="happy-hours-booking" aria-label="Weekend Happy Hours booking">
      <header className="happy-hours-booking-head">
        <div>
          <h3>Weekend Happy Hours booking</h3>
          <p className="happy-hours-booking-note">
            Book or cancel at least 5 minutes before start.
            {demo ? ' Demo mode simulates bookings locally.' : ''}
          </p>
        </div>
        <span className="happy-hour-balance numeric">{balanceText}</span>
      </header>

      {feedback && (
        <p
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          className={
            feedback.kind === 'error'
              ? 'happy-hours-feedback happy-hours-feedback-error'
              : 'happy-hours-feedback happy-hours-feedback-success'
          }
        >
          {feedback.message}
        </p>
      )}

      {loading && (
        <p className="happy-hours-booking-state" role="status">
          Loading upcoming Weekend Happy Hours…
        </p>
      )}

      {!loading && error && (
        <p className="happy-hours-booking-state">
          Upcoming Weekend Happy Hours could not be loaded. Refresh results to try again.
        </p>
      )}

      {!loading && !error && groups.length === 0 && (
        <p className="happy-hours-booking-state">
          No upcoming Weekend Happy Hours are open for booking right now.
        </p>
      )}

      {!loading && !error && groups.length > 0 && (
        <>
          {phone && groups.length > 1 && (
            <div className="happy-hour-day-switcher" role="group" aria-label="Select booking date">
              {groups.map((group) => {
                const bookedCount = group.slots.filter((slot) => slot.booked).length;
                return (
                  <button
                    key={group.date}
                    type="button"
                    aria-pressed={group.date === activeDate}
                    onClick={() => setSelectedDate(group.date)}
                  >
                    <span>{formatDate(group.date)}</span>
                    {bookedCount > 0 && (
                      <span className="happy-hour-day-booked">({bookedCount} booked)</span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          <div className="happy-hour-day-grid">
            {visibleGroups.map((group) => (
              <div className="happy-hour-day" key={group.date}>
                {(!phone || groups.length === 1) && (
                  <h4 className="happy-hour-day-heading">{formatDate(group.date)}</h4>
                )}
                <ul className="happy-hour-slots" aria-label={`Slots for ${formatDate(group.date)}`}>
                  {group.slots.map((slot) => (
                    <SlotCard
                      key={slot.eventId}
                      slot={slot}
                      tokenBalance={tokenBalance}
                      pending={pending}
                      onBook={onBook}
                      onCancel={onCancel}
                    />
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
