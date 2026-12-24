/** Production issuer is config, never the request Host. */
export const ACCOUNT_ISSUER = 'https://dinkuskit.com/account';
export const ACCOUNT_COOKIE_PREFIX = 'dk-merchant';
export const SIGNUP_ATTEMPT_COOKIE = 'dk-signup-attempt';
export const ACCOUNT_BASE_PATH = '/api/auth';
export const MERCHANT_DB_BINDING = 'MERCHANT_DB';

export const INVENTORY_CLIENT_ID = 'dinkus-inventory-emdash';
export const INVENTORY_SERVICE = 'inventory';
export const INVENTORY_SCOPE = 'inventory:admin';
// Config-managed local installation only; no Registry publisher is assigned yet.
export const INVENTORY_CALLBACK_PATH = '/_emdash/admin/plugins/dinkus-inventory/inventory';
export const INVENTORY_PROOF_PATH = '/_emdash/api/plugins/dinkus-inventory/store-proof';
export const PAYMENTS_CLIENT_ID = 'dinkus-payments-emdash';
export const PAYMENTS_SERVICE = 'payments';
export const PAYMENTS_SCOPE = 'payments:admin';
// EmDash 1.2 Registry ID for the approved publisher DID + package slug.
// This fixed registration is not caller-supplied installation attestation.
export const PAYMENTS_REGISTRY_IDENTITY = {
  publisherDid: 'did:plc:ekk4pjmkh3k3ql2kfoex3qt4',
  slug: 'dinkus-payments',
  installedPluginId: 'r_3brsc2on3bu673rn',
} as const;
export const PAYMENTS_CALLBACK_PATH = '/_emdash/admin/plugins/r_3brsc2on3bu673rn/status';
export const PAYMENTS_PROOF_PATH = '/_emdash/api/plugins/r_3brsc2on3bu673rn/store-proof';
// The beta package (same publisher, slug dinkus-payments-beta) installs under its own
// Registry ID, so it calls back and answers the store check at its own paths.
export const PAYMENTS_BETA_REGISTRY_IDENTITY = {
  publisherDid: 'did:plc:ekk4pjmkh3k3ql2kfoex3qt4',
  slug: 'dinkus-payments-beta',
  installedPluginId: 'r_sffx6l4z6mpqliki',
} as const;
export const PAYMENTS_BETA_CALLBACK_PATH = '/_emdash/admin/plugins/r_sffx6l4z6mpqliki/status';
export const PAYMENTS_BETA_PROOF_PATH = '/_emdash/api/plugins/r_sffx6l4z6mpqliki/store-proof';
export const STORE_CONNECTION_PROTOCOL_VERSION = 2;
/**
 * Commerce and Ship press the same Connect as Payments, but their Connect only hands the
 * plugin its store key (store-connect-flow-081). Each installs under its own Registry ID,
 * stable and beta, so each calls back and answers the store check at its own paths.
 */
