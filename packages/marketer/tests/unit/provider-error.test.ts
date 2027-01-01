import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderError, sendWithProvider } from '../../src/lib/email/provider';
import { createMockEnv } from '../helpers';

const brevo = (status: number, code: string, message: string) => new ProviderError(`Brevo API error ${status}: ${JSON.stringify({ code, message })}`, status);

describe('what a refusal is about', () => {
  it.each([
    ['account', brevo(401, 'unauthorized', 'Key not found')],
    ['account', brevo(402, 'not_enough_credits', 'Insufficient credits')],
    ['account', brevo(403, 'permission_denied', 'Your account is suspended')],
    ['account', brevo(429, 'too_many_requests', 'Rate limit exceeded')],
    ['account', brevo(400, 'not_enough_credits', 'Insufficient credits')],
    ['account', brevo(400, 'invalid_parameter', 'Sending has been rejected because the sender you used a@example.com is not valid.')],
    ['account', brevo(400, 'invalid_parameter', 'email is not valid in sender')],
    // Word for word what Brevo answered six times.
    ['address', brevo(400, 'invalid_parameter', 'email is not valid in to')],
    ['address', new ProviderError('SendGrid API error 400: {"errors":[{"message":"Does not contain a valid address.","field":"personalizations.0.to.0.email"}]}', 400)],
    ['email', brevo(400, 'missing_parameter', 'subject is missing')],
    ['email', brevo(400, 'invalid_parameter', 'headers are not valid: too long to send')],
    ['email', brevo(404, 'document_not_found', 'Not found')],
    ['unclear', brevo(500, 'internal', 'Something broke')],
    ['unclear', new ProviderError('Brevo API error 522: error code: 522', 522)],
    ['unclear', new ProviderError('Brevo API error 502: <p>The sender of this page has no credits: permission_denied</p>', 502)],
    ['unclear', new ProviderError('Brevo did not answer: The operation was aborted due to timeout', 0)],
  ] as const)('%s: %s', (about, error) => {
    expect(error.about).toBe(about);
  });
});

describe('sendWithProvider() never passes for sent what did not go', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const send = (overrides: Record<string, unknown>) =>
    sendWithProvider(createMockEnv(overrides as any) as any, 'a@example.com', 'Hello', '<p>Hello</p>', { brandSlug: 'glitr' }).then(() => 'sent', (error) => [error.about, error.status]);

  it.each([
    ['without a key', { EMAIL_API_KEY: undefined }, ['account', 401]],
    ['with a provider it does not know', { EMAIL_PROVIDER: 'pigeon' }, ['account', 401]],
  ])('%s', async (_name, overrides, refused) => {
    vi.stubGlobal('fetch', async () => { throw new Error('should not be called'); });
    expect(await send(overrides)).toEqual(refused);
  });

  it.each(['brevo', 'sendgrid'])('when %s cannot be reached, or refuses', async (EMAIL_PROVIDER) => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed'); });
    expect(await send({ EMAIL_PROVIDER })).toEqual(['unclear', 0]);
    vi.stubGlobal('fetch', async () => new Response('no', { status: 403 }));
    expect(await send({ EMAIL_PROVIDER })).toEqual(['account', 403]);
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 201 }));
    expect(await send({ EMAIL_PROVIDER })).toBe('sent');
  });

  it('gives a provider that hangs a time limit', async () => {
    let limit: unknown;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => { limit = init.signal; return new Response('{}', { status: 201 }); });
    await send({});
    expect(limit).toBeInstanceOf(AbortSignal);
  });
});
