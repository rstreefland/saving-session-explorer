import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Temporal } from '../domain/time';
import { createKrakenTokenProvider, withKrakenToken } from './krakenAuth';
import { AUTH, HttpError, KrakenAuthError, graphql, hasGraphqlAuthError } from './transport';

const baseInstant = Temporal.Instant.from('2026-11-29T12:00:00Z');

beforeEach(() => {
  vi.spyOn(Temporal.Now, 'instant').mockReturnValue(baseInstant);
});

describe('createKrakenTokenProvider', () => {
  it('caches a token within the TTL and refreshes once expired', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ data: { obtainKrakenToken: { token: 'jwt-1' } } }))
        .mockResolvedValueOnce(Response.json({ data: { obtainKrakenToken: { token: 'jwt-2' } } })),
    );

    const provider = createKrakenTokenProvider({ key: 'secret-key' });
    const signal = new AbortController().signal;

    expect(await provider.getToken(signal)).toEqual({ token: 'jwt-1', fromCache: false });
    expect(await provider.getToken(signal)).toEqual({ token: 'jwt-1', fromCache: true });
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.spyOn(Temporal.Now, 'instant').mockReturnValue(baseInstant.add({ minutes: 5 }));

    expect(await provider.getToken(signal)).toEqual({ token: 'jwt-2', fromCache: false });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent requests and keeps the fetch alive until all waiters abort', async () => {
    let finishFetch: (response: Response) => void = () => {};
    let fetchSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
        fetchSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          finishFetch = resolve;
        });
      }),
    );

    const provider = createKrakenTokenProvider({ key: 'secret-key' });
    const first = new AbortController();
    const second = new AbortController();

    const firstPromise = provider.getToken(first.signal);
    const secondPromise = provider.getToken(second.signal);

    expect(fetch).toHaveBeenCalledTimes(1);

    first.abort(new Error('first cancelled'));
    await expect(firstPromise).rejects.toThrow('first cancelled');
    expect(fetchSignal?.aborted).toBe(false);

    finishFetch(Response.json({ data: { obtainKrakenToken: { token: 'shared-jwt' } } }));
    expect(await secondPromise).toEqual({ token: 'shared-jwt', fromCache: false });
  });

  it('aborts the underlying fetch synchronously when the last waiter aborts and rejects pre-aborted signals', async () => {
    let fetchSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementationOnce((_url: string, init?: RequestInit) => {
          fetchSignal = init?.signal ?? undefined;
          return new Promise(() => {});
        })
        .mockResolvedValueOnce(Response.json({ data: { obtainKrakenToken: { token: 'jwt-ok' } } })),
    );

    const provider = createKrakenTokenProvider({ key: 'secret-key' });

    const preAborted = new AbortController();
    preAborted.abort(new Error('already aborted'));
    await expect(provider.getToken(preAborted.signal)).rejects.toThrow('already aborted');
    expect(fetch).toHaveBeenCalledTimes(0);

    const onlyWaiter = new AbortController();
    const pending = provider.getToken(onlyWaiter.signal);
    onlyWaiter.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
    expect(fetchSignal?.aborted).toBe(true);

    expect(await provider.getToken(new AbortController().signal)).toEqual({
      token: 'jwt-ok',
      fromCache: false,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('aborts in-flight work on clear, ignores late completions, and stays reusable after remount', async () => {
    let finishLate: (response: Response) => void = () => {};
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              finishLate = resolve;
            }),
        )
        .mockResolvedValueOnce(
          Response.json({ data: { obtainKrakenToken: { token: 'fresh-after-clear' } } }),
        ),
    );

    const provider = createKrakenTokenProvider({ key: 'secret-key' });
    const pending = provider.getToken(new AbortController().signal);
    provider.clear();
    finishLate(Response.json({ data: { obtainKrakenToken: { token: 'stale-jwt' } } }));
    await pending.catch(() => {});

    expect(await provider.getToken(new AbortController().signal)).toEqual({
      token: 'fresh-after-clear',
      fromCache: false,
    });
  });
});

