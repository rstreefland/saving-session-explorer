import { z } from 'zod';
import { withKrakenToken, type KrakenTokenProvider } from './krakenAuth';
import { GRAPHQL, graphql } from './transport';

z.config({ jitless: true });

export async function fetchHappyHourTokens({
  account,
  key,
  signal,
  tokenProvider,
}: {
  account: string;
  key: string;
  signal: AbortSignal;
  tokenProvider?: KrakenTokenProvider;
}): Promise<number> {
  const data = z
    .object({
      savingSessions: z.object({
        account: z.object({ tokenBalance: z.number().int().nonnegative().safe() }),
      }),
    })
    .parse(
      await withKrakenToken({
        key,
        signal,
        tokenProvider,
        run: (token) =>
          graphql(
            GRAPHQL,
            `
              query HappyHourTokens($account: String!) {
                savingSessions {
                  account(accountNumber: $account) {
                    tokenBalance
                  }
                }
              }
            `,
            { account },
            signal,
            token,
          ),
      }),
    );

  return data.savingSessions.account.tokenBalance;
}