export const COMMERCE_CLIENT_ID = 'dinkus-commerce-emdash';
export const COMMERCE_SERVICE = 'commerce';
export const SHIP_CLIENT_ID = 'dinkus-ship-emdash';
export const SHIP_SERVICE = 'ship';
const COMMERCE_REGISTRY_IDS = ['r_gshdrqaldna3r7sn', 'r_fjzjvld3ssb4j63o'] as const;
const SHIP_REGISTRY_IDS = ['r_ehdlg5cxkb3ffqvr', 'r_nhb4yqdnowdmkxyu'] as const;
export type StoreService = 'inventory' | 'payments' | 'commerce' | 'ship';
/** The plugins that get their own store key at Connect (store-connect-per-plugin-key-080). */
export type KeyedPlugin = 'commerce' | 'payments' | 'ship';
export const KEYED_PLUGINS: readonly KeyedPlugin[] = ['commerce', 'payments', 'ship'];
export type RegisteredStoreService = {
  clientId: string;
  service: StoreService;
  /** Exact HTTPS origin this installation is registered for, if any. A match then requires this exact origin, not any caller-supplied site origin. */
  exactOrigin?: string;
  callbackPath: string;
  proofPath: string;
  audience: string;
  scope: string;
  /** The plugin whose store key this Connect hands over, if any. */
  plugin: KeyedPlugin | null;
  /** Whether approving creates the service's grant. Commerce and Ship only get a key. */
  grants: boolean;
  /**
   * Whether this Connect may register a store DinkusKit.com does not know yet. Commerce and
   * Ship each may: the same store check and owner Approve register it
   * (ship-registers-store-20261222). A Connect that does not register needs Commerce
   * connected first (store-connect-flow-081).
   */
  registersStore: boolean;
  /** Whether connecting also turns the service on for the store: Ship (store-connect-ship-on-at-setup-126). */
  turnsOn: boolean;
};
const keyOnly = (clientId: string, service: 'commerce' | 'ship', page: string) => (installedPluginId: string): RegisteredStoreService => ({
  clientId, service, callbackPath: `/_emdash/admin/plugins/${installedPluginId}/${page}`,
  proofPath: `/_emdash/api/plugins/${installedPluginId}/store-proof`, audience: 'dinkuskit', scope: 'store:key', plugin: service,
  grants: false, registersStore: true, turnsOn: service === 'ship',
});
/**
 * One entry per installation a client may connect from. Payments has two, stable and
 * beta, with the same client, audience and scope; so do Commerce and Ship. A connection
 * keeps the callback it started with, and that callback alone picks the proof path its
 * store check reads.
 */
// Payments needs Commerce connected first (store-connect-flow-081).
export const REGISTERED_STORE_SERVICES: readonly RegisteredStoreService[] = [
  { clientId: INVENTORY_CLIENT_ID, service: INVENTORY_SERVICE, callbackPath: INVENTORY_CALLBACK_PATH, proofPath: INVENTORY_PROOF_PATH, audience: 'inventory', scope: INVENTORY_SCOPE, plugin: null, grants: true, registersStore: true, turnsOn: false },
  { clientId: PAYMENTS_CLIENT_ID, service: PAYMENTS_SERVICE, callbackPath: PAYMENTS_CALLBACK_PATH, proofPath: PAYMENTS_PROOF_PATH, audience: 'dinkus-payments', scope: PAYMENTS_SCOPE, plugin: 'payments', grants: true, registersStore: false, turnsOn: false },
  { clientId: PAYMENTS_CLIENT_ID, service: PAYMENTS_SERVICE, callbackPath: PAYMENTS_BETA_CALLBACK_PATH, proofPath: PAYMENTS_BETA_PROOF_PATH, audience: 'dinkus-payments', scope: PAYMENTS_SCOPE, plugin: 'payments', grants: true, registersStore: false, turnsOn: false },
  ...COMMERCE_REGISTRY_IDS.map(keyOnly(COMMERCE_CLIENT_ID, COMMERCE_SERVICE, 'settings')),
  ...SHIP_REGISTRY_IDS.map(keyOnly(SHIP_CLIENT_ID, SHIP_SERVICE, 'shipping')),
];
export function isRegisteredClient(clientId: unknown, service: unknown): boolean {
  return REGISTERED_STORE_SERVICES.some(item => item.clientId === clientId && item.service === service);
}
/** The installation whose exact callback on this origin is `callbackUri`, or null. */
export function registeredInstallation(clientId: unknown, service: unknown, siteOrigin: string, callbackUri: unknown): RegisteredStoreService | null {
  return REGISTERED_STORE_SERVICES.find(item =>
    item.clientId === clientId && item.service === service
    && (item.exactOrigin === undefined || item.exactOrigin === siteOrigin)
    && `${siteOrigin}${item.callbackPath}` === callbackUri) ?? null;
}
export type InstallationLookupOptions = {
  /** Overriding installations. When present for a (clientId, service) pair, hosted entries for that pair are never consulted. */
  extraRegistered?: readonly RegisteredStoreService[];
  /** Services whose hosted registry entries are disabled (e.g. self-hosted pass service disabling hosted Commerce callbacks). */
  disableHostedServices?: readonly StoreService[];
};
/** Resolves an installation without falling through to hosted entries when overridden or disabled. */
export function resolveRegisteredInstallation(
  clientId: unknown,
  service: unknown,
  siteOrigin: string,
  callbackUri: unknown,
  options?: InstallationLookupOptions,
): RegisteredStoreService | null {
  const extra = options?.extraRegistered;
  if (extra && extra.length > 0) {
    const overrides = extra.filter(item => item.clientId === clientId && item.service === service);
    if (overrides.length > 0) {
      return overrides.find(item =>
        (item.exactOrigin === undefined || item.exactOrigin === siteOrigin)
        && `${siteOrigin}${item.callbackPath}` === callbackUri) ?? null;
    }
  }
  if (typeof service === 'string' && options?.disableHostedServices?.includes(service as StoreService)) return null;
  return registeredInstallation(clientId, service, siteOrigin, callbackUri);
}
/**
 * Passes a store key is traded for at /api/store-passes. Payments is on for a store
 * while its Payments Connect grant is active; the owner turns Coupons and Ship on and
 * off on DinkusKit.com. Each service verifies its own audience and scope.
 * The Ship plugin in the store admin trades for `ship:admin` under the store's Ship
 * grant; Ship answers its admin routes only for that scope. It trades for `ship:orders`
 * to send the store's orders itself, with or without Commerce connected.
 */
