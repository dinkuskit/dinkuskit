import { exportJWK, generateKeyPair, importJWK, SignJWT, type JWK } from 'jose';
import { ACCOUNT_ISSUER, REGISTERED_STORE_SERVICES, TOKEN_TTL_MAX_SECONDS, TOKEN_TTL_SECONDS, type StoreService } from './config.ts';
import type { PassServiceConfig } from './pass-config.ts';
import { persistPublicJwk } from './store.ts';

export async function createEphemeralServiceKeys() {
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
  const kid = `dinkuskit-account-es256-${crypto.randomUUID()}`;
  const publicJwk = { ...await exportJWK(publicKey), kid, alg: 'ES256', use: 'sig' } as JWK;
  const privateJwk = { ...await exportJWK(privateKey), kid, alg: 'ES256' } as JWK;
  return { kid, publicJwk, privateJwk };
}

function signingKeyFields(privateJwk: JWK): { kid: string; publicJwk: JsonWebKey } | null {
  if (
    privateJwk.kty !== 'EC'
    || privateJwk.crv !== 'P-256'
    || typeof privateJwk.d !== 'string'
    || typeof privateJwk.x !== 'string'
    || typeof privateJwk.y !== 'string'
    || typeof privateJwk.kid !== 'string'
    || !privateJwk.d
    || !privateJwk.x
    || !privateJwk.y
    || !privateJwk.kid.trim()
    || privateJwk.kid.length > 200
    || (privateJwk.alg !== undefined && privateJwk.alg !== 'ES256')
    || (privateJwk.use !== undefined && privateJwk.use !== 'sig')
    || (privateJwk.key_ops !== undefined && (!Array.isArray(privateJwk.key_ops) || !privateJwk.key_ops.includes('sign')))
  ) {
    return null;
  }
  return {
    kid: privateJwk.kid,
    publicJwk: {
      kty: privateJwk.kty,
      crv: privateJwk.crv,
      x: privateJwk.x,
      y: privateJwk.y,
      kid: privateJwk.kid,
      alg: 'ES256',
      use: 'sig',
    } as JsonWebKey,
  };
}

/**
 * Validates that a configured signing-key JSON string is a real EC P-256 private JWK
 * usable for ES256 signing, and derives its public JWK and kid.
 */
export async function validateSigningKey(privateJwkJson: string | undefined): Promise<
  | { ok: true; kid: string; publicJwk: JsonWebKey }
  | { ok: false; reason: 'missing' | 'invalid' }
> {
  if (!privateJwkJson || !privateJwkJson.trim()) return { ok: false, reason: 'missing' };
  try {
    const parsed: unknown = JSON.parse(privateJwkJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'invalid' };
    const privateJwk = parsed as JWK;
    const fields = signingKeyFields(privateJwk);
    if (!fields) return { ok: false, reason: 'invalid' };
    const privateKey = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: privateJwk.x, y: privateJwk.y, d: privateJwk.d },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    );
    const publicKey = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: privateJwk.x, y: privateJwk.y },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const probe = new Uint8Array([1]);
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, probe);
    if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, signature, probe)) {
      return { ok: false, reason: 'invalid' };
    }
    await importJWK(privateJwk, 'ES256');
    return { ok: true, kid: fields.kid, publicJwk: fields.publicJwk };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

export async function prepareInventoryAccess(input: {
  subject: string;
  siteId: string;
  privateJwkJson?: string;
  ttlSeconds?: number;
}): Promise<
  | { ok: true; token: string; expiresIn: number; kid: string; publicJwk: JsonWebKey }
  | { ok: false; reason: 'missing' | 'invalid' }
> {
  return prepareServiceAccess({ ...input, service: 'inventory' });
}

export async function prepareServiceAccess(input: {
  subject: string; siteId: string; service: StoreService; privateJwkJson?: string; ttlSeconds?: number; backdateSeconds?: number;
  pass?: PassServiceConfig;
}): Promise<
  | { ok: true; token: string; expiresIn: number; kid: string; publicJwk: JsonWebKey }
  | { ok: false; reason: 'missing' | 'invalid' }
> {
  const registered = REGISTERED_STORE_SERVICES.find(service => service.service === input.service && service.grants);
  if (!registered) return { ok: false, reason: 'invalid' };
  return signServicePass({ ...input, audience: registered.audience, scope: registered.scope });
}

/** Signs a short-lived pass for one store, one audience and one scope. */
export async function signServicePass(input: {
  subject: string; siteId: string; audience: string; scope: string; privateJwkJson?: string; ttlSeconds?: number;
  /** Seconds to date iat back, so a verifier whose clock runs slightly behind never sees it in the future. */
  backdateSeconds?: number;
  /** Extra claims, such as the signed-in person on a Ship sign-in pass; never site_id or scope. */
  claims?: Record<string, string>;
  /** Defaults to the dinkuskit.com issuer. The self-hosted pass service passes its own. */
  pass?: PassServiceConfig;
}): Promise<
  | { ok: true; token: string; expiresIn: number; kid: string; publicJwk: JsonWebKey }
  | { ok: false; reason: 'missing' | 'invalid' }
> {
  if (!input.privateJwkJson) return { ok: false, reason: 'missing' };
  try {
    const privateJwk = JSON.parse(input.privateJwkJson) as JWK;
    const fields = signingKeyFields(privateJwk);
    if (!fields) return { ok: false, reason: 'invalid' };
    const privateKey = await importJWK(privateJwk, 'ES256');
    const ttlSeconds = Math.min(input.ttlSeconds ?? TOKEN_TTL_SECONDS, TOKEN_TTL_MAX_SECONDS);
    const issuedAt = Math.floor(Date.now() / 1000) - (input.backdateSeconds ?? 0);
    const token = await new SignJWT({ ...input.claims, site_id: input.siteId, scope: input.scope })
      .setProtectedHeader({ alg: 'ES256', kid: fields.kid })
      .setIssuer(input.pass?.issuer ?? ACCOUNT_ISSUER)
      .setAudience(input.audience)
      .setSubject(input.subject)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + ttlSeconds)
      .sign(privateKey);
    return {
      ok: true,
      token,
      expiresIn: ttlSeconds,
      kid: fields.kid,
      publicJwk: fields.publicJwk,
    };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

export async function issueInventoryAccess(input: {
  db: D1Database;
  subject: string;
  siteId: string;
  privateJwkJson: string;
  ttlSeconds?: number;
}) {
  const prepared = await prepareInventoryAccess(input);
  if (!prepared.ok) {
    throw new Error(prepared.reason === 'missing' ? 'signing_key_unavailable' : 'invalid_signing_key');
  }
  await persistPublicJwk(input.db, prepared.kid, prepared.publicJwk);
  return {
    token: prepared.token,
    expiresIn: prepared.expiresIn,
    claims: {
      iss: ACCOUNT_ISSUER,
      sub: input.subject,
      aud: 'inventory',
      site_id: input.siteId,
      scope: 'inventory:admin',
    },
  };
}

export { createEphemeralServiceKeys as createLocalTestKeys };