describe('withKrakenToken', () => {
  it.each([new HttpError({ status: 401, message: 'Unauthorized' }), new KrakenAuthError()])(
    'retries once when a cached token fails with an auth error',
    async (authError) => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(
            Response.json({ data: { obtainKrakenToken: { token: 'jwt-old' } } }),
          )
          .mockResolvedValueOnce(
            Response.json({ data: { obtainKrakenToken: { token: 'jwt-new' } } }),
          ),
      );

      const provider = createKrakenTokenProvider({ key: 'secret-key' });
      const signal = new AbortController().signal;
      await provider.getToken(signal);

      const run = vi
        .fn<(token: string) => Promise<string>>()
        .mockRejectedValueOnce(authError)
        .mockResolvedValueOnce('ok');

      expect(
        await withKrakenToken({ key: 'secret-key', tokenProvider: provider, signal, run }),
      ).toBe('ok');
      expect(run.mock.calls).toEqual([
        ['jwt-old', { token: 'jwt-old', fromCache: true }],
        ['jwt-new', { token: 'jwt-new', fromCache: false }],
      ]);
    },
  );

  it('does not retry a freshly minted token and invalidates cached tokens on non-auth mutation errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ data: { obtainKrakenToken: { token: 'jwt-1' } } }))
        .mockResolvedValueOnce(Response.json({ data: { obtainKrakenToken: { token: 'jwt-2' } } })),
    );

    const provider = createKrakenTokenProvider({ key: 'secret-key' });
    const signal = new AbortController().signal;

    const freshRun = vi
      .fn<(token: string) => Promise<string>>()
      .mockRejectedValue(new KrakenAuthError());
    await expect(
      withKrakenToken({ key: 'secret-key', tokenProvider: provider, signal, run: freshRun }),
    ).rejects.toThrow('could not complete');
    expect(freshRun).toHaveBeenCalledTimes(1);

    const mutationRun = vi
      .fn<(token: string) => Promise<string>>()
      .mockRejectedValue(new Error('Slot full'));
    await expect(
      withKrakenToken({
        key: 'secret-key',
        tokenProvider: provider,
        signal,
        invalidateOnAnyError: true,
        run: mutationRun,
      }),
    ).rejects.toThrow('Slot full');
    expect(mutationRun).toHaveBeenCalledTimes(1);

    expect(await provider.getToken(signal)).toEqual({ token: 'jwt-2', fromCache: false });
  });
});

describe('GraphQL auth error classification', () => {
  it.each([
    [{ extensions: { errorType: 'AUTHORIZATION' } }, true],
    [{ extensions: { errorType: 'AUTHORIZATION', errorCode: null } }, true],
    [{ extensions: { errorCode: 'KT-CT-1135', code: null } }, true],
    [{ extensions: { code: 'JWT_EXPIRED' } }, true],
    [{ message: 'Signature has expired', extensions: null }, true],
    [{ extensions: { errorCode: 'OE-1305' }, message: 'Event not found' }, false],
  ])('classifies GraphQL error entry %o as auth=%s', (entry, expected) => {
    expect(hasGraphqlAuthError([entry])).toBe(expected);
  });

  it('throws KrakenAuthError from graphql only when a bearer token was sent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          data: null,
          errors: [{ extensions: { errorCode: 'KT-CT-1135' }, message: 'Expired' }],
        }),
      ),
    );

    await expect(
      graphql(AUTH, 'query Test { __typename }', {}, new AbortController().signal, 'jwt-1'),
    ).rejects.toBeInstanceOf(KrakenAuthError);

    const unauthenticatedError = await graphql(
      AUTH,
      'query Test { __typename }',
      {},
      new AbortController().signal,
    ).catch((error: unknown) => error);
    expect(unauthenticatedError).toBeInstanceOf(Error);
    expect(unauthenticatedError).not.toBeInstanceOf(KrakenAuthError);
  });
});
