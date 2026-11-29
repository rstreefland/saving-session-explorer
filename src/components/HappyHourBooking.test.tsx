import axe from 'axe-core';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HappyHourSlot } from '../domain/happyHours';
import { Temporal } from '../domain/time';
import { HappyHourBooking } from './HappyHourBooking';

const slots: HappyHourSlot[] = [
  {
    eventId: 1,
    code: 'SAT_13',
    startAt: '2026-12-05T13:00:00Z',
    endAt: '2026-12-05T14:00:00Z',
    tokenCost: 2,
    capacityStatus: 'AVAILABLE',
    booked: true,
  },
  {
    eventId: 2,
    code: 'SAT_14',
    startAt: '2026-12-05T14:00:00Z',
    endAt: '2026-12-05T15:00:00Z',
    tokenCost: 2,
    capacityStatus: 'LOW',
    booked: false,
  },
  {
    eventId: 3,
    code: 'SAT_15',
    startAt: '2026-12-05T15:00:00Z',
    endAt: '2026-12-05T16:00:00Z',
    tokenCost: 2,
    capacityStatus: 'FULL',
    booked: false,
  },
  {
    eventId: 4,
    code: 'SUN_13',
    startAt: '2026-12-06T13:00:00Z',
    endAt: '2026-12-06T14:00:00Z',
    tokenCost: 3,
    capacityStatus: 'AVAILABLE',
    booked: false,
  },
];

beforeEach(() => {
  vi.spyOn(Temporal.Now, 'instant').mockReturnValue(Temporal.Instant.from('2026-12-04T12:00:00Z'));
});

describe('HappyHourBooking', () => {
  it('triggers booking and cancellation directly on a single click without confirmation', async () => {
    const onBook = vi.fn();
    const onCancel = vi.fn();
    const { container } = render(
      <HappyHourBooking
        slots={slots}
        loading={false}
        error={false}
        tokenBalance={2}
        tokensLoading={false}
        pending={null}
        feedback={null}
        onBook={onBook}
        onCancel={onCancel}
      />,
    );

    const user = userEvent.setup();
    expect(screen.getByText('2 tokens available')).toBeInTheDocument();
    expect(screen.getByText('Booked')).toBeInTheDocument();
    expect(screen.getByText('Filling fast')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Full (5 Dec 2026, 3:00pm – 4:00pm)' }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Need 3 (6 Dec 2026, 1:00pm – 2:00pm)' }),
    ).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Book 5 Dec 2026, 2:00pm – 3:00pm' }));
    expect(onBook).toHaveBeenCalledTimes(1);
    expect(onBook).toHaveBeenCalledWith(slots[1]);

    await user.click(screen.getByRole('button', { name: 'Cancel 5 Dec 2026, 1:00pm – 2:00pm' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledWith(slots[0]);

    const audit = await axe.run(container);
    expect(audit.violations).toEqual([]);
  });

  it('uses a day switcher on mobile widths to switch between weekend days', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => Object.assign(new EventTarget(), { matches: true })),
    );

    render(
      <HappyHourBooking
        slots={slots}
        loading={false}
        error={false}
        tokenBalance={3}
        tokensLoading={false}
        pending={null}
        feedback={null}
        onBook={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const switcher = screen.getByRole('group', { name: 'Select booking date' });
    const satButton = within(switcher).getByRole('button', { name: /5 Dec 2026/ });
    const sunButton = within(switcher).getByRole('button', { name: /6 Dec 2026/ });

    expect(satButton).toHaveAttribute('aria-pressed', 'true');
    expect(sunButton).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('list', { name: 'Slots for 5 Dec 2026' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Slots for 6 Dec 2026' })).not.toBeInTheDocument();

    await userEvent.click(sunButton);

    expect(sunButton).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('list', { name: 'Slots for 6 Dec 2026' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Slots for 5 Dec 2026' })).not.toBeInTheDocument();
  });

  it('disables buttons while an update is in flight and renders status and error feedback', () => {
    const view = render(
      <HappyHourBooking
        slots={slots}
        loading={false}
        error={false}
        tokenBalance={3}
        tokensLoading={false}
        pending={{ eventId: 2, action: 'book' }}
        feedback={null}
        onBook={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const pendingButton = screen.getByRole('button', {
      name: 'Booking… (5 Dec 2026, 2:00pm – 3:00pm)',
    });
    expect(pendingButton).toHaveTextContent('Booking…');
    expect(pendingButton).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Cancel 5 Dec 2026, 1:00pm – 2:00pm' }),
    ).toBeDisabled();

    view.rerender(
      <HappyHourBooking
        slots={[]}
        loading={false}
        error={false}
        tokenBalance={3}
        tokensLoading={false}
        pending={null}
        feedback={{ kind: 'error', message: 'Booking failed.' }}
        onBook={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Booking failed.');
    expect(
      screen.getByText('No upcoming Weekend Happy Hours are open for booking right now.'),
    ).toBeInTheDocument();
  });

  it('keeps the pending action text and style even if slot booked state flips mid-request', () => {
    const view = render(
      <HappyHourBooking
        slots={slots}
        loading={false}
        error={false}
        tokenBalance={3}
        tokensLoading={false}
        pending={{ eventId: 1, action: 'book' }}
        feedback={null}
        onBook={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const bookingBtn = screen.getByRole('button', {
      name: 'Booking… (5 Dec 2026, 1:00pm – 2:00pm)',
    });
    expect(bookingBtn).toHaveTextContent('Booking…');
    expect(bookingBtn).toHaveClass('primary');

    view.rerender(
      <HappyHourBooking
        slots={slots}
        loading={false}
        error={false}
        tokenBalance={3}
        tokensLoading={false}
        pending={{ eventId: 2, action: 'cancel' }}
        feedback={null}
        onBook={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const cancellingBtn = screen.getByRole('button', {
      name: 'Cancelling… (5 Dec 2026, 2:00pm – 3:00pm)',
    });
    expect(cancellingBtn).toHaveTextContent('Cancelling…');
    expect(cancellingBtn).toHaveClass('happy-hour-cancel');
  });
});
