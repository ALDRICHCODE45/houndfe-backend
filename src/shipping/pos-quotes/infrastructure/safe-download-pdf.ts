/**
 * pos-orders-shipping / T4 verify D1 — bounded download of a provider
 * document URL (Skydropx `label_url`). The URL comes from a provider answer,
 * so it is treated as untrusted:
 *
 *   - `https:` only, default port, no credentials in the URL;
 *   - the host must match the allowlist (exact hostnames or `*.suffix`
 *     patterns, subdomains only); IP literals never match a hostname;
 *   - every resolved address (IPv4 and IPv6) must be public: loopback,
 *     private, CGNAT, link-local (cloud metadata 169.254.169.254), ULA
 *     (fd00:ec2::254), multicast, reserved, unspecified, NAT64 / v4-mapped
 *     forms of those are refused;
 *   - `redirect: 'manual'`: each 3xx target is re-validated (scheme, host,
 *     DNS), at most `maxRedirects` (3) hops;
 *   - one timeout for the whole operation (15 s by default), DNS included;
 *   - `Content-Length` above `maxBytes` (10 MB) is refused before reading;
 *     the streamed body is cut at `maxBytes` too;
 *   - the body must start with `%PDF`.
 *
 * Residual risk (documented): the address check and the connection resolve
 * DNS separately (Node's fetch has no lookup hook without undici), so a DNS
 * rebinding between them is possible in theory; the host allowlist limits
 * it to provider-controlled domains.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { FetchLike } from '../../quotes/infrastructure/skydropx/skydropx-http.client';

export const LABEL_MAX_BYTES = 10 * 1024 * 1024;
export const LABEL_DOWNLOAD_TIMEOUT_MS = 15_000;
export const LABEL_MAX_REDIRECTS = 3;

/**
 * Default `SKYDROPX_LABEL_HOSTS`. ASSUMPTION (to confirm on the first
 * sandbox purchase): Skydropx serves `label_url` from its own domain or from
 * its AWS S3 / CloudFront storage. Override with the env var when the real
 * host differs.
 */
export const DEFAULT_SKYDROPX_LABEL_HOSTS: readonly string[] = [
  'skydropx.com',
  '*.skydropx.com',
  '*.amazonaws.com',
  '*.cloudfront.net',
];

export type SafeDownloadFailure =
  | 'INVALID_URL'
  | 'NOT_HTTPS'
  | 'HOST_NOT_ALLOWED'
  | 'DNS_FAILED'
  | 'BLOCKED_ADDRESS'
  | 'BAD_REDIRECT'
  | 'TOO_MANY_REDIRECTS'
  | 'HTTP_STATUS'
  | 'TOO_LARGE'
  | 'NOT_PDF'
  | 'TIMEOUT';

export class SafeDownloadError extends Error {
  constructor(
    readonly reason: SafeDownloadFailure,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'SafeDownloadError';
  }
}

export type HostLookup = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

export interface SafeDownloadOptions {
  allowedHosts: readonly string[];
  fetch?: FetchLike;
  lookup?: HostLookup;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  accept?: string;
}

const systemLookup: HostLookup = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

// ── allowlist ────────────────────────────────────────────────────────────

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOSTNAME = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`);
const SUFFIX = new RegExp(`^\\*\\.${LABEL}(?:\\.${LABEL})+$`);

/**
 * `SKYDROPX_LABEL_HOSTS` → patterns. Entries are trimmed and lower-cased;
 * invalid ones (schemes, bare `*`, single-label suffixes like `*.com`,
 * spaces) are dropped. Null when nothing valid remains (→ the default).
 */
export function parseHostAllowlist(
  raw: string | null | undefined,
): string[] | null {
  if (!raw) return null;
  const patterns = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => HOSTNAME.test(entry) || SUFFIX.test(entry));
  return patterns.length > 0 ? [...new Set(patterns)] : null;
}

export function hostAllowed(
  hostname: string,
  patterns: readonly string[],
): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (isIP(host) !== 0 || host.startsWith('[')) return false;
  return patterns.some((pattern) =>
    pattern.startsWith('*.')
      ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1
      : host === pattern,
  );
}

// ── addresses ────────────────────────────────────────────────────────────

const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function v4ToInt(address: string): number {
  return (
    address.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0
  );
}

function v4Blocked(address: string): boolean {
  const value = v4ToInt(address);
  return BLOCKED_V4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (value & mask) >>> 0 === (v4ToInt(base) & mask) >>> 0;
  });
}

/** IPv6 text → 8 hextets (embedded dotted IPv4 tail supported). */
function v6Hextets(address: string): number[] | null {
  let text = address.toLowerCase().split('%')[0];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    if (isIP(dotted[1]) !== 4) return null;
    const v = v4ToInt(dotted[1]);
    text = `${text.slice(0, -dotted[1].length)}${(v >>> 16).toString(16)}:${(v & 0xffff).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const parts = [
    ...head,
    ...Array<string>(halves.length === 2 ? fill : 0).fill('0'),
    ...tail,
  ];
  const hextets = parts.map((p) =>
    /^[0-9a-f]{1,4}$/.test(p) ? parseInt(p, 16) : NaN,
  );
  return hextets.some(Number.isNaN) ? null : hextets;
}

function embeddedV4(h: number[], from: number): string {
  return [
    h[from] >> 8,
    h[from] & 0xff,
    h[from + 1] >> 8,
    h[from + 1] & 0xff,
  ].join('.');
}

