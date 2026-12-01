import { decimal } from './domain/decimal';
import { Temporal, day, clockTime, formatDate, todayInLondon } from './domain/time';
import { useEffect, useMemo, useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { Activity, Moon, Sun } from 'lucide-react';
import { loadDataset } from './api/client';
import { createQueryClient } from './api/queryClient';
import { dataWarnings } from './domain/availability';
import { sessionTotals } from './domain/totals';
import { calculateAll, indexDatasetReadings } from './domain/calculate';
import { last30Days, validRange, type Preset } from './domain/dateRange';
import { readingCoverageViews } from './domain/coverage';
import { demoDataset } from './domain/demo';
import type { Dataset } from './domain/types';
import { LoadingState } from './components/LoadingState';
import { ConnectionForm } from './components/ConnectionForm';
import { DateFilters } from './components/DateFilters';
import { SessionHistory } from './components/SessionHistory';
import { MeterDataNotes } from './components/MeterDataNotes';
import { PublicIntro } from './components/PublicIntro';
import { Methodology } from './components/Methodology';
import type { SessionType } from './domain/session';
import { useSessionData } from './hooks/useSessionData';
import { readAccount, readKey } from './domain/storage';
import { applyThemePreference, readThemePreference, saveThemePreference } from './theme';

interface AppProps {
  load?: typeof loadDataset;
}

export default function App(props: AppProps = {}) {
  const [client] = useState(createQueryClient);

  useEffect(() => () => client.clear(), [client]);

  return (
    <QueryClientProvider client={client}>
      <SessionLens {...props} />
    </QueryClientProvider>
  );
}

function SessionLens({ load }: AppProps) {
  const [themePreference, setThemePreference] = useState(readThemePreference);
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false,
  );
  const dark = themePreference ? themePreference === 'dark' : systemDark;

  useEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!media) return;
    const onChange = () => setSystemDark(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  useEffect(() => applyThemePreference(themePreference), [themePreference]);

  function toggleTheme() {
    const next = dark ? 'light' : 'dark';
    setThemePreference(next);
    saveThemePreference(next);
  }

  const [range, setRange] = useState(() => last30Days());
  const [selected, setSelected] = useState<Preset | 'custom'>('30d');
  const [demo, setDemo] = useState<Dataset | null>(null);
  const [validationError, setValidationError] = useState('');
  const [type, setType] = useState<SessionType>('TURN_DOWN');

  const remote = useSessionData(load, () => {
    const key = readKey().trim();
    const account = readAccount().trim();

    return key && /^A-[A-Za-z0-9]+$/.test(account)
      ? { key, account, region: 'auto', ...range }
      : null;
  });

  const data = demo ?? remote.data;
  const { from, to } = range;
  const indexed = useMemo(() => (data ? indexDatasetReadings(data) : null), [data]);
  const results = useMemo(
    () => (data && indexed ? calculateAll(data, indexed) : []),
    [data, indexed],
  );

  const coverageViews = useMemo(
    () =>
      data && indexed && validRange(from, to)
        ? readingCoverageViews({ data, from, to, indexed })
        : null,
    [data, indexed, from, to],
  );

  const coverage = coverageViews
    ? type === 'WEEKEND_HAPPY_HOUR'
      ? coverageViews.importOnly
      : coverageViews.withExports
    : null;

  const hasHalfHourlyReadings = indexed?.hasHalfHourlyReadings ?? false;

  const visible = useMemo(
    () =>
      results
        .filter(
          (r) =>
            r.session.eventType === type &&
            day(r.session.startAt) >= from &&
            day(r.session.startAt) <= to,
        )
        .sort(
          (a, b) =>
            Temporal.Instant.compare(b.session.startAt, a.session.startAt) ||
            decimal(b.session.eventId).comparedTo(a.session.eventId),
        ),
    [results, type, from, to],
  );

  const warnings = data ? (type !== 'WEEKEND_HAPPY_HOUR' ? dataWarnings(data) : data.warnings) : [];
  const homeMiniPendingRange = demo ? null : remote.homeMiniPendingRange;
  const error = validationError || remote.error;

  function reset(forget = false, onCacheError?: (error: Error) => void) {
    remote.reset(forget, onCacheError);
    setDemo(null);
    setValidationError('');
  }

  function changeRange(nextFrom: string, nextTo: string, preset: Preset | 'custom') {
    // Demo remains available when exploring its date filters.
    if (!demo) {
      if (validRange(nextFrom, nextTo)) remote.changeRange(nextFrom, nextTo);
      else remote.reset();
    }

    setValidationError('');
    setRange({ from: nextFrom, to: nextTo });
    setSelected(preset);
  }

  function connect(key: string, account: string) {
    setDemo(null);
    setValidationError('');

    const nextRange = selected === '30d' ? last30Days() : range;

    if (!validRange(nextRange.from, nextRange.to)) {
      remote.reset();
      setValidationError('Choose a date range of up to 366 days.');

      return;
    }

    setRange(nextRange);
    remote.connect({ key, account, region: 'auto', ...nextRange });
  }

  return (
    <div className="app-shell">
      <header className="titlebar">
        <Activity size={19} />
        <span>Octopus Saving Session Explorer</span>
        <button
          type="button"
          className="theme-toggle"
          onClick={toggleTheme}
          aria-label={`Switch to ${dark ? 'light' : 'dark'} mode`}
          title={`Switch to ${dark ? 'light' : 'dark'} mode`}
        >
          {dark ? <Sun size={18} aria-hidden="true" /> : <Moon size={18} aria-hidden="true" />}
          <span>{dark ? 'Light mode' : 'Dark mode'}</span>
        </button>
      </header>
      <main>
        <PublicIntro collapsible={!demo && (remote.data !== null || remote.busy)} />
        <ConnectionForm
          onConnect={connect}
          onForget={(onCacheError) => reset(true, onCacheError)}
          onDemo={() => {
            reset();
            setDemo(demoDataset(true));
            setRange({
              from: todayInLondon().subtract({ days: 30 }).toString(),
              to: todayInLondon().toString(),
            });
            setSelected('custom');
          }}
          busy={remote.busy}
          connected={!demo && remote.data !== null}
          accountNumber={!demo ? remote.data?.accountNumber : undefined}
          accountHolderName={!demo ? remote.data?.accountHolderName : undefined}
          holidayRegion={!demo ? remote.data?.holidayRegion : undefined}
        />
        <section className="workspace">
          <div className="section-heading">
            <h2>Session history</h2>
          </div>
          <DateFilters from={from} to={to} selected={selected} onChange={changeRange} />
          {error && (
            <div role="alert" className="notice error">
              {error}
            </div>
          )}
          {remote.busy && <LoadingState onCancel={() => reset()} />}
          {demo && <div className="notice demo">Demo account (sample data).</div>}
          {data && (
            <>
              {!hasHalfHourlyReadings && !homeMiniPendingRange && (demo || !remote.busy) && (
                <div className="notice">
                  <h3>Half-hourly readings are needed</h3>
                  <p>
                    A traditional meter or daily readings cannot measure these sessions. Ask Octopus
                    for a smart meter with half-hourly sharing. If you have one already, its
                    readings may be delayed or missing.
                  </p>
                </div>
              )}
              <SessionHistory
                results={visible}
                totals={sessionTotals(visible)}
                happyHourTokens={demo ? 3 : remote.happyHourTokens}
                happyHourTokensLoading={!demo && remote.happyHourTokensLoading}
                type={type}
                onTypeChange={setType}
              />
              {homeMiniPendingRange && (
                <div className="home-mini-status" role="status" aria-live="polite">
                  <div className="loading-meter" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </div>
                  <span>Checking Octopus Home Mini for recent missing readings…</span>
                </div>
              )}
              <MeterDataNotes
                coverage={coverage}
                warnings={warnings}
                homeMiniPendingRange={homeMiniPendingRange}
              />
              <p className="fine-print">
                Fetched {formatDate(data.fetchedAt)}, {clockTime(data.fetchedAt)}.
                {data.meterSerials && (
                  <>
                    {' '}
                    Import meter: {data.meterSerials.import}.
                    {data.meterSerials.export && <> Export meter: {data.meterSerials.export}.</>}
                  </>
                )}
                {data.holidayRegion && (
                  <>
                    {' '}
                    Holidays: {data.holidayRegion === 'scotland' ? 'Scotland' : 'England & Wales'} (
                    {data.holidayRegionSource}).
                  </>
                )}{' '}
                Use Refresh results to check again.
              </p>
            </>
          )}
          {!data && !remote.busy && (
            <div className="empty">
              <Activity size={28} />
              <h3>No account loaded</h3>
              <p>Enter your details above, or try the demo.</p>
            </div>
          )}
        </section>
        <Methodology />
      </main>
      <footer>
        <span>Created by Rhys Streefland</span>
        <span>Not affiliated with Octopus Energy.</span>
      </footer>
    </div>
  );
}