export type StorePassService = 'payments' | 'coupons' | 'ship';
export const STORE_PASS_SERVICES: readonly { service: StorePassService; scope: string; audience: string }[] = [
  { service: 'payments', scope: 'payments:checkout', audience: 'dinkus-payments' },
  { service: 'coupons', scope: 'coupons:checkout', audience: 'dinkus-coupons' },
  { service: 'ship', scope: 'ship:orders', audience: 'dinkus-ship' },
  { service: 'ship', scope: 'ship:admin', audience: 'dinkus-ship' },
];
/**
 * Commerce reads its checkout settings from DinkusKit.com itself with this pass
 * (store-connect-checkout-settings-083). It needs no grant of its own: the settings
 * answer says when Payments is not connected.
 */
export const COMMERCE_SETTINGS_PASS = { scope: 'commerce:settings', audience: 'dinkuskit' } as const;
export const COMMERCE_SETTINGS_PATH = '/api/commerce-settings';
/**
 * Every plugin reads which business its store is connected to, and which other DinkusKit
 * plugins share it, with this pass (connect-shows-siblings-133). Like the settings pass,
 * it needs no grant: it only names what is connected.
 */
export const STORE_CONNECTION_PASS = { scope: 'store:connection', audience: 'dinkuskit' } as const;
export const STORE_CONNECTION_PATH = '/api/store-connection';
/** Passes for DinkusKit.com itself rather than for a hosted service. */
export const DINKUSKIT_PASSES: readonly { scope: string; audience: string }[] = [COMMERCE_SETTINGS_PASS, STORE_CONNECTION_PASS];
/**
 * Which passes each plugin's own key may be traded for (store-connect-per-plugin-key-080).
 * Read at every trade, never saved with a key, so a change here reaches keys already issued.
 */
export const PLUGIN_KEY_SCOPES: Readonly<Record<KeyedPlugin, readonly string[]>> = {
  commerce: ['payments:checkout', 'ship:orders', COMMERCE_SETTINGS_PASS.scope, STORE_CONNECTION_PASS.scope],
  payments: ['payments:checkout', STORE_CONNECTION_PASS.scope],
  ship: ['ship:admin', 'ship:orders', STORE_CONNECTION_PASS.scope],
};
export const OWNER_ENABLED_SERVICES = ['coupons', 'ship'] as const;
/**
 * The services with an on/off switch on Your stores. Ship has none: it turns on when the
 * Ship plugin connects and off with Disconnect (store-connect-ship-on-at-setup-126).
 */
export const SWITCHED_SERVICES: readonly OwnerEnabledService[] = ['coupons'];
export type OwnerEnabledService = (typeof OWNER_ENABLED_SERVICES)[number];
/**
 * Services an owner never turns on here. Coupons is its own EmDash plugin inside the store,
 * which answers Commerce through the store with no DinkusKit.com pass
 * (website-coupons-in-store-20261124), so the page offers no switch and refuses one.
 */
