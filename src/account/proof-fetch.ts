import {
  PROOF_FETCH_MAX_BYTES,
  PROOF_FETCH_TIMEOUT_MS,
  resolveRegisteredInstallation,
  type RegisteredStoreService,
  type StoreService,
} from './config.ts';

export type StoreProofReceipt = {
  version: 2;
  connection_id: string;
  challenge: string;
  client_id: string;
  service: string;
  site_id: string;
  site_origin: string;
  callback_uri: string;
  code_challenge: string;
  expires_at: number;
};

export type ProofFetchResult =
  | { ok: true; receipt: StoreProofReceipt; transport: 'production-fetch' | 'simulation' }
  | { ok: false; reason: string; transport: 'production-fetch' | 'simulation' };

export type ProofFetchInput = {
  siteOrigin: string;
  connectionId: string;
  clientId: string;
  service: string;
  /** The connection's stored callback; it picks the installation whose proof path is read. */
  callbackUri: string;
  /** Additional/overriding registered installations, checked instead of hosted entries for the same (clientId, service). */
  extraRegistered?: readonly RegisteredStoreService[];
  /** Services whose hosted registry entries are disabled. */
  disableHostedServices?: readonly StoreService[];
};

export type ProofFetchFn = (input: ProofFetchInput) => Promise<ProofFetchResult>;

const PRIVATE_HOSTS = new Set(['localhost', 'localhost.']);
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal'];

function isReservedIpv4(a: number, b: number, c: number, d: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return d < 0 || d > 255;
}

function parseDottedIpv4(value: string): [number, number, number, number] | null {
  const match = value.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  if (parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function parseIpv6Hextets(input: string): number[] | null {
  let raw = input;
  if (raw.startsWith('[') || raw.endsWith(']')) {
    if (!raw.startsWith('[') || !raw.endsWith(']')) return null;
    raw = raw.slice(1, -1);
  }
  if (!raw || raw.includes('%')) return null;

  const doubleColon = raw.split('::');
  if (doubleColon.length > 2) return null;

  const parseGroups = (part: string, allowTrailingIpv4: boolean): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const groups: number[] = [];
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (allowTrailingIpv4 && index === tokens.length - 1 && token.includes('.')) {
        const ipv4 = parseDottedIpv4(token);
        if (!ipv4) return null;
        groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      groups.push(Number.parseInt(token, 16));
    }
    return groups;
  };

  if (doubleColon.length === 1) {
    const groups = parseGroups(doubleColon[0]!, true);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseGroups(doubleColon[0]!, false);
  const tail = parseGroups(doubleColon[1]!, true);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

function isReservedIpv6(hextets: readonly number[]): boolean {
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const embeddedIpv4Reserved = (hi: number, lo: number) =>
    isReservedIpv4(hi >>> 8, hi & 0xff, lo >>> 8, lo & 0xff);

  // Unspecified (::/128), loopback (::1/128), and deprecated IPv4-compatible (::/96)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
  // IPv4-mapped (::ffff:0:0/96)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return embeddedIpv4Reserved(h6, h7);
  }
  // IPv4-translated (::ffff:0:0:0/96)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return embeddedIpv4Reserved(h6, h7);
  }
  // NAT64 well-known prefix (64:ff9b::/96)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return embeddedIpv4Reserved(h6, h7);
  }
  // NAT64 local-use prefix (64:ff9b:1::/48)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) return true;
  // Discard-only (100::/64)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  // Teredo (2001:0::/32), benchmarking (2001:2::/48), documentation (2001:db8::/32)
  if (h0 === 0x2001 && (h1 === 0x0000 || (h1 === 0x0002 && h2 === 0x0000) || h1 === 0x0db8)) return true;
  // 6to4 (2002::/16)
  if (h0 === 0x2002) return embeddedIpv4Reserved(h1, h2);
  // Unique local (fc00::/7), link-local (fe80::/10), deprecated site-local (fec0::/10), multicast (ff00::/8)
  if ((h0 & 0xfe00) === 0xfc00) return true;
  if ((h0 & 0xffc0) === 0xfe80) return true;
  if ((h0 & 0xffc0) === 0xfec0) return true;
  if ((h0 & 0xff00) === 0xff00) return true;
  return false;
}

export function isReservedOrPrivateHostname(hostname: string): boolean {
  const host = hostname.replace(/\.+$/, '').toLowerCase();
  if (!host || PRIVATE_HOSTS.has(host) || host === '0.0.0.0') return true;
  if (PRIVATE_SUFFIXES.some(suffix => host.endsWith(suffix))) return true;
  if (host.includes(':') || host.startsWith('[') || host.endsWith(']')) {
    const hextets = parseIpv6Hextets(host);
    return hextets ? isReservedIpv6(hextets) : true;
  }
  if (!host.includes('.')) return true;
  const ipv4 = parseDottedIpv4(host);
  if (ipv4) return isReservedIpv4(...ipv4);
  // Catch non-canonical IPv4 literals (hex, octal, shortened) if passed directly without URL normalization.
  const labels = host.split('.');
  if (labels.every(label => /^(?:0x[0-9a-f]+|\d+)$/.test(label))) return true;
  return false;
}