function v6Blocked(address: string): boolean {
  const h = v6Hextets(address);
  if (!h) return true;
  const zeroUntil = (n: number) => h.slice(0, n).every((x) => x === 0);
  // ::, ::1 and the deprecated IPv4-compatible ::a.b.c.d
  if (zeroUntil(6)) return true;
  // ::ffff:a.b.c.d (v4-mapped) → the IPv4 rules
  if (zeroUntil(5) && h[5] === 0xffff) return v4Blocked(embeddedV4(h, 6));
  // 64:ff9b::/96 NAT64 → the IPv4 rules
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0))
    return v4Blocked(embeddedV4(h, 6));
  // T6 (L19 follow-up 3) — prefixes that tunnel / translate to an IPv4
  // network the server may reach: refused whole (no label host lives there).
  // 64:ff9b:1::/48 local-use NAT64 (RFC 8215): any embedding position.
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 0x0001) return true;
  // 2002::/16 6to4: the embedded IPv4 (hextets 1–2) may be private; a public
  // one is still a relay hop, so the prefix is refused either way.
  if (h[0] === 0x2002) return true;
  // 2001::/32 Teredo (embedded, obfuscated IPv4 server / client).
  if (h[0] === 0x2001 && h[1] === 0x0000) return true;
  if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((h[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // documentation
  if (h[0] === 0x0100 && h.slice(1, 4).every((x) => x === 0)) return true; // discard
  return false;
}

/** True for every address a server-side download must never reach. */
export function isBlockedAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return v4Blocked(address);
  if (kind === 6) return v6Blocked(address);
  return true;
}

// ── download ─────────────────────────────────────────────────────────────

function validateUrl(raw: string, allowedHosts: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SafeDownloadError('INVALID_URL', 'Document URL is not a URL');
  }
  if (url.protocol !== 'https:') {
    throw new SafeDownloadError('NOT_HTTPS', 'Document URL must be https');
  }
  if (url.username || url.password || (url.port && url.port !== '443')) {
    throw new SafeDownloadError(
      'INVALID_URL',
      'Document URL has credentials or a non-default port',
    );
  }
  if (!hostAllowed(url.hostname, allowedHosts)) {
    throw new SafeDownloadError(
      'HOST_NOT_ALLOWED',
      `Document host ${url.hostname} is not allowlisted`,
    );
  }
  return url;
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const fail = () =>
      reject(new SafeDownloadError('TIMEOUT', 'Document download timed out'));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
}

async function assertPublicHost(
  hostname: string,
  lookup: HostLookup,
  signal: AbortSignal,
): Promise<void> {
  let addresses: Array<{ address: string }>;
  try {
    addresses = await Promise.race([lookup(hostname), rejectOnAbort(signal)]);
  } catch (error) {
    if (error instanceof SafeDownloadError) throw error;
    throw new SafeDownloadError('DNS_FAILED', `Cannot resolve ${hostname}`);
  }
  if (!addresses || addresses.length === 0) {
    throw new SafeDownloadError('DNS_FAILED', `No address for ${hostname}`);
  }
  if (addresses.some(({ address }) => isBlockedAddress(address))) {
    throw new SafeDownloadError(
      'BLOCKED_ADDRESS',
      `${hostname} resolves to a non-public address`,
    );
  }
}

async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new SafeDownloadError(
      'TOO_LARGE',
      `Document declares ${declared} bytes (max ${maxBytes})`,
    );
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new SafeDownloadError(
        'TOO_LARGE',
        `Document exceeds ${maxBytes} bytes`,
      );
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export async function safeDownloadPdf(
  rawUrl: string,
  options: SafeDownloadOptions,
): Promise<Buffer> {
  const fetchFile: FetchLike =
    options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const lookup = options.lookup ?? systemLookup;
  const maxBytes = options.maxBytes ?? LABEL_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? LABEL_MAX_REDIRECTS;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? LABEL_DOWNLOAD_TIMEOUT_MS,
  );
  const signal = controller.signal;
  try {
    let url = validateUrl(rawUrl, options.allowedHosts);
    for (let hop = 0; ; hop += 1) {
      await assertPublicHost(url.hostname, lookup, signal);
      let response: Response;
      try {
        response = await fetchFile(url.toString(), {
          method: 'GET',
          headers: { Accept: options.accept ?? 'application/pdf' },
          redirect: 'manual',
          signal,
        });
      } catch (error) {
        if (signal.aborted) {
          throw new SafeDownloadError('TIMEOUT', 'Document download timed out');
        }
        throw error;
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        if (!location) {
          throw new SafeDownloadError(
            'BAD_REDIRECT',
            'Redirect without Location',
            response.status,
          );
        }
        if (hop >= maxRedirects) {
          throw new SafeDownloadError(
            'TOO_MANY_REDIRECTS',
            `More than ${maxRedirects} redirects`,
            response.status,
          );
        }
        let next: string;
        try {
          next = new URL(location, url).toString();
        } catch {
          throw new SafeDownloadError(
            'BAD_REDIRECT',
            'Unreadable redirect target',
            response.status,
          );
        }
        url = validateUrl(next, options.allowedHosts);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new SafeDownloadError(
          'HTTP_STATUS',
          `Document answered ${response.status}`,
          response.status,
        );
      }
      let bytes: Buffer;
      try {
        bytes = await readCapped(response, maxBytes);
      } catch (error) {
        if (signal.aborted && !(error instanceof SafeDownloadError)) {
          throw new SafeDownloadError('TIMEOUT', 'Document download timed out');
        }
        throw error;
      }
      if (bytes.subarray(0, 4).toString('latin1') !== '%PDF') {
        throw new SafeDownloadError(
          'NOT_PDF',
          'Document is not a PDF',
          response.status,
        );
      }
      return bytes;
    }
  } finally {
    clearTimeout(timer);
  }
}
