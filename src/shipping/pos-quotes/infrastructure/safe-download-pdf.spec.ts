/**
 * pos-orders-shipping / T4 verify D1 — `safeDownloadPdf`: the bounded,
 * allowlisted download of a provider document URL (Skydropx `label_url`).
 * DNS and fetch are mocks: no network.
 */
import {
  DEFAULT_SKYDROPX_LABEL_HOSTS,
  hostAllowed,
  isBlockedAddress,
  LABEL_MAX_BYTES,
  parseHostAllowlist,
  safeDownloadPdf,
  SafeDownloadError,
  type HostLookup,
} from './safe-download-pdf';

const PDF = Buffer.from('%PDF-1.7 label');
const PUBLIC_V4 = [{ address: '52.216.0.10', family: 4 }];

function pdfResponse(
  body: BodyInit | null = PDF,
  init: ResponseInit = { status: 200 },
): Response {
  return new Response(body, init);
}

function setup(
  options: {
    fetch?: (url: string, init: RequestInit) => Promise<Response>;
    lookup?: HostLookup;
    allowedHosts?: string[];
    maxBytes?: number;
  } = {},
) {
  const fetch = jest.fn(
    options.fetch ?? (() => Promise.resolve(pdfResponse())),
  );
  const lookup = jest.fn(options.lookup ?? (() => Promise.resolve(PUBLIC_V4)));
  const download = (url: string) =>
    safeDownloadPdf(url, {
      allowedHosts: options.allowedHosts ?? [
        'labels.skydropx.com',
        '*.s3.amazonaws.com',
      ],
      fetch,
      lookup,
      timeoutMs: 1000,
      ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}),
    });
  return { fetch, lookup, download };
}

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(SafeDownloadError);
  return (error as SafeDownloadError).reason;
}

