import { expect, it, vi } from 'vitest';
import { fetchHappyHourTokens } from './happyHourTokens';
import { createKrakenTokenProvider } from './krakenAuth';
import { AUTH, GRAPHQL } from './transport';

it.each([0, 1, 1234])(
  'validates a token balance of %s and passes authentication and cancellation',
  async (tokenBalance) => {
    const signal = new AbortController().signal;
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ data: { obtainKrakenToken: { token: 'test-token' } } }),
        )
        .mockResolvedValueOnce(
          Response.json({ data: { savingSessions: { account: { tokenBalance } } } }),
        ),
    );

    expect(await fetchHappyHourTokens({ account: 'A-TEST', key: 'test-key', signal })).toBe(
      tokenBalance,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(AUTH);
    const [url, init] = vi.mocked(fetch).mock.calls[1];
    expect(url).toBe(GRAPHQL);
    expect(init?.signal).toBe(signal);
    expect(init?.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'test-token',
    });
    const request = JSON.parse(String(init?.body));
    expect(request.variables).toEqual({ account: 'A-TEST' });
    expect(request.query).toContain('tokenBalance');
  },
);

it.each([null, undefined, -1, 1.5, '3', true, 9007199254740992])(
  'rejects an invalid token balance: %s',
  async (tokenBalance) => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ data: { obtainKrakenToken: { token: 'test-token' } } }),
        )
        .mockResolvedValueOnce(
          Response.json({ data: { savingSessions: { account: { tokenBalance } } } }),
        ),
    );

    await expect(
      fetchHappyHourTokens({
        account: 'A-TEST',
        key: 'test-key',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
  },
);

it('reuses a shared Kraken token provider across requests', async () => {
  const signal = new AbortController().signal;
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ data: { obtainKrakenToken: { token: 'shared-jwt' } } }),
      )
      .mockResolvedValueOnce(
        Response.json({ data: { savingSessions: { account: { tokenBalance: 4 } } } }),
      )
      .mockResolvedValueOnce(
        Response.json({ data: { savingSessions: { account: { tokenBalance: 2 } } } }),
      ),
  );

  const tokenProvider = createKrakenTokenProvider({ key: 'test-key' });

  expect(
    await fetchHappyHourTokens({ account: 'A-TEST', key: 'test-key', signal, tokenProvider }),
  ).toBe(4);
  expect(
    await fetchHappyHourTokens({ account: 'A-TEST', key: 'test-key', signal, tokenProvider }),
  ).toBe(2);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(vi.mocked(fetch).mock.calls[0][0]).toBe(AUTH);
  expect(vi.mocked(fetch).mock.calls[1][0]).toBe(GRAPHQL);
  expect(vi.mocked(fetch).mock.calls[2][0]).toBe(GRAPHQL);
});
