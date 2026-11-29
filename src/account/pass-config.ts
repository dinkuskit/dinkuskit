import { ACCOUNT_ISSUER, COMMERCE_CLIENT_ID, COMMERCE_SERVICE, COUPONS_ORIGIN, PAYMENTS_ORIGIN, SHIP_ORIGIN, type RegisteredStoreService } from './config.ts';
import { parseCanonicalSiteOrigin } from './proof-fetch.ts';
import { readShipSandboxRegistration, type ShipSandboxRegistration } from './ship-recipient.ts';

/**
 * Addresses a pass carries and a checkout-settings document names.
 * dinkuskit.com keeps HOSTED_PASS_CONFIG. A self-hosted worker supplies its own.
 */
export type PassServiceConfig = {
  issuer: string;
  paymentsOrigin: string;
  couponsOrigin: string;
  shipOrigin: string;
};

export const HOSTED_PASS_CONFIG: PassServiceConfig = {
  issuer: ACCOUNT_ISSUER,
  paymentsOrigin: PAYMENTS_ORIGIN,
  couponsOrigin: COUPONS_ORIGIN,
  shipOrigin: SHIP_ORIGIN,
};

export type PassServiceEnv = {
  MERCHANT_DB?: D1Database;
  MERCHANT_JWT_PRIVATE_JWK?: string;
  PASS_ISSUER?: string;
  PASS_BASE_URL?: string;
  PAYMENTS_ORIGIN?: string;
  SHIP_ORIGIN?: string;
  COUPONS_ORIGIN?: string;
  PASS_OWNER_TOKEN?: string;
  PASS_OWNER_EMAIL?: string;
  SHIP_SANDBOX_REGISTRATION?: string;
  /** Exact HTTPS callback of the Commerce (self-hosted) listing. Empty keeps only the hosted Commerce IDs. */
  SELF_HOSTED_COMMERCE_CALLBACK?: string;
};

export type PassServiceRuntime = {
  db: D1Database;
  config: PassServiceConfig;
  baseUrl: string;
  ownerToken: string;
  ownerEmail: string;
  privateJwk: string;
  registration?: ShipSandboxRegistration;
  /** Additional registered installations for the self-hosted Commerce listing, from explicit env. */
  extraRegistered: readonly RegisteredStoreService[];
};

/** JWKS URL path for an issuer: `{issuer}/.well-known/jwks.json`. */
export function passJwksPath(issuer: string): string {
  const url = new URL(issuer);
  const base = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '');
  return `${base}/.well-known/jwks.json`;
}

function publicHttps(value: string, kind: 'origin' | 'issuer'): string | null {
  if (value.length > 200) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  const path = url.pathname.replace(/\/$/, '');
  if (kind === 'origin') return path === '' ? url.origin : null;
  if (path !== '' && !/^\/[A-Za-z0-9/_-]+$/.test(path)) return null;
  return path === '' ? url.origin : `${url.origin}${path}`;
}

function ownerEmail(value: string | undefined): string | null {
  if (!value || value.length > 200 || !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(value)) return null;
  return value;
}

function ownerToken(value: string | undefined): string | null {
  if (!value || value.length < 16 || value.length > 200 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  return value;
}

/**
 * Parses the explicit self-hosted Commerce callback: one exact HTTPS URL,
 * never a wildcard. Returns a registered installation for
 * `dinkus-commerce-emdash` / `commerce` whose callback and proof paths
 * come from that URL, or null when it is malformed.
 */
export function selfHostedCommerceRegistration(value: string | undefined): RegisteredStoreService | null | undefined {
  if (value === undefined || value === '') return undefined;
  if (value.length > 200) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  if (!/^\/_emdash\/admin\/plugins\/[A-Za-z0-9_-]{1,128}\/settings$/.test(url.pathname)) return null;
  const originCheck = parseCanonicalSiteOrigin(url.origin);
  if (!originCheck.ok) return null;
  const pluginId = url.pathname.split('/')[3];
  if (!pluginId || !/^[A-Za-z0-9_-]{1,128}$/.test(pluginId)) return null;
  return {
    clientId: COMMERCE_CLIENT_ID,
    service: COMMERCE_SERVICE,
    exactOrigin: url.origin,
    callbackPath: url.pathname,
    proofPath: `/_emdash/api/plugins/${pluginId}/store-proof`,
    audience: 'dinkuskit',
    scope: 'store:key',
    plugin: 'commerce',
    grants: false,
    registersStore: true,
    turnsOn: false,
  };
}

/** Reads the worker bindings. Missing or malformed config fails closed. */
export function readPassServiceRuntime(env: PassServiceEnv): PassServiceRuntime | null {
  if (!env.MERCHANT_DB) return null;
  const issuer = env.PASS_ISSUER ? publicHttps(env.PASS_ISSUER, 'issuer') : null;
  const paymentsOrigin = env.PAYMENTS_ORIGIN ? publicHttps(env.PAYMENTS_ORIGIN, 'origin') : null;
  const couponsOrigin = env.COUPONS_ORIGIN ? publicHttps(env.COUPONS_ORIGIN, 'origin') : null;
  const shipOrigin = env.SHIP_ORIGIN ? publicHttps(env.SHIP_ORIGIN, 'origin') : null;
  const email = ownerEmail(env.PASS_OWNER_EMAIL);
  const token = ownerToken(env.PASS_OWNER_TOKEN);
  const privateJwk = typeof env.MERCHANT_JWT_PRIVATE_JWK === 'string' ? env.MERCHANT_JWT_PRIVATE_JWK.trim() : '';
  if (!issuer || !paymentsOrigin || !couponsOrigin || !shipOrigin || !email || !token || !privateJwk.startsWith('{') || privateJwk.length > 8192) return null;
  let baseUrl = new URL(issuer).origin;
  if (env.PASS_BASE_URL !== undefined && env.PASS_BASE_URL !== '') {
    const parsed = publicHttps(env.PASS_BASE_URL, 'origin');
    if (!parsed) return null;
    baseUrl = parsed;
  }
  let registration: ShipSandboxRegistration | undefined;
  try { registration = readShipSandboxRegistration(env.SHIP_SANDBOX_REGISTRATION); }
  catch { return null; }
  const selfHosted = selfHostedCommerceRegistration(env.SELF_HOSTED_COMMERCE_CALLBACK);
  if (selfHosted === null) return null;
  const extraRegistered: readonly RegisteredStoreService[] = selfHosted ? [selfHosted] : [];
  return {
    db: env.MERCHANT_DB,
    config: { issuer, paymentsOrigin, couponsOrigin, shipOrigin },
    baseUrl, ownerToken: token, ownerEmail: email, privateJwk, registration,
    extraRegistered,
  };
}