describe('safeDownloadPdf', () => {
  it('downloads an allowlisted https PDF with redirect: manual and a bounded signal', async () => {
    const { fetch, lookup, download } = setup();
    const bytes = await download('https://labels.skydropx.com/l/1.pdf');
    expect(bytes.equals(PDF)).toBe(true);
    expect(lookup).toHaveBeenCalledWith('labels.skydropx.com');
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://labels.skydropx.com/l/1.pdf');
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.method).toBe('GET');
  });

  it('matches *.suffix patterns on subdomains only', async () => {
    const { download } = setup();
    await expect(
      download('https://bucket.s3.amazonaws.com/x.pdf'),
    ).resolves.toBeInstanceOf(Buffer);
  });

  it.each([
    ['http (not https)', 'http://labels.skydropx.com/l.pdf', 'NOT_HTTPS'],
    ['file scheme', 'file:///etc/passwd', 'NOT_HTTPS'],
    ['garbage', 'not a url', 'INVALID_URL'],
    [
      'credentials in the URL',
      'https://u:p@labels.skydropx.com/l.pdf',
      'INVALID_URL',
    ],
    [
      'non-default port',
      'https://labels.skydropx.com:8443/l.pdf',
      'INVALID_URL',
    ],
    [
      'host not allowlisted',
      'https://evil.example.com/l.pdf',
      'HOST_NOT_ALLOWED',
    ],
    [
      'suffix lookalike',
      'https://evils3.amazonaws.com.evil.test/l.pdf',
      'HOST_NOT_ALLOWED',
    ],
    [
      'IP literal',
      'https://169.254.169.254/latest/meta-data',
      'HOST_NOT_ALLOWED',
    ],
  ])('%s → %s, no DNS and no fetch', async (_name, url, reason) => {
    const { fetch, lookup, download } = setup();
    expect(await reasonOf(download(url))).toBe(reason);
    expect(fetch).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([
    ['loopback v4', '127.0.0.1', 4],
    ['private 10/8', '10.1.2.3', 4],
    ['private 172.16/12', '172.20.0.5', 4],
    ['private 192.168/16', '192.168.1.1', 4],
    ['link-local / metadata', '169.254.169.254', 4],
    ['CGNAT', '100.64.0.1', 4],
    ['unspecified', '0.0.0.0', 4],
    ['loopback v6', '::1', 6],
    ['ULA (incl. AWS IMDS v6)', 'fd00:ec2::254', 6],
    ['link-local v6', 'fe80::1', 6],
    ['v4-mapped loopback', '::ffff:127.0.0.1', 6],
    ['v4-mapped hex form', '::ffff:a9fe:a9fe', 6],
  ])(
    'DNS answer %s (%s) → BLOCKED_ADDRESS, no fetch',
    async (_n, address, family) => {
      const { fetch, download } = setup({
        lookup: () => Promise.resolve([...PUBLIC_V4, { address, family }]),
      });
      expect(
        await reasonOf(download('https://labels.skydropx.com/l.pdf')),
      ).toBe('BLOCKED_ADDRESS');
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('DNS failure or empty answer → DNS_FAILED', async () => {
    const failing = setup({
      lookup: () => Promise.reject(new Error('ENOTFOUND')),
    });
    expect(
      await reasonOf(failing.download('https://labels.skydropx.com/l.pdf')),
    ).toBe('DNS_FAILED');
    const empty = setup({ lookup: () => Promise.resolve([]) });
    expect(
      await reasonOf(empty.download('https://labels.skydropx.com/l.pdf')),
    ).toBe('DNS_FAILED');
  });

  it('follows up to 3 redirects, re-validating each target', async () => {
    let n = 0;
    const { fetch, lookup, download } = setup({
      fetch: () => {
        n += 1;
        return Promise.resolve(
          n <= 3
            ? new Response(null, {
                status: 302,
                headers: { Location: `https://b${n}.s3.amazonaws.com/l.pdf` },
              })
            : pdfResponse(),
        );
      },
    });
    const bytes = await download('https://labels.skydropx.com/l.pdf');
    expect(bytes.equals(PDF)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(lookup.mock.calls.map((c) => c[0])).toEqual([
      'labels.skydropx.com',
      'b1.s3.amazonaws.com',
      'b2.s3.amazonaws.com',
      'b3.s3.amazonaws.com',
    ]);
  });

  it('a 4th redirect → TOO_MANY_REDIRECTS', async () => {
    const { fetch, download } = setup({
      fetch: () =>
        Promise.resolve(
          new Response(null, {
            status: 301,
            headers: { Location: 'https://labels.skydropx.com/again.pdf' },
          }),
        ),
    });
    expect(await reasonOf(download('https://labels.skydropx.com/l.pdf'))).toBe(
      'TOO_MANY_REDIRECTS',
    );
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it.each([
    [
      'to a non-allowlisted host',
      'https://evil.example.com/x',
      'HOST_NOT_ALLOWED',
    ],
    ['to http', 'http://labels.skydropx.com/x', 'NOT_HTTPS'],
    ['relative, resolved against the current URL', '/other.pdf', null],
  ])('redirect %s', async (_name, location, reason) => {
    let n = 0;
    const { fetch, download } = setup({
      fetch: () => {
        n += 1;
        return Promise.resolve(
          n === 1
            ? new Response(null, {
                status: 307,
                headers: { Location: location },
              })
            : pdfResponse(),
        );
      },
    });
    const result = download('https://labels.skydropx.com/l.pdf');
    if (reason) {
      expect(await reasonOf(result)).toBe(reason);
      expect(fetch).toHaveBeenCalledTimes(1);
    } else {
      await expect(result).resolves.toBeInstanceOf(Buffer);
      expect(fetch.mock.calls[1][0]).toBe(
        'https://labels.skydropx.com/other.pdf',
      );
    }
  });

  it('redirect to a host resolving to a private address → BLOCKED_ADDRESS', async () => {
    let n = 0;
    const { fetch, download } = setup({
      lookup: (host) =>
        Promise.resolve(
          host === 'internal.s3.amazonaws.com'
            ? [{ address: '10.0.0.7', family: 4 }]
            : PUBLIC_V4,
        ),
      fetch: () => {
        n += 1;
        return Promise.resolve(
          n === 1
            ? new Response(null, {
                status: 302,
                headers: { Location: 'https://internal.s3.amazonaws.com/x' },
              })
            : pdfResponse(),
        );
      },
    });
    expect(await reasonOf(download('https://labels.skydropx.com/l.pdf'))).toBe(
      'BLOCKED_ADDRESS',
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('3xx without Location → BAD_REDIRECT', async () => {
    const { download } = setup({
      fetch: () => Promise.resolve(new Response(null, { status: 302 })),
    });
    expect(await reasonOf(download('https://labels.skydropx.com/l.pdf'))).toBe(
      'BAD_REDIRECT',
    );
  });

  it('non-2xx → HTTP_STATUS with the status', async () => {
    const { download } = setup({
      fetch: () => Promise.resolve(new Response('nope', { status: 404 })),
    });
    const error = (await download('https://labels.skydropx.com/l.pdf').catch(
      (e: unknown) => e,
    )) as SafeDownloadError;
    expect(error.reason).toBe('HTTP_STATUS');
    expect(error.status).toBe(404);
  });

  it('Content-Length above the cap → TOO_LARGE before reading the body', async () => {
    const cancel = jest.fn();
    const body = new ReadableStream({
      pull: () => undefined,
      cancel,
    });
    const { download } = setup({
      fetch: () =>
        Promise.resolve(
          new Response(body, {
            status: 200,
            headers: { 'Content-Length': String(LABEL_MAX_BYTES + 1) },
          }),
        ),
    });
    expect(await reasonOf(download('https://labels.skydropx.com/l.pdf'))).toBe(
      'TOO_LARGE',
    );
    expect(cancel).toHaveBeenCalled();
  });

  it('a body streaming past the cap (no Content-Length) → TOO_LARGE, reading stops', async () => {
    let pulls = 0;
    const chunk = new Uint8Array(400);
    chunk.set(Buffer.from('%PDF'));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
      },
    });
    const { download } = setup({
      maxBytes: 1000,
      fetch: () => Promise.resolve(new Response(body, { status: 200 })),
    });
    expect(await reasonOf(download('https://labels.skydropx.com/l.pdf'))).toBe(
      'TOO_LARGE',
    );
    expect(pulls).toBeLessThan(10);
  });

  it('a body that is not a PDF → NOT_PDF', async () => {
    const { download } = setup({
      fetch: () => Promise.resolve(pdfResponse('<html>login</html>')),
    });
    expect(await reasonOf(download('https://labels.skydropx.com/l.pdf'))).toBe(
      'NOT_PDF',
    );
  });

  it('times out (15 s default bound, here 1 s) → the fetch is aborted', async () => {
    jest.useFakeTimers();
    try {
      const { download } = setup({
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal!.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'TimeoutError')),
            );
          }),
      });
      const settled = download('https://labels.skydropx.com/l.pdf').then(
        () => null,
        (e: unknown) => e,
      );
      await jest.advanceTimersByTimeAsync(1001);
      const error = await settled;
      expect(error).toBeInstanceOf(SafeDownloadError);
      expect((error as SafeDownloadError).reason).toBe('TIMEOUT');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('host allowlist', () => {
  it('parses SKYDROPX_LABEL_HOSTS (comma-separated, trimmed, lower-cased); invalid or empty → null', () => {
    expect(
      parseHostAllowlist(' Labels.Skydropx.com , *.cloudfront.net ,'),
    ).toEqual(['labels.skydropx.com', '*.cloudfront.net']);
    expect(parseHostAllowlist('')).toBeNull();
    expect(parseHostAllowlist(undefined)).toBeNull();
    expect(parseHostAllowlist('https://x.com, *, *.com, a b')).toBeNull();
  });

  it('exact hosts and *.suffix (subdomains only)', () => {
    expect(hostAllowed('skydropx.com', ['skydropx.com'])).toBe(true);
    expect(hostAllowed('a.skydropx.com', ['skydropx.com'])).toBe(false);
    expect(hostAllowed('a.skydropx.com', ['*.skydropx.com'])).toBe(true);
    expect(hostAllowed('skydropx.com', ['*.skydropx.com'])).toBe(false);
    expect(hostAllowed('evilskydropx.com', ['*.skydropx.com'])).toBe(false);
    expect(hostAllowed('A.SKYDROPX.COM.', ['*.skydropx.com'])).toBe(true);
  });

  it('the default covers Skydropx and its S3 / CloudFront storage', () => {
    for (const host of [
      'skydropx.com',
      'pro.skydropx.com',
      'skydropx-labels.s3.amazonaws.com',
      'bucket.s3.us-east-1.amazonaws.com',
      'd1234.cloudfront.net',
    ]) {
      expect(hostAllowed(host, DEFAULT_SKYDROPX_LABEL_HOSTS)).toBe(true);
    }
    expect(hostAllowed('evil.example.com', DEFAULT_SKYDROPX_LABEL_HOSTS)).toBe(
      false,
    );
  });
});

describe('isBlockedAddress', () => {
  it.each(['8.8.8.8', '52.216.0.10', '2606:4700::1111', '::ffff:8.8.8.8'])(
    '%s is public',
    (address) => {
      expect(isBlockedAddress(address)).toBe(false);
    },
  );

  it.each([
    '224.0.0.1',
    '255.255.255.255',
    '198.18.0.1',
    'ff02::1',
    '::',
    'fc00::1',
    '64:ff9b::7f00:1',
    'not-an-ip',
  ])('%s is blocked', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  // T6 (L19 follow-up 3) — translation / tunnel prefixes that can reach an
  // internal IPv4 network: blocked whatever the embedded address.
  it.each([
    // 64:ff9b:1::/48 local-use NAT64 (RFC 8215), public or private tail
    '64:ff9b:1::808:808',
    '64:ff9b:1:ffff::a00:1',
    // 2002::/16 6to4: embedded private IPv4 (10.0.0.1, 127.0.0.1)…
    '2002:a00:1::1',
    '2002:7f00:1::',
    // …and an embedded public one (8.8.8.8): the whole prefix is refused
    '2002:808:808::1',
    // 2001::/32 Teredo
    '2001::1',
    '2001:0:4136:e378:8000:63bf:3fff:fdd2',
  ])('%s (NAT64 local-use / 6to4 / Teredo) is blocked', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(['2001:4860:4860::8888', '2a00:1450:4001::1', '64:ff9b::808:808'])(
    '%s stays public (outside the new prefixes)',
    (address) => {
      expect(isBlockedAddress(address)).toBe(false);
    },
  );
});
