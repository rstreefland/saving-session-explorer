import {
  bookHappyHour,
  cancelHappyHour,
  fetchHappyHourSlots,
  fetchHappyHourTokens,
} from '../api/happyHours';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { type PropsWithChildren } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { createQueryClient } from '../api/queryClient';
import { useSessionData } from './useSessionData';
import { demoDataset } from '../domain/demo';
import type { HappyHourSlot } from '../domain/happyHours';
import type { loadDataset } from '../api/client';

vi.mock('../api/happyHours', () => ({
  fetchHappyHourTokens: vi.fn(),
  fetchHappyHourSlots: vi.fn(),
  bookHappyHour: vi.fn(),
  cancelHappyHour: vi.fn(),
}));

const sampleSlot: HappyHourSlot = {
  eventId: 50,
  code: 'WHH_50',
  startAt: '2026-12-05T14:00:00Z',
  endAt: '2026-12-05T15:00:00Z',
  tokenCost: 2,
  capacityStatus: 'AVAILABLE',
  booked: false,
};

beforeEach(() => {
  vi.mocked(fetchHappyHourTokens).mockReset().mockResolvedValue(3);
  vi.mocked(fetchHappyHourSlots)
    .mockReset()
    .mockResolvedValue({ tokenBalance: 3, slots: [sampleSlot] });
  vi.mocked(bookHappyHour).mockReset().mockResolvedValue(undefined);
  vi.mocked(cancelHappyHour).mockReset().mockResolvedValue(undefined);
});

const options = {
  key: 'secret-key',
  account: 'A-123',
  region: 'auto',
  from: '2026-10-01',
  to: '2026-11-05',
};

function setup(load: typeof loadDataset, initialHappyHoursActive = false) {
  const client = createQueryClient();

  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );

  return {
    client,
    ...renderHook(({ happyHoursActive }) => useSessionData(load, () => null, happyHoursActive), {
      initialProps: { happyHoursActive: initialHappyHoursActive },
      wrapper,
    }),
  };
}

it('reuses fresh ranges, refreshes explicitly, and keeps secrets out of cache keys', async () => {
  const load = vi.fn<typeof loadDataset>().mockResolvedValue(demoDataset());
  const view = setup(load);

  act(() => view.result.current.connect(options));
  await waitFor(() => expect(view.result.current.data).not.toBeNull());

  expect(load).toHaveBeenCalledTimes(1);

  act(() => view.result.current.changeRange('2026-11-01', options.to));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(view.result.current.busy).toBe(false));
  act(() => view.result.current.changeRange(options.from, options.to));
  await waitFor(() => expect(view.result.current.data).not.toBeNull());

  expect(load).toHaveBeenCalledTimes(2);
  expect(
    JSON.stringify(
      view.client
        .getQueryCache()
        .getAll()
        .map((q) => q.queryKey),
    ),
  ).not.toMatch(/secret-key|A-123/);

  act(() => view.result.current.connect(options));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
  view.unmount();
  view.client.clear();
});

it('clears cached data when credentials change and when forgotten', async () => {
  const load = vi.fn<typeof loadDataset>().mockResolvedValue(demoDataset());
  const view = setup(load);

  act(() => view.result.current.connect(options));
  await waitFor(() => expect(view.result.current.data).not.toBeNull());

  const oldKey = view.client
    .getQueryCache()
    .getAll()
    .find((q) => q.state.data)?.queryKey;

  act(() => view.result.current.connect({ ...options, key: 'different-key' }));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));

  expect(view.client.getQueryData(oldKey!)).toBeUndefined();

  act(() => view.result.current.reset(true));

  expect(view.result.current.data).toBeNull();
  expect(
    view.client
      .getQueryCache()
      .getAll()
      .some((q) => q.state.data),
  ).toBe(false);

  view.unmount();
  view.client.clear();
});

it('cancels the transport and ignores late responses on a range change', async () => {
  const load = vi.fn<typeof loadDataset>().mockImplementation(() => new Promise(() => {}));
  const view = setup(load);

  act(() => view.result.current.connect(options));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1));

  const firstSignal = load.mock.calls[0][1];

  act(() => view.result.current.changeRange('2026-11-01', options.to));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));

  expect(firstSignal.aborted).toBe(true);

  act(() => view.result.current.reset(true));

  expect(load.mock.calls[1][1].aborted).toBe(true);

  view.unmount();
  view.client.clear();
});

it('does not retry failed credentials automatically', async () => {
  const load = vi.fn<typeof loadDataset>().mockRejectedValue(new Error('Invalid credentials'));
  const view = setup(load);

  act(() => view.result.current.connect(options));
  await waitFor(() => expect(view.result.current.error).toBe('Invalid credentials'));

  expect(load).toHaveBeenCalledTimes(1);

  view.unmount();
  view.client.clear();
});

