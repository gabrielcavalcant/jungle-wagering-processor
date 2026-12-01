import { createHash, timingSafeEqual } from 'node:crypto';
import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { ProviderForbiddenError, ProviderUnauthenticatedError } from '../application/errors';
import { PROVIDER_IDENTITY, type ProviderIdentityPort } from '../application/ports';

/**
 * AUTH_MODE=none (default, local development and the challenge demo): no authentication.
 * The production path is OIDC: validate the bearer JWT issued by Keycloak/Zitadel
 * (client-credentials flow, one client per provider) against the IdP's JWKS and return the
 * `provider_id` claim. See ARCHITECTURE.md §Authentication.
 */
@Injectable()
export class NoopProviderIdentity implements ProviderIdentityPort {
  async resolve(): Promise<string | undefined> {
    return undefined;
  }
}

/** Tokens must be long random strings (e.g. `openssl rand -hex 32`). */
export const MIN_TOKEN_LENGTH = 32;

/**
 * Parses PROVIDER_TOKENS ("provider-a=token-a,provider-b=token-b") into providerId → token.
 * Throws on malformed entries or short tokens, so a typo never starts an open API.
 */
export function parseProviderTokens(raw: string | undefined): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const entry of (raw ?? '').split(',').map((e) => e.trim()).filter(Boolean)) {
    const sep = entry.indexOf('=');
    const providerId = entry.slice(0, sep).trim();
    const token = entry.slice(sep + 1).trim();
    if (sep <= 0 || !providerId) throw new Error('PROVIDER_TOKENS entries must look like "provider-id=token"');
    if (token.length < MIN_TOKEN_LENGTH) throw new Error(`PROVIDER_TOKENS: token of ${providerId} must have at least ${MIN_TOKEN_LENGTH} characters`);
    tokens.set(providerId, token);
  }
  return tokens;
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * AUTH_MODE=static-token: each provider sends `Authorization: Bearer <its token>`.
 * A shared secret per provider, simpler than OIDC, for environments without an IdP.
 * Compared through SHA-256 digests in constant time (no timing leak, no length leak).
 */
export class StaticTokenProviderIdentity implements ProviderIdentityPort {
  private readonly digests: { providerId: string; digest: Buffer }[];

  constructor(tokens: Map<string, string>) {
    if (tokens.size === 0) throw new Error('AUTH_MODE=static-token requires PROVIDER_TOKENS');
    this.digests = [...tokens].map(([providerId, token]) => ({ providerId, digest: digest(token) }));
  }

  async resolve(request: { headers: Record<string, string | string[] | undefined> }): Promise<string> {
    const header = request.headers.authorization;
    const value = Array.isArray(header) ? header[0] : header;
    const match = value?.match(/^Bearer\s+(\S+)$/i);
    if (!match) throw new ProviderUnauthenticatedError();
    const presented = digest(match[1]!);
    // Checks every entry (no early exit), so the response time does not tell which provider matched.
    let providerId: string | undefined;
    for (const entry of this.digests) {
      if (timingSafeEqual(entry.digest, presented)) providerId = entry.providerId;
    }
    if (!providerId) throw new ProviderUnauthenticatedError();
    return providerId;
  }
}

export function providerIdentityFor(config: { authMode: string; providerTokens: Map<string, string> }): ProviderIdentityPort {
  switch (config.authMode) {
    case 'none':
      return new NoopProviderIdentity();
    case 'static-token':
      return new StaticTokenProviderIdentity(config.providerTokens);
    default:
      throw new Error(`Unknown AUTH_MODE "${config.authMode}" (use "none" or "static-token")`);
  }
}

/**
 * Binds the authenticated identity to the payload: when the port returns a providerId,
 * a request claiming another provider is refused (403). With the no-op port it lets everything through.
 */
@Injectable()
export class ProviderAuthGuard implements CanActivate {
  constructor(@Inject(PROVIDER_IDENTITY) private readonly identity: ProviderIdentityPort) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{ headers: Record<string, string>; body?: { providerId?: unknown }; params?: { providerId?: string } }>();
    const authenticated = await this.identity.resolve(req);
    if (authenticated === undefined) return true;
    const claimed = String(req.body?.providerId ?? req.params?.providerId ?? authenticated);
    if (claimed !== authenticated) throw new ProviderForbiddenError(authenticated, claimed);
    return true;
  }
}