export const IN_STORE_SERVICES: readonly OwnerEnabledService[] = ['coupons'];
/** A store key is this prefix and 32 random bytes in base64url; only its SHA-256 is kept. */
export const STORE_KEY_PREFIX = 'dk_store_';
/** Hosted service addresses Commerce is published with; the checkout settings name them. */
export const PAYMENTS_ORIGIN = 'https://payments.dinkuskit.com';
export const COUPONS_ORIGIN = 'https://coupons.dinkuskit.com';
export const SHIP_ORIGIN = 'https://ship.dinkuskit.com';
/**
 * Sign in with DinkusKit.com for Ship's label page. DinkusKit.com only ever sends the
 * browser back to this one address; nothing in the request can change it.
 */
export const SHIP_SIGN_IN_CALLBACK = `${SHIP_ORIGIN}/auth/callback`;
export const SHIP_LABELS_SCOPE = 'ship:labels';
export const SHIP_AUDIENCE = 'dinkus-ship';
export const SHIP_SIGN_IN_CODE_SECONDS = 60;
/** Better Auth's sign-in length and how often use extends it; set here so a Ship refresh extends it the same way. */
export const SESSION_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60;
export const SESSION_UPDATE_AGE_SECONDS = 24 * 60 * 60;
/**
 * How long an emailed sign-up, sign-in or recovery link works. A sign-up's saved details and their
 * cookie last as long, so a link that arrives late can still finish it. Use whole minutes: the email
 * and the check-your-email page say how many.
 */
export const EMAIL_LINK_EXPIRES_IN_SECONDS = 15 * 60;
/** Commerce trades once per request that needs a service, including a shopper's payment status checks. */
export const STORE_PASS_LIMIT_PER_MINUTE = 1200;
export const CONNECTION_MAX_LIFETIME_MS = 600_000;
export const TOKEN_TTL_SECONDS = 300;
export const TOKEN_TTL_MAX_SECONDS = 600;
export const PROOF_FETCH_TIMEOUT_MS = 3_000;
export const PROOF_FETCH_MAX_BYTES = 8_192;
export const CURRENT_MERCHANT_SCHEMA_VERSION = 16;

export const PUBLIC_ACCOUNT_PATHS = [
  '/account/signup',
  '/account/sign-in',
  '/account/recover',
  '/account/check-email',
];

export function isPublicAccountPath(pathname: string): boolean {
  return PUBLIC_ACCOUNT_PATHS.includes(pathname);
}

export function isProtectedAccountPath(pathname: string): boolean {
  if (!pathname.startsWith('/account')) return false;
  if (pathname === '/account/.well-known/jwks.json') return false;
  if (isPublicAccountPath(pathname)) return false;
  return true;
}

/** What an account form shows above its fields. Better Auth returns a link that ran out or was already used as INVALID_TOKEN. */
export function accountFormError(error: string | null, invalid: string): string | null {
  if (error === 'INVALID_TOKEN') return 'That link ran out or was already used. Enter your email to get a new one.';
  return error ? invalid : null;
}

export function safeAccountPath(candidate: string | null | undefined, fallback = '/account'): string {
  if (!candidate || typeof candidate !== 'string') return fallback;
  if (!candidate.startsWith('/')) return fallback;
  if (candidate.startsWith('//')) return fallback;
  if (candidate.includes('://')) return fallback;
  if (candidate.includes('\\')) return fallback;
  if (candidate.includes('\0') || candidate.includes('\r') || candidate.includes('\n')) return fallback;

  try {
    const url = new URL(candidate, 'http://localhost');
    if (url.origin !== 'http://localhost') return fallback;
    if (url.pathname !== '/account' && !url.pathname.startsWith('/account/')) return fallback;

    const decodedPath = decodeURIComponent(url.pathname).toLowerCase();
    if (decodedPath.includes('_emdash')) return fallback;

    if (url.pathname === '/account/connect') {
      const keys = Array.from(url.searchParams.keys());
      if (keys.length !== 1 || keys[0] !== 'connection_id') return fallback;
      const allValues = url.searchParams.getAll('connection_id');
      if (allValues.length !== 1) return fallback;
      const connId = allValues[0];
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(connId)) return fallback;
      return `/account/connect?connection_id=${encodeURIComponent(connId)}`;
    }

    if (url.pathname === '/account/ship-sign-in') {
      const request = shipSignInRequest(url.searchParams);
      return request.ok ? shipSignInPath(request) : fallback;
    }

    if (url.search) return fallback;
    return url.pathname;
  } catch {
    return fallback;
  }
}