it('loads sessions without waiting for tokens and keeps booking slots lazy until tab activation', async () => {
  vi.mocked(fetchHappyHourTokens).mockImplementation(() => new Promise(() => {}));
  const load = vi.fn<typeof loadDataset>().mockResolvedValue(demoDataset());
  const view = setup(load, false);

  act(() => view.result.current.connect(options));
  await waitFor(() => expect(view.result.current.data).not.toBeNull());
  expect(view.result.current.busy).toBe(false);
  expect(view.result.current.happyHourTokens).toBeNull();
  expect(view.result.current.happyHourTokensLoading).toBe(true);
  expect(fetchHappyHourSlots).not.toHaveBeenCalled();

  act(() => view.result.current.changeRange('2026-11-01', options.to));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  expect(fetchHappyHourTokens).toHaveBeenCalledTimes(1);
  expect(fetchHappyHourSlots).not.toHaveBeenCalled();

  view.rerender({ happyHoursActive: true });
  await waitFor(() => expect(view.result.current.happyHourSlots).toEqual([sampleSlot]));
  expect(fetchHappyHourSlots).toHaveBeenCalledTimes(1);
  expect(view.result.current.happyHourTokens).toBe(3);

  const tokenRequest = vi.mocked(fetchHappyHourTokens).mock.calls[0][0];
  act(() => view.result.current.reset(true));
  expect(tokenRequest.signal.aborted).toBe(true);
  expect(view.result.current.happyHourTokens).toBeNull();
  view.unmount();
  view.client.clear();
});

it('discards a late token response after switching accounts', async () => {
  let finish: (balance: number) => void = () => {
    throw new Error('Expected token request');
  };
  vi.mocked(fetchHappyHourTokens)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(2);
  const view = setup(vi.fn<typeof loadDataset>().mockResolvedValue(demoDataset()));
  act(() => view.result.current.connect(options));
  await waitFor(() => expect(fetchHappyHourTokens).toHaveBeenCalledTimes(1));
  const firstSignal = vi.mocked(fetchHappyHourTokens).mock.calls[0][0].signal;
  act(() => view.result.current.connect({ ...options, account: 'A-OTHER' }));
  await waitFor(() => expect(view.result.current.happyHourTokens).toBe(2));
  expect(firstSignal.aborted).toBe(true);
  await act(async () => finish(99));
  expect(view.result.current.happyHourTokens).toBe(2);
  act(() => view.result.current.reset(true));
  expect(view.result.current.happyHourTokens).toBeNull();
  view.unmount();
  view.client.clear();
});

it('refreshes tokens independently and replaces a failed balance with a valid zero', async () => {
  const view = setup(vi.fn<typeof loadDataset>().mockResolvedValue(demoDataset()));
  act(() => view.result.current.connect(options));
  await waitFor(() => expect(view.result.current.happyHourTokens).toBe(3));
  vi.mocked(fetchHappyHourTokens).mockRejectedValueOnce(new Error('Unavailable'));
  act(() => view.result.current.connect(options));
  await waitFor(() => expect(view.result.current.happyHourTokens).toBeNull());
  expect(view.result.current.data).not.toBeNull();
  expect(view.result.current.error).toBe('');
  vi.mocked(fetchHappyHourTokens).mockResolvedValueOnce(0);
  act(() => view.result.current.connect(options));
  await waitFor(() => expect(view.result.current.happyHourTokens).toBe(0));
  view.unmount();
  view.client.clear();
});

it('books and cancels slots, refreshes queries, and aborts in-flight mutations on forget', async () => {
  const load = vi.fn<typeof loadDataset>().mockResolvedValue(demoDataset());
  vi.mocked(fetchHappyHourSlots)
    .mockResolvedValueOnce({ tokenBalance: 3, slots: [sampleSlot] })
    .mockResolvedValueOnce({ tokenBalance: 1, slots: [{ ...sampleSlot, booked: true }] })
    .mockResolvedValueOnce({ tokenBalance: 3, slots: [sampleSlot] });
  const view = setup(load, true);

  act(() => view.result.current.connect(options));
  await waitFor(() => expect(view.result.current.happyHourSlots).toEqual([sampleSlot]));

  await act(async () => {
    await view.result.current.bookHappyHourSlot(sampleSlot);
  });

  expect(bookHappyHour).toHaveBeenCalledTimes(1);
  expect(vi.mocked(bookHappyHour).mock.calls[0][0].eventCode).toBe('WHH_50');
  await waitFor(() => expect(view.result.current.happyHourTokens).toBe(1));
  expect(view.result.current.bookingFeedback).toEqual({
    kind: 'success',
    message: 'Booked 5 Dec 2026, 2:00pm – 3:00pm.',
  });
  expect(load).toHaveBeenCalledTimes(2);

  await act(async () => {
    await view.result.current.cancelHappyHourSlot({ ...sampleSlot, booked: true });
  });

  expect(cancelHappyHour).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(view.result.current.happyHourTokens).toBe(3));
  expect(view.result.current.bookingFeedback).toEqual({
    kind: 'success',
    message: 'Cancelled 5 Dec 2026, 2:00pm – 3:00pm.',
  });

  let finishBooking: () => void = () => {};
  vi.mocked(bookHappyHour).mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishBooking = resolve;
      }),
  );

  act(() => {
    void view.result.current.bookHappyHourSlot(sampleSlot);
  });
  await waitFor(() =>
    expect(view.result.current.bookingPending).toEqual({ eventId: 50, action: 'book' }),
  );
  const bookingSignal = vi.mocked(bookHappyHour).mock.calls[1][0].signal;

  act(() => view.result.current.reset(true));
  expect(bookingSignal.aborted).toBe(true);
  expect(view.result.current.bookingPending).toBeNull();
  expect(view.result.current.bookingFeedback).toBeNull();
  await act(async () => finishBooking());
  expect(view.result.current.bookingFeedback).toBeNull();

  view.unmount();
  view.client.clear();
});