export function parseCanonicalSiteOrigin(input: string, options: { allowExactOrigin?: string } = {}): { ok: true; origin: string } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: 'invalid_site_origin' };
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    return { ok: false, reason: 'invalid_site_origin' };
  }
  const reserved = isReservedOrPrivateHostname(url.hostname);
  if (url.protocol === 'http:') {
    // This exception is only for the request-scoped local test entry. It is
    // deliberately narrower than the general private-host policy.
    if (
      options.allowExactOrigin === input &&
      url.hostname === '127.0.0.1' &&
      url.port !== '' &&
      options.allowExactOrigin === `http://127.0.0.1:${url.port}`
    ) {
      return { ok: true, origin: url.origin };
    }
    const host = url.hostname.replace(/\.+$/, '').toLowerCase();
    const isPlainSingleLabel = !host.includes('.') && !host.includes(':') && !PRIVATE_HOSTS.has(host) && !/^(?:0x[0-9a-f]+|\d+)$/.test(host);
    return { ok: false, reason: reserved && !isPlainSingleLabel ? 'loopback_origin_rejected' : 'site_origin_must_be_https' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'invalid_site_origin' };
  if (reserved) return { ok: false, reason: 'private_site_origin' };
  return { ok: true, origin: url.origin };
}

export function proofUrlFor(
  siteOrigin: string,
  connectionId: string,
  clientId: string,
  service: string,
  callbackUri: string,
  extra?: readonly RegisteredStoreService[],
  disableHostedServices?: readonly StoreService[],
): URL {
  const registered = resolveRegisteredInstallation(clientId, service, siteOrigin, callbackUri, { extraRegistered: extra, disableHostedServices });
  if (!registered) throw new Error('unregistered_service');
  const url = new URL(registered.proofPath, `${siteOrigin}/`);
  url.search = '';
  url.hash = '';
  url.searchParams.set('connection_id', connectionId);
  return url;
}

function asReceipt(value: unknown): StoreProofReceipt | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (row.version !== 2) return null;
  const required = ['connection_id', 'challenge', 'client_id', 'service', 'site_id', 'site_origin', 'callback_uri', 'code_challenge'] as const;
  for (const key of required) {
    if (typeof row[key] !== 'string' || !row[key]) return null;
  }
  if (typeof row.expires_at !== 'number' || !Number.isInteger(row.expires_at)) return null;
  return {
    version: 2,
    connection_id: row.connection_id as string,
    challenge: row.challenge as string,
    client_id: row.client_id as string,
    service: row.service as string,
    site_id: row.site_id as string,
    site_origin: row.site_origin as string,
    callback_uri: row.callback_uri as string,
    code_challenge: row.code_challenge as string,
    expires_at: row.expires_at,
  };
}

export async function fetchStoreProofReceipt(input: Parameters<ProofFetchFn>[0]): Promise<ProofFetchResult> {
  const origin = parseCanonicalSiteOrigin(input.siteOrigin);
  if (!origin.ok) return { ok: false, reason: origin.reason, transport: 'production-fetch' };
  const registered = resolveRegisteredInstallation(input.clientId, input.service, origin.origin, input.callbackUri, {
    extraRegistered: input.extraRegistered,
    disableHostedServices: input.disableHostedServices,
  });
  if (!registered) return { ok: false, reason: 'unregistered_service', transport: 'production-fetch' };
  const url = proofUrlFor(origin.origin, input.connectionId, input.clientId, input.service, input.callbackUri, input.extraRegistered, input.disableHostedServices);
  if (url.username || url.password) return { ok: false, reason: 'invalid_proof_url', transport: 'production-fetch' };
  if (url.pathname !== registered.proofPath) return { ok: false, reason: 'invalid_proof_path', transport: 'production-fetch' };
  if ([...url.searchParams.keys()].join(',') !== 'connection_id') {
    return { ok: false, reason: 'invalid_proof_query', transport: 'production-fetch' };
  }
  if (isReservedOrPrivateHostname(url.hostname)) {
    return { ok: false, reason: 'private_proof_destination', transport: 'production-fetch' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROOF_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'GET',
      // Workers reject redirect: 'error'; take redirects manually and refuse them below.
      redirect: 'manual',
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (response.redirected || (response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect') return { ok: false, reason: 'proof_redirect_rejected', transport: 'production-fetch' };
    if (response.status !== 200) return { ok: false, reason: 'proof_unavailable', transport: 'production-fetch' };
    const length = Number(response.headers.get('content-length') ?? '0');
    if (length > PROOF_FETCH_MAX_BYTES) return { ok: false, reason: 'proof_too_large', transport: 'production-fetch' };
    const reader = response.body?.getReader();
    if (!reader) return { ok: false, reason: 'proof_empty', transport: 'production-fetch' };
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > PROOF_FETCH_MAX_BYTES) return { ok: false, reason: 'proof_too_large', transport: 'production-fetch' };
      chunks.push(value);
    }
    const receipt = asReceipt(JSON.parse(new TextDecoder().decode(concat(chunks))));
    if (!receipt) return { ok: false, reason: 'proof_malformed', transport: 'production-fetch' };
    return { ok: true, receipt, transport: 'production-fetch' };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      return { ok: false, reason: 'proof_timeout', transport: 'production-fetch' };
    }
    return { ok: false, reason: 'proof_fetch_blocked', transport: 'production-fetch' };
  } finally {
    clearTimeout(timer);
  }
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function compareProofReceipt(receipt: StoreProofReceipt, expected: StoreProofReceipt): string | null {
  const fields: Array<keyof StoreProofReceipt> = [
    'version', 'connection_id', 'challenge', 'client_id', 'service',
    'site_id', 'site_origin', 'callback_uri', 'code_challenge', 'expires_at',
  ];
  for (const field of fields) {
    if (receipt[field] !== expected[field]) return `proof_mismatch_${field}`;
  }
  return null;
}
