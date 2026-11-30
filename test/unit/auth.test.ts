import { describe, expect, it } from 'bun:test';
import { ProviderForbiddenError, ProviderUnauthenticatedError } from '../../src/application/errors';
import { NoopProviderIdentity, ProviderAuthGuard, StaticTokenProviderIdentity, parseProviderTokens, providerIdentityFor } from '../../src/http/auth';
import { mapError } from '../../src/http/error-mapping';

const TOKEN_A = 'a'.repeat(32);
const TOKEN_B = 'b'.repeat(40);
const tokens = parseProviderTokens(`provider-a=${TOKEN_A}, provider-b=${TOKEN_B}`);
const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

function guardContext(request: object) {
  return { switchToHttp: () => ({ getRequest: () => request }) } as never;
}

describe('provider authentication', () => {
  it('parses PROVIDER_TOKENS and refuses short or malformed tokens', () => {
    expect([...tokens.keys()]).toEqual(['provider-a', 'provider-b']);
    expect(parseProviderTokens(undefined).size).toBe(0);
    expect(() => parseProviderTokens('provider-a=short')).toThrow();
    expect(() => parseProviderTokens(`=${TOKEN_A}`)).toThrow();
    expect(() => parseProviderTokens(TOKEN_A)).toThrow();
  });

  it('static-token: resolves the provider of a valid bearer token', async () => {
    const identity = new StaticTokenProviderIdentity(tokens);
    expect(await identity.resolve(bearer(TOKEN_A))).toBe('provider-a');
    expect(await identity.resolve(bearer(TOKEN_B))).toBe('provider-b');
  });

  it('static-token: missing, malformed or unknown tokens are 401', async () => {
    const identity = new StaticTokenProviderIdentity(tokens);
    for (const request of [{ headers: {} }, { headers: { authorization: TOKEN_A } }, bearer('c'.repeat(32))]) {
      await expect(identity.resolve(request)).rejects.toBeInstanceOf(ProviderUnauthenticatedError);
    }
    expect(mapError(new ProviderUnauthenticatedError()).status).toBe(401);
  });

  it('static-token without tokens or an unknown mode refuses to start', () => {
    expect(() => providerIdentityFor({ authMode: 'static-token', providerTokens: new Map() })).toThrow();
    expect(() => providerIdentityFor({ authMode: 'typo', providerTokens: tokens })).toThrow();
    expect(providerIdentityFor({ authMode: 'none', providerTokens: new Map() })).toBeInstanceOf(NoopProviderIdentity);
  });

  it('guard: an authenticated provider cannot act for another one (403)', async () => {
    const guard = new ProviderAuthGuard(new StaticTokenProviderIdentity(tokens));
    expect(await guard.canActivate(guardContext({ ...bearer(TOKEN_A), body: { providerId: 'provider-a' } }))).toBe(true);
    await expect(guard.canActivate(guardContext({ ...bearer(TOKEN_A), body: { providerId: 'provider-b' } }))).rejects.toBeInstanceOf(ProviderForbiddenError);
    await expect(guard.canActivate(guardContext({ headers: {}, body: { providerId: 'provider-a' } }))).rejects.toBeInstanceOf(ProviderUnauthenticatedError);
  });
});