it('clears pending booking state once Happy Hours refreshes without waiting for sessions reload', async () => {
  const load = vi
    .fn<typeof loadDataset>()
    .mockResolvedValueOnce(demoDataset())
    .mockImplementationOnce(() => new Promise(() => {}));
  vi.mocked(fetchHappyHourSlots)
    .mockResolvedValueOnce({ tokenBalance: 3, slots: [sampleSlot] })
    .mockResolvedValueOnce({ tokenBalance: 1, slots: [{ ...sampleSlot, booked: true }] });
  const view = setup(load, true);

  act(() => view.result.current.connect(options));
  await waitFor(() => expect(view.result.current.data).not.toBeNull());
  await waitFor(() => expect(view.result.current.happyHourSlots).toEqual([sampleSlot]));

  await act(async () => {
    await view.result.current.bookHappyHourSlot(sampleSlot);
  });

  expect(view.result.current.bookingPending).toBeNull();
  expect(view.result.current.happyHourTokens).toBe(1);
  expect(view.result.current.busy).toBe(true);

  view.unmount();
  view.client.clear();
});

it('falls back to refreshing tokens if post-mutation slot refetch fails and rejects bookings past cutoff', async () => {
  const load = vi.fn<typeof loadDataset>().mockResolvedValue(demoDataset());
  vi.mocked(fetchHappyHourTokens).mockResolvedValueOnce(3).mockResolvedValueOnce(1);
  vi.mocked(fetchHappyHourSlots)
    .mockResolvedValueOnce({ tokenBalance: 3, slots: [sampleSlot] })
    .mockRejectedValueOnce(new Error('Slots unavailable'));
  const view = setup(load, true);

  act(() => view.result.current.connect(options));
  await waitFor(() => expect(view.result.current.happyHourSlots).toEqual([sampleSlot]));

  await act(async () => {
    await view.result.current.bookHappyHourSlot(sampleSlot);
  });

  await waitFor(() => expect(view.result.current.happyHourTokens).toBe(1));
  expect(fetchHappyHourTokens).toHaveBeenCalledTimes(2);

  await act(async () => {
    await view.result.current.bookHappyHourSlot({
      ...sampleSlot,
      startAt: '2020-01-01T13:00:00Z',
      endAt: '2020-01-01T14:00:00Z',
    });
  });

  expect(bookHappyHour).toHaveBeenCalledTimes(1);
  expect(view.result.current.bookingFeedback).toEqual({
    kind: 'error',
    message: 'Booking and cancellation close 5 minutes before the session starts.',
  });

  view.unmount();
  view.client.clear();
});

it('reuses one tokenProvider within a scope and replaces it when credentials change or are forgotten', async () => {
  const view = setup(vi.fn<typeof loadDataset>().mockResolvedValue(demoDataset()));

  act(() => view.result.current.connect(options));
  await waitFor(() => expect(fetchHappyHourTokens).toHaveBeenCalledTimes(1));
  const firstProvider = vi.mocked(fetchHappyHourTokens).mock.calls[0][0].tokenProvider;
  expect(firstProvider).toBeDefined();

  act(() => view.result.current.connect(options));
  await waitFor(() => expect(fetchHappyHourTokens).toHaveBeenCalledTimes(2));
  expect(vi.mocked(fetchHappyHourTokens).mock.calls[1][0].tokenProvider).toBe(firstProvider);

  act(() => view.result.current.connect({ ...options, account: 'A-OTHER' }));
  await waitFor(() => expect(fetchHappyHourTokens).toHaveBeenCalledTimes(3));
  const secondProvider = vi.mocked(fetchHappyHourTokens).mock.calls[2][0].tokenProvider;
  expect(secondProvider).toBeDefined();
  expect(secondProvider).not.toBe(firstProvider);

  act(() => view.result.current.reset(true));
  act(() => view.result.current.connect({ ...options, account: 'A-OTHER' }));
  await waitFor(() => expect(fetchHappyHourTokens).toHaveBeenCalledTimes(4));
  const thirdProvider = vi.mocked(fetchHappyHourTokens).mock.calls[3][0].tokenProvider;
  expect(thirdProvider).toBeDefined();
  expect(thirdProvider).not.toBe(secondProvider);

  view.unmount();
  view.client.clear();
});
