/** Subscription URLs are bearer credentials: never log them or send them to public QR services. */
export type SubscriptionFetch = typeof globalThis.fetch;

export class SubscriptionError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code = 'SUBSCRIPTION_UNAVAILABLE', status = 503) {
    super('Subscription is unavailable');
    this.name = 'SubscriptionError';
    this.code = code;
    this.status = status;
  }
}

export function normalizeSubscriptionHosts(hosts: readonly string[]): string[] {
  if (!Array.isArray(hosts) || hosts.length > 32) throw new SubscriptionError('INVALID_SUBSCRIPTION_HOSTS');
  return [...new Set(hosts.map(host => {
    if (typeof host !== 'string' || host.length > 253 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host) || host.includes('..')) {
      throw new SubscriptionError('INVALID_SUBSCRIPTION_HOSTS');
    }
    return host.toLowerCase();
  }))];
}

export function validateSubscriptionUrl(value: string, hosts?: readonly string[]): URL {
  try {
    if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || /[\s\\\u0000-\u001f\u007f]/u.test(value)) throw new Error();
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443')) throw new Error();
    if (hosts !== undefined && !normalizeSubscriptionHosts(hosts).includes(url.hostname.toLowerCase())) throw new Error();
    return url;
  } catch {
    throw new SubscriptionError('INVALID_SUBSCRIPTION_URL', 400);
  }
}

/** Happ's documented import format embeds the HTTPS URL without encodeURIComponent. */
export function createHappLink(url: string, { hosts }: { hosts?: readonly string[] } = {}): string {
  return `happ://add/${validateSubscriptionUrl(url, hosts).href}`;
}

/** Native fetch returns decompressed bytes; enforce the limit while streaming too. */
export async function readBoundedResponse(response: Response, maxBytes: number): Promise<string> {
  const length = response.headers.get('content-length');
  if (length !== null && /^\d+$/.test(length) && Number(length) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new SubscriptionError('UPSTREAM_RESPONSE_TOO_LARGE');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SubscriptionError('UPSTREAM_RESPONSE_TOO_LARGE');
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally { reader.releaseLock(); }
}

function safeHeader(value: string | null, max = 1024): string | undefined {
  return value !== null && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined;
}

export type SubscriptionProxyOptions = {
  hosts: readonly string[];
  fetchFn?: SubscriptionFetch;
  /** Only actual Happ client metadata is forwarded. Never forward Authorization or cookies. */
  requestHeaders?: Record<string, string | undefined>;
};

export async function safeFetchSubscription(url: string, options: SubscriptionProxyOptions): Promise<{ body: string; headers: Record<string, string> }> {
  try {
    const target = validateSubscriptionUrl(url, options.hosts);
    const requestHeaders: Record<string, string> = {
      accept: 'text/plain, application/json;q=0.9',
      'user-agent': 'Happ',
    };
    const incoming = options.requestHeaders ?? {};
    for (const name of ['user-agent', 'x-device-os', 'x-ver-os', 'x-device-model', 'x-ver-client']) {
      const value = safeHeader(incoming[name] ?? null, 256);
      if (value) requestHeaders[name] = value;
    }
    if (incoming['x-hwid'] !== undefined) {
      const hwid = incoming['x-hwid'];
      if (typeof hwid !== 'string' || !/^[A-Za-z0-9=-]{10,64}$/.test(hwid)) throw new SubscriptionError('INVALID_CLIENT_METADATA', 400);
      requestHeaders['x-hwid'] = hwid;
    }
    const response = await (options.fetchFn ?? globalThis.fetch)(target, {
      method: 'GET', redirect: 'manual', headers: requestHeaders, signal: AbortSignal.timeout(10_000),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new SubscriptionError('SUBSCRIPTION_REDIRECT_REJECTED');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new SubscriptionError();
    }
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!['', 'text/plain', 'application/json', 'application/octet-stream'].includes(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      throw new SubscriptionError('INVALID_SUBSCRIPTION_FORMAT');
    }
    const body = await readBoundedResponse(response, 2 * 1024 * 1024);
    if (!body.trim() || /^\s*(?:<!doctype\s+html|<html\b|<body\b)/iu.test(body)) throw new SubscriptionError('INVALID_SUBSCRIPTION_FORMAT');
    const headers: Record<string, string> = {
      'content-type': contentType === 'application/json' ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      'cache-control': 'no-store, private',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    };
    const userInfo = safeHeader(response.headers.get('subscription-userinfo'));
    if (userInfo && /^(?:\s*(?:upload|download|total|expire)=\d+\s*;?\s*)+$/u.test(userInfo)) headers['subscription-userinfo'] = userInfo;
    const title = safeHeader(response.headers.get('profile-title'), 512);
    if (title) headers['profile-title'] = /^[\x20-\x7e]+$/.test(title) ? title : `base64:${Buffer.from(title, 'utf8').toString('base64')}`;
    const interval = safeHeader(response.headers.get('profile-update-interval'), 4);
    if (interval && /^\d+$/.test(interval) && Number(interval) >= 1 && Number(interval) <= 720) headers['profile-update-interval'] = interval;
    const support = safeHeader(response.headers.get('support-url'), 2048);
    if (support) {
      try { headers['support-url'] = validateSubscriptionUrl(support).href; } catch { /* Unsafe optional metadata is omitted. */ }
    }
    return { body, headers };
  } catch (error) {
    if (error instanceof SubscriptionError) throw error;
    throw new SubscriptionError();
  }
}
