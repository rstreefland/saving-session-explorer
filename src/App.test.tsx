import {
  bookHappyHour,
  cancelHappyHour,
  fetchHappyHourSlots,
  fetchHappyHourTokens,
} from './api/happyHours';
import { Temporal, todayInLondon, formatDate } from './domain/time';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { StrictMode } from 'react';
import App from './App';
import { demoDataset } from './domain/demo';

vi.mock('./api/happyHours', () => ({
  fetchHappyHourTokens: vi.fn(),
  fetchHappyHourSlots: vi.fn(),
  bookHappyHour: vi.fn(),
  cancelHappyHour: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(fetchHappyHourTokens).mockReset().mockResolvedValue(3);
  vi.mocked(fetchHappyHourSlots).mockReset().mockResolvedValue({ tokenBalance: 3, slots: [] });
  vi.mocked(bookHappyHour).mockReset().mockResolvedValue(undefined);
  vi.mocked(cancelHappyHour).mockReset().mockResolvedValue(undefined);
});

const loadDataset = vi.fn<typeof import('./api/client').loadDataset>();
const user = () => userEvent.setup();

const rows = () =>
  within(screen.getByRole('table', { name: 'Power down session history' }))
    .getAllByRole('row')
    .filter((row) => row.classList.contains('history-row'));

async function credentials() {
  const u = user();

  await u.click(screen.getByRole('button', { name: 'Custom dates' }));
  fireEvent.change(screen.getByLabelText('From'), {
    target: { value: todayInLondon().subtract({ days: 30 }).toString() },
  });
  fireEvent.change(screen.getByLabelText('To'), { target: { value: todayInLondon().toString() } });
  await u.click(screen.getByRole('button', { name: 'Apply dates' }));
  await u.type(screen.getByLabelText('Octopus API key'), 'test-key');
  await u.type(screen.getByLabelText('Account number'), 'A-123');

  return u;
}

const app = () => <App load={loadDataset} />;

describe('Session history', () => {
  it('follows the system theme until a saved override is selected', async () => {
    let systemDark = false;
    let notifyChange: (() => void) | undefined;
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        get matches() {
          return systemDark;
        },
        addEventListener: vi.fn((_event: string, listener: () => void) => {
          notifyChange = listener;
        }),
        removeEventListener: vi.fn(),
      })),
    );

    render(app());
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(screen.getByRole('button', { name: 'Switch to dark mode' })).toBeInTheDocument();

    systemDark = true;
    act(() => notifyChange?.());
    expect(screen.getByRole('button', { name: 'Switch to light mode' })).toBeInTheDocument();

    await user().click(screen.getByRole('button', { name: 'Switch to light mode' }));
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(localStorage.getItem('session-lens.theme')).toBe('light');

    systemDark = false;
    act(() => notifyChange?.());
    systemDark = true;
    act(() => notifyChange?.());
    expect(screen.getByRole('button', { name: 'Switch to dark mode' })).toBeInTheDocument();
  });

  it('starts with an accessible connection form', () => {
    render(app());

    expect(screen.getByRole('heading', { name: 'No account loaded' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Export evidence' })).not.toBeInTheDocument();
    expect(screen.queryByText('Bank holidays: Detected from your meter.')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Octopus API key')).toHaveAttribute('type', 'password');
    expect(screen.queryByLabelText('Show')).not.toBeInTheDocument();

    const account = screen.getByRole('heading', { name: 'Account' }).closest('section')!;

    expect(within(account).getByRole('button', { name: 'Try demo' })).toHaveAttribute(
      'type',
      'button',
    );
  });

  it('demo supports all three tabs and row details', async () => {
    const u = user();

    render(app());
    await u.click(screen.getByRole('button', { name: 'Try demo' }));

    expect(screen.getByText(/Demo account/)).toBeInTheDocument();
    expect(rows()).toHaveLength(5);
    expect(within(rows()[0]).getByText('Upcoming')).toBeInTheDocument();

    expect(screen.queryByRole('region', { name: 'Session summary' })).not.toBeInTheDocument();
    const tabs = screen.getByRole('tablist', { name: 'Session type' });
    expect(tabs.nextElementSibling).toContainElement(
      screen.getByRole('table', { name: 'Power down session history' }),
    );

    const notes = screen.getByText('Missing data?').closest('details')!;

    expect(notes.previousElementSibling).toContainElement(
      screen.getByRole('table', { name: 'Power down session history' }),
    );

    const changedRow = rows().find((row) => within(row).queryByText('0.64 kWh shifted'))!;

    await u.click(within(changedRow).getByRole('button', { name: /Readings for/ }));

    expect(screen.getByRole('region', { name: 'Calculation summary' })).toBeInTheDocument();

    await u.click(screen.getByRole('tab', { name: 'Power up' }));

    expect(screen.getByRole('table', { name: 'Power up session history' })).toBeInTheDocument();

    await u.click(screen.getByRole('tab', { name: 'Happy Hours' }));

    const table = screen.getByRole('table', { name: 'Happy Hours session history' });

    expect(within(table).getByRole('columnheader', { name: 'Usage' })).toBeInTheDocument();
    expect(within(table.querySelector('tbody')!).getByText('8p')).toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: 'Session overview' })).getByText('8p'),
    ).toBeInTheDocument();

    const booking = screen.getByRole('region', { name: 'Weekend Happy Hours booking' });
    expect(within(booking).getByText('3 tokens available')).toBeInTheDocument();
    const firstDaySlots = within(booking).getAllByRole('list')[0];
    await u.click(within(firstDaySlots).getByRole('button', { name: /Book .*, 2:00pm – 3:00pm/ }));
    expect(within(booking).getByText('1 token available')).toBeInTheDocument();
    await u.click(
      within(firstDaySlots).getByRole('button', { name: /Cancel .*, 1:00pm – 2:00pm/ }),
    );
    expect(within(booking).getByText('3 tokens available')).toBeInTheDocument();
  });

  it('persists a key, loads an account and forgets its results', async () => {
    loadDataset.mockResolvedValue({
      ...demoDataset(),
      accountNumber: 'A-123',
      accountHolderName: 'Test Account Holder',
    });
    render(app());

    const u = await credentials();

    await u.click(screen.getByRole('button', { name: 'Connect & compare' }));
    await waitFor(() => expect(rows()).toHaveLength(4));

    expect(localStorage.getItem('session-lens.api-key')).toBe('test-key');
    expect(localStorage.getItem('session-lens.account-number')).toBe('A-123');
    expect(screen.queryByLabelText('Octopus API key')).not.toBeInTheDocument();

    const accountNumber = screen.getByText('Account number:').closest('p')!;
    const accountHolder = screen.getByText('Account holder:').closest('p')!;

    expect(accountNumber).toHaveTextContent('Account number: A-123');
    expect(accountHolder).toHaveTextContent('Account holder: Test Account Holder');
    expect(accountNumber.nextElementSibling).toBe(accountHolder);

    const summary = screen
      .getByRole('heading', { name: 'Connected to Octopus' })
      .closest('section')!;

    expect(within(summary).queryByText(/Bank holidays:/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Change account' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try demo' })).not.toBeInTheDocument();

    await u.click(screen.getByRole('button', { name: 'Change account' }));

    expect(screen.queryByRole('button', { name: 'Try demo' })).not.toBeInTheDocument();
    expect(loadDataset).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'auto', account: 'A-123' }),
      expect.any(AbortSignal),
    );

    await u.click(screen.getByRole('button', { name: 'Forget account' }));

    expect(localStorage.getItem('session-lens.api-key')).toBeNull();
    expect(localStorage.getItem('session-lens.account-number')).toBeNull();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try demo' })).toBeInTheDocument();
  });

  it('loads saved credentials automatically and collapses the account after loading', async () => {
    loadDataset.mockClear().mockResolvedValue(demoDataset());
    localStorage.setItem('session-lens.api-key', 'saved');
    localStorage.setItem('session-lens.account-number', 'A-SAVED');
    render(app());
    await screen.findByRole('table', { name: 'Power down session history' });
    await waitFor(() => expect(screen.queryByLabelText('Octopus API key')).not.toBeInTheDocument());

    expect(loadDataset).toHaveBeenCalledTimes(1);
    expect(loadDataset).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'saved', account: 'A-SAVED', region: 'auto' }),
      expect.any(AbortSignal),
    );
    expect(screen.getByText('Account number:').closest('p')).toHaveTextContent(
      'Account number: A-SAVED',
    );

    await user().click(screen.getByRole('button', { name: 'Forget account' }));

    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(loadDataset).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['saved', ''],
    ['', 'A-SAVED'],
    ['saved', 'invalid-account'],
  ])('keeps incomplete or invalid saved credentials editable without fetching', (key, account) => {
    loadDataset.mockClear();

    if (key) localStorage.setItem('session-lens.api-key', key);
    if (account) localStorage.setItem('session-lens.account-number', account);

    render(app());

    expect(screen.getByLabelText('Octopus API key')).toHaveValue(key);
    expect(screen.getByLabelText('Account number')).toHaveValue(account);
    expect(loadDataset).not.toHaveBeenCalled();
  });

  it('lets a saved account retry after an automatic connection fails', async () => {
    localStorage.setItem('session-lens.api-key', 'saved');
    localStorage.setItem('session-lens.account-number', 'A-SAVED');
    loadDataset
      .mockClear()
      .mockRejectedValueOnce(new Error('Octopus is unavailable'))
      .mockResolvedValueOnce(demoDataset());
    render(app());

    expect(await screen.findByRole('alert')).toHaveTextContent('Octopus is unavailable');
    expect(screen.getByLabelText('Octopus API key')).toHaveValue('saved');
    expect(loadDataset).toHaveBeenCalledTimes(1);

    await user().click(screen.getByRole('button', { name: 'Connect & compare' }));
    await screen.findByRole('table', { name: 'Power down session history' });

    expect(loadDataset).toHaveBeenCalledTimes(2);
  });

  it('can cancel automatic loading without reconnecting on a later render', async () => {
    localStorage.setItem('session-lens.api-key', 'saved');
    localStorage.setItem('session-lens.account-number', 'A-SAVED');

    let finish!: (value: ReturnType<typeof demoDataset>) => void;

    loadDataset.mockClear().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(app());

    const u = user();

    expect(screen.getByRole('heading', { name: 'Connecting to Octopus' })).toBeInTheDocument();
    expect(screen.getByText('Account number:').closest('p')).toHaveTextContent(
      'Account number: A-SAVED',
    );
    expect(screen.queryByText(/^Account holder:/)).not.toBeInTheDocument();
    expect(screen.queryByText('Loading account holder name')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Octopus API key')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading your sessions');

    await u.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => finish(demoDataset()));
    await u.click(screen.getByRole('button', { name: 'Last 30 days' }));

    expect(loadDataset).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Account number')).toHaveValue('A-SAVED');
  });

  it('loads a saved account under React Strict Mode without getting stuck after cancellation', async () => {
    localStorage.setItem('session-lens.api-key', 'saved');
    localStorage.setItem('session-lens.account-number', 'A-SAVED');
    loadDataset.mockClear().mockResolvedValue(demoDataset());
    render(<StrictMode>{app()}</StrictMode>);
    await screen.findByRole('table', { name: 'Power down session history' });

    expect(
      await screen.findByRole('heading', { name: 'Connected to Octopus' }),
    ).toBeInTheDocument();
    expect(loadDataset.mock.lastCall![1].aborted).toBe(false);
  });

  it('can forget a saved account from the loading summary and discard its late response', async () => {
    localStorage.setItem('session-lens.api-key', 'saved');
    localStorage.setItem('session-lens.account-number', 'A-SAVED');

    let finish!: (value: ReturnType<typeof demoDataset>) => void;

    loadDataset.mockClear().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(app());

    expect(screen.getByRole('heading', { name: 'Connecting to Octopus' })).toBeInTheDocument();

    await user().click(screen.getByRole('button', { name: 'Forget account' }));

    expect(loadDataset.mock.lastCall![1].aborted).toBe(true);

    await act(async () => finish(demoDataset()));

    expect(localStorage.getItem('session-lens.api-key')).toBeNull();
    expect(localStorage.getItem('session-lens.account-number')).toBeNull();
    expect(screen.getByLabelText('Octopus API key')).toHaveValue('');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(loadDataset).toHaveBeenCalledTimes(1);
  });

  it('surfaces API errors and allows retry', async () => {
    loadDataset
      .mockRejectedValueOnce(new Error('Octopus is unavailable'))
      .mockResolvedValueOnce(demoDataset());
    render(app());

    const u = await credentials();

    await u.click(screen.getByRole('button', { name: 'Connect & compare' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Octopus is unavailable');

    await u.click(screen.getByRole('button', { name: 'Connect & compare' }));
    await screen.findByRole('table', { name: 'Power down session history' });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('explains missing half-hourly readings and empty sessions', async () => {
    loadDataset.mockResolvedValue({
      ...demoDataset(),
      sessions: [],
      imports: [],
      warnings: ['Unverified history'],
    });
    render(app());

    const u = await credentials();

    await u.click(screen.getByRole('button', { name: 'Connect & compare' }));

    expect(await screen.findByText('Half-hourly readings are needed')).toBeInTheDocument();
    expect(screen.queryByText(/^Account holder:/)).not.toBeInTheDocument();
    expect(screen.getByText('Account number:').closest('p')).toHaveTextContent(
      'Account number: A-123',
    );
    expect(screen.getByText('No sessions in this view')).toBeInTheDocument();

    await u.click(screen.getByText('Missing data?'));

    expect(screen.getByText('Unverified history')).toBeInTheDocument();
  });

  it('cancels requests and ignores late responses', async () => {
    let finish!: (value: ReturnType<typeof demoDataset>) => void;

    loadDataset.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(app());

    const u = await credentials();

    await u.click(screen.getByRole('button', { name: 'Connect & compare' }));

    expect(screen.getByRole('status')).toHaveTextContent('Loading your sessions');

    await u.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => finish(demoDataset()));

    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('uses a date dialog without changing the range until Apply', async () => {
    render(app());

    const u = user();
    const before = screen.getByText(/→/).textContent;

    await u.click(screen.getByRole('button', { name: 'Custom dates' }));

    expect(screen.getByRole('dialog', { name: 'Custom dates' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-01-01' } });

    expect(screen.getByText(/→/)).toHaveTextContent(before!);

    await u.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText(/→/)).toHaveTextContent(before!);

    await u.click(screen.getByRole('button', { name: 'Custom dates' }));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-01-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-02-01' } });
    await u.click(screen.getByRole('button', { name: 'Apply dates' }));

    expect(screen.getByText('1 Jan 2026 → 1 Feb 2026 (inclusive)')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await u.click(screen.getByRole('button', { name: 'Last 30 days' }));

    expect(screen.getByRole('button', { name: 'Last 30 days' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    const today = todayInLondon();

    expect(
      screen.getByText(
        `${formatDate(today.subtract({ days: 29 }).toString())} → ${formatDate(today.toString())} (inclusive)`,
      ),
    ).toBeInTheDocument();
  });

  it('rejects invalid custom dates', async () => {
    render(app());

    const u = user();

    await u.click(screen.getByRole('button', { name: 'Custom dates' }));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2020-01-01' } });

    expect(screen.getByRole('alert')).toHaveTextContent('366 days');
    expect(screen.getByRole('button', { name: 'Apply dates' })).toBeDisabled();
  });

  it('reports unavailable local storage', async () => {
    render(app());

    const u = await credentials();

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw Error();
    });
    await u.click(screen.getByRole('button', { name: 'Connect & compare' }));

    expect(screen.getByRole('alert')).toHaveTextContent('storage is unavailable');
  });

  it('aborts on unmount', async () => {
    loadDataset.mockImplementation(() => new Promise(() => {}));

    const view = render(app());
    const u = await credentials();

    await u.click(screen.getByRole('button', { name: 'Connect & compare' }));
    view.unmount();

    expect(loadDataset.mock.lastCall?.[1].aborted).toBe(true);
  });

  it('defaults to last 30 days', async () => {
    loadDataset.mockResolvedValue({ ...demoDataset(), sessions: [] });
    render(app());

    const u = user();

    expect(screen.queryByRole('button', { name: 'Last 7 days' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Last 30 days' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await u.type(screen.getByLabelText('Octopus API key'), 'test-key');
    await u.type(screen.getByLabelText('Account number'), 'A-123');
    await u.click(screen.getByRole('button', { name: 'Connect & compare' }));
    await screen.findByText('No sessions in this view');

    const today = todayInLondon();

    await waitFor(() =>
      expect(loadDataset).toHaveBeenLastCalledWith(
        expect.objectContaining({
          from: today.subtract({ days: 29 }).toString(),
          to: today.toString(),
        }),
        expect.any(AbortSignal),
      ),
    );
  });
});

it.each([
  {
    preset: 'Last 30 days',
    initialFrom: '2026-10-16',
    refreshedFrom: '2026-10-17',
    refreshedTo: '2026-11-15',
    caption: '17 Oct 2026 → 15 Nov 2026 (inclusive)',
  },
  {
    preset: 'Custom dates',
    initialFrom: '2026-11-01',
    refreshedFrom: '2026-11-01',
    refreshedTo: '2026-11-14',
    caption: '1 Nov 2026 → 14 Nov 2026 (inclusive)',
  },
])('refreshes $preset with the correct range after midnight', async (testCase) => {
  const clock = vi
    .spyOn(Temporal.Now, 'plainDateISO')
    .mockReturnValue(Temporal.PlainDate.from('2026-11-14'));
  const data = { ...demoDataset(), sessions: [] };
  loadDataset.mockReset().mockResolvedValue(data);
  render(app());

  const u = user();

  if (testCase.preset === 'Custom dates') {
    await u.click(screen.getByRole('button', { name: 'Custom dates' }));
    fireEvent.change(screen.getByLabelText('From'), {
      target: { value: testCase.initialFrom },
    });
    await u.click(screen.getByRole('button', { name: 'Apply dates' }));
  }

  await u.type(screen.getByLabelText('Octopus API key'), 'test-key');
  await u.type(screen.getByLabelText('Account number'), 'A-123');
  await u.click(screen.getByRole('button', { name: 'Connect & compare' }));
  await screen.findByRole('heading', { name: 'Connected to Octopus' });

  clock.mockReturnValue(Temporal.PlainDate.from('2026-11-15'));
  await u.click(screen.getByRole('button', { name: 'Refresh results' }));

  await waitFor(() =>
    expect(loadDataset.mock.calls.map(([options]) => options)).toEqual([
      {
        key: 'test-key',
        account: 'A-123',
        region: 'auto',
        from: testCase.initialFrom,
        to: '2026-11-14',
      },
      {
        key: 'test-key',
        account: 'A-123',
        region: 'auto',
        from: testCase.refreshedFrom,
        to: testCase.refreshedTo,
      },
    ]),
  );
  expect(screen.getByText(testCase.caption)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Last 30 days' })).toHaveAttribute(
    'aria-pressed',
    String(testCase.preset === 'Last 30 days'),
  );
});

it('disconnects and aborts a refresh even when saved details cannot be removed', async () => {
  loadDataset.mockResolvedValueOnce(demoDataset());
  render(app());

  const u = await credentials();

  await u.click(screen.getByRole('button', { name: 'Connect & compare' }));
  await screen.findByRole('button', { name: 'Refresh results' });
  loadDataset.mockImplementationOnce(() => new Promise(() => {}));
  await u.click(screen.getByRole('button', { name: 'Refresh results' }));

  const signal = loadDataset.mock.lastCall![1];

  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
    throw Error();
  });
  await u.click(screen.getByRole('button', { name: 'Forget account' }));

  expect(signal.aborted).toBe(true);
  expect(screen.getByRole('heading', { name: 'No account loaded' })).toBeInTheDocument();
  expect(screen.getByLabelText('Octopus API key')).toHaveValue('');
  expect(screen.getByLabelText('Account number')).toHaveValue('');
  expect(screen.getByRole('alert')).toHaveTextContent('saved details could not be removed');
});

it('filters and orders sessions before passing them to the history table', async () => {
  const data = demoDataset(true);

  data.sessions.reverse();
  loadDataset.mockResolvedValueOnce(data);
  render(app());

  const u = await credentials();

  await u.click(screen.getByRole('button', { name: 'Connect & compare' }));
  await screen.findByRole('button', { name: 'Refresh results' });

  const dates = Array.from(document.querySelectorAll('.history-row time')).map((time) =>
    time.getAttribute('datetime'),
  );

  expect(dates).toEqual(
    data.sessions
      .filter((session) => session.eventType === 'TURN_DOWN')
      .map((session) => session.startAt)
      .sort((a, b) => Temporal.Instant.compare(b, a)),
  );
});

it('clears token balances when changing accounts and forgetting', async () => {
  localStorage.setItem('session-lens.api-key', 'test-key');
  localStorage.setItem('session-lens.account-number', 'A-123');
  let finish: (dataset: ReturnType<typeof demoDataset>) => void = () => {
    throw new Error('Expected pending account request');
  };
  vi.mocked(fetchHappyHourTokens).mockResolvedValue(7);
  loadDataset
    .mockReset()
    .mockResolvedValueOnce(demoDataset())
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
  render(app());
  const tokensTab = await screen.findByRole('tab', { name: 'Happy Hours' });
  await waitFor(() => expect(tokensTab).toHaveTextContent('7 tokens'));

  const u = user();
  await u.click(screen.getByRole('button', { name: 'Change account' }));
  await u.clear(screen.getByLabelText('Account number'));
  await u.type(screen.getByLabelText('Account number'), 'A-OTHER');
  await u.click(screen.getByRole('button', { name: 'Connect & compare' }));
  expect(screen.queryByRole('tab', { name: 'Happy Hours' })).not.toBeInTheDocument();

  await u.click(screen.getByRole('button', { name: 'Forget account' }));
  await act(async () => finish(demoDataset()));
  expect(screen.queryByRole('tab', { name: 'Happy Hours' })).not.toBeInTheDocument();
});

it('hides the introduction copy behind a spoiler only when account details are present', async () => {
  loadDataset.mockResolvedValueOnce(demoDataset());
  render(app());

  const introCopy = /Octopus take a few days to calculate Saving Session results/;
  expect(screen.getByText(introCopy)).toBeVisible();
  expect(screen.queryByText('About this tool')).not.toBeInTheDocument();

  const u = user();
  await u.click(screen.getByRole('button', { name: 'Try demo' }));
  expect(screen.getByText(introCopy)).toBeVisible();
  expect(screen.queryByText('About this tool')).not.toBeInTheDocument();

  await u.type(screen.getByLabelText('Octopus API key'), 'test-key');
  await u.type(screen.getByLabelText('Account number'), 'A-123');
  await u.click(screen.getByRole('button', { name: 'Connect & compare' }));
  await screen.findByRole('button', { name: 'Refresh results' });

  const spoiler = screen.getByText('About this tool').closest('details')!;
  expect(spoiler).not.toHaveAttribute('open');
  expect(within(spoiler).getByText(introCopy)).toBeInTheDocument();
  expect(within(spoiler).getByRole('link', { name: 'code on GitHub' })).toHaveAttribute(
    'href',
    'https://github.com/rstreefland/saving-session-explorer',
  );

  await u.click(screen.getByText('About this tool'));
  expect(spoiler).toHaveAttribute('open');

  await u.click(screen.getByRole('button', { name: 'Forget account' }));
  expect(screen.queryByText('About this tool')).not.toBeInTheDocument();
  expect(screen.getByText(introCopy)).toBeVisible();
});

it('expands the introduction copy again if loading saved account details fails', async () => {
  localStorage.setItem('session-lens.api-key', 'test-key');
  localStorage.setItem('session-lens.account-number', 'A-123');
  let fail: (error: Error) => void = () => {
    throw new Error('Expected pending account request');
  };
  loadDataset.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
  );
  render(app());

  const introCopy = /Octopus take a few days to calculate Saving Session results/;
  expect(screen.getByText('About this tool').closest('details')).not.toHaveAttribute('open');

  await act(async () => fail(new Error('Network error')));
  await screen.findByRole('alert');

  expect(screen.queryByText('About this tool')).not.toBeInTheDocument();
  expect(screen.getByText(introCopy)).toBeVisible();
});