export type ShipSignInRequest = { siteId: string; state: string; codeChallenge: string };
const SHIP_SIGN_IN_KEYS = 'code_challenge,code_challenge_method,site_id,state';
const SHIP_STATE_PATTERN = /^[A-Za-z0-9._~-]{32,256}$/;

/**
 * Reads Ship's sign-in request: exactly site_id, state, code_challenge and
 * code_challenge_method=S256, each once. A usable state alone lets DinkusKit.com send
 * an error back to Ship; without one it shows its own error page.
 */
export function shipSignInRequest(params: URLSearchParams):
  | ({ ok: true } & ShipSignInRequest)
  | { ok: false; state: string | null } {
  const states = params.getAll('state');
  const state = states.length === 1 && SHIP_STATE_PATTERN.test(states[0]) ? states[0] : null;
  const keys = [...params.keys()];
  if (keys.length !== 4 || [...keys].sort().join(',') !== SHIP_SIGN_IN_KEYS || !state) return { ok: false, state };
  const siteId = params.get('site_id') ?? '';
  const codeChallenge = params.get('code_challenge') ?? '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(siteId) || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge) || params.get('code_challenge_method') !== 'S256') {
    return { ok: false, state };
  }
  return { ok: true, siteId, state, codeChallenge };
}

export function shipSignInPath(request: ShipSignInRequest): string {
  const query = new URLSearchParams({ site_id: request.siteId, state: request.state, code_challenge: request.codeChallenge, code_challenge_method: 'S256' });
  return `/account/ship-sign-in?${query.toString()}`;
}

export type MerchantMailIntent = 'signup' | 'signin' | 'recovery';

export type MerchantEnv = {
  SHIP_SANDBOX_REGISTRATION?: { siteId: string; generation: string };
  MERCHANT_DB: D1Database;
  MERCHANT_AUTH_SECRET: string;
  MERCHANT_BASE_URL: string;
  EMAIL?: MerchantEmailBinding;
  MERCHANT_JWT_PRIVATE_JWK?: string;
};

export type MerchantEmailBinding = {
  send: (message: {
    to: string | string[];
    from: { email: string; name?: string } | string;
    subject: string;
    text?: string;
    html?: string;
    replyTo?: string;
  }) => Promise<{ messageId?: string }>;
};

export class MerchantUnavailableError extends Error {
  readonly status = 503;
  constructor(message = 'merchant_unavailable') {
    super(message);
    this.name = 'MerchantUnavailableError';
  }
}

const SETUP_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Accounts are being set up | DinkusKit</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:3rem 1rem;color:#15171c;background:#f7f6f3}main{max-width:32rem;margin:0 auto}a{color:#7e22ce}</style></head><body><main><p><a href="/">DinkusKit</a></p><h1>Accounts are being set up</h1><p>Sign-up and sign-in on DinkusKit.com are not switched on yet. Please try again soon.</p></main></body></html>`;

/** Browsers get a plain page; API and service callers keep the JSON error. */
function wantsPage(request?: Request): boolean {
  if (!request || (request.method !== 'GET' && request.method !== 'HEAD')) return false;
  return (request.headers.get('accept') ?? '').includes('text/html');
}

export function unavailableResponse(reason = 'merchant_unavailable', request?: Request): Response {
  if (reason === 'merchant_unavailable' && wantsPage(request)) {
    return new Response(SETUP_PAGE, {
      status: 503,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store', 'retry-after': '3600' },
    });
  }
  return new Response(JSON.stringify({ error: reason }), {
    status: 503,
    headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' },
  });
}

export function seeOther(path: string): Response {
  return new Response(null, {
    status: 303,
    headers: { location: path, 'cache-control': 'private, no-store' },
  });
}
