import { z } from 'zod';
z.config({ jitless: true });
export const GRAPHQL = 'https://api.backend.octopus.energy/v1/graphql/';
export const AUTH = 'https://api.oegb-kraken.energy/v1/graphql/';

const GRAPHQL_ERROR_MESSAGE =
  'Octopus could not complete the query. Check credentials and account access; its API may have changed.';

const AUTH_ERROR_CODES = new Set([
  'KT-CT-1124',
  'KT-CT-1135',
  'OE-0101',
  'OE-0102',
  'UNAUTHENTICATED',
  'JWT_EXPIRED',
]);

const graphqlErrorEntrySchema = z.object({
  message: z.string().optional(),
  extensions: z
    .object({
      errorCode: z.string().optional(),
      errorType: z.string().optional(),
      code: z.string().optional(),
    })
    .optional(),
});

const graphqlEnvelopeSchema = z.object({
  data: z.unknown().optional(),
  errors: z.array(z.unknown()).optional(),
});

export class HttpError extends Error {
  readonly status: number;

  constructor({ status, message }: { status: number; message: string }) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export class KrakenAuthError extends Error {
  constructor() {
    super(GRAPHQL_ERROR_MESSAGE);
    this.name = 'KrakenAuthError';
  }
}

export function hasGraphqlAuthError(errors: unknown[]): boolean {
  return errors.some((entry) => {
    const parsed = graphqlErrorEntrySchema.safeParse(entry);
    if (!parsed.success) return false;

    const { extensions, message } = parsed.data;
    if (extensions?.errorType === 'AUTHORIZATION') return true;
    if (extensions?.errorCode && AUTH_ERROR_CODES.has(extensions.errorCode)) return true;
    if (extensions?.code && AUTH_ERROR_CODES.has(extensions.code)) return true;

    return (
      typeof message === 'string' && /signature has expired|invalid jwt|jwt expired/i.test(message)
    );
  });
}

export async function json(url: string, init: RequestInit, signal: AbortSignal): Promise<unknown> {
  let response: Response;

  try {
    response = await fetch(url, { ...init, signal });
  } catch (e) {
    if (signal.aborted) throw e;

    throw new Error(
      'Could not reach Octopus or GOV.UK. Check your connection; browser CORS restrictions may also block access.',
    );
  }

  if (!response.ok)
    throw new HttpError({
      status: response.status,
      message:
        response.status === 401 || response.status === 403
          ? 'Octopus rejected these credentials. Check your API key and account number.'
          : response.status === 429
            ? 'Octopus rate limit reached. Please wait before refreshing.'
            : `Service returned HTTP ${response.status}. Please try again.`,
    });

  return response.json();
}

export async function graphqlEnvelope({
  url,
  query,
  variables,
  signal,
  token,
}: {
  url: string;
  query: string;
  variables: Record<string, unknown>;
  signal: AbortSignal;
  token?: string;
}): Promise<{ data: unknown; errors: unknown[] }> {
  const raw = await json(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: token } : {}) },
      body: JSON.stringify({ query, variables }),
    },
    signal,
  );

  const envelope = graphqlEnvelopeSchema.parse(raw);

  return { data: envelope.data, errors: envelope.errors ?? [] };
}

export async function graphql(
  url: string,
  query: string,
  variables: Record<string, unknown>,
  signal: AbortSignal,
  token?: string,
) {
  const envelope = await graphqlEnvelope({ url, query, variables, signal, token });

  // Never echo upstream error messages: these can contain personal data or credentials.
  if (envelope.errors.length || !envelope.data) {
    if (token && hasGraphqlAuthError(envelope.errors)) throw new KrakenAuthError();

    throw new Error(GRAPHQL_ERROR_MESSAGE);
  }

  return envelope.data;
}
