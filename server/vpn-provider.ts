import { normalizeSubscriptionHosts, readBoundedResponse, validateSubscriptionUrl } from './happ.js';

export type VpnUser = {
  id: number;
  username: string;
  subscriptionUrl: string;
  expiresAt: string;
  status: 'ACTIVE' | 'DISABLED' | 'LIMITED' | 'EXPIRED';
  usedTrafficBytes: number;
  totalTrafficBytes: number;
  deviceLimit: number;
};

export type EnsureVpnUser = {
  username: string;
  telegramId?: number;
  expiresAt: string;
  deviceLimit: number;
  trafficLimitBytes: number;
};

export class ProviderError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code = 'VPN_PROVIDER_UNAVAILABLE', status = 503) {
    super('VPN provider is unavailable');
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
  }
}

type ProviderOptions = {
  baseUrl: string;
  apiToken: string;
  squadIds: string[];
  subscriptionHosts: string[];
  fetchFn?: typeof globalThis.fetch;
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProviderError('INVALID_PROVIDER_RESPONSE');
  return value as Record<string, unknown>;
}
function username(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{3,36}$/.test(value)) throw new ProviderError('INVALID_VPN_USER', 400);
  return value;
}
function nonnegative(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ProviderError('INVALID_PROVIDER_RESPONSE');
  return value;
}
function iso(value: unknown): string {
  if (typeof value !== 'string' || value.length > 32 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value))) throw new ProviderError('INVALID_PROVIDER_RESPONSE');
  const canonical = new Date(value).toISOString();
  if (canonical.slice(0, 19) !== value.slice(0, 19)) throw new ProviderError('INVALID_PROVIDER_RESPONSE');
  return canonical;
}

/** Remnawave v3 API. No provider credentials or subscription keys are exposed in error messages. */
export class RemnawaveProvider {
  readonly enabled: boolean;
  private readonly base: URL | null;
  private readonly token: string;
  private readonly squads: string[];
  private readonly subscriptionHosts: string[];
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(options: ProviderOptions) {
    this.token = options.apiToken;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.squads = [...new Set(options.squadIds)];
    this.base = null;
    try {
      this.subscriptionHosts = normalizeSubscriptionHosts(options.subscriptionHosts);
      if (options.baseUrl) {
        const base = new URL(options.baseUrl);
        if (options.baseUrl.length > 2048 || /[\s\\\u0000-\u001f\u007f]/u.test(options.baseUrl) || base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) throw new Error();
        base.pathname = base.pathname.replace(/\/+$/, '');
        this.base = base;
      }
      if (this.token && (!/^[\x21-\x7e]{8,4096}$/.test(this.token))) throw new Error();
      if (this.squads.length > 32 || this.squads.some(id => typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) throw new Error();
      this.enabled = Boolean(this.base && this.token && this.squads.length && this.subscriptionHosts.length);
    } catch {
      throw new ProviderError('VPN_PROVIDER_CONFIGURATION');
    }
  }

  private async request(method: 'GET' | 'POST' | 'PATCH', path: string, body?: Record<string, unknown>, allowMissing = false): Promise<unknown | null> {
    if (!this.enabled || !this.base) throw new ProviderError('VPN_PROVIDER_NOT_CONFIGURED');
    try {
      const target = new URL(this.base.href);
      target.pathname = `${this.base.pathname.replace(/\/$/, '')}/api/${path}`;
      const encoded = body === undefined ? undefined : JSON.stringify(body);
      if (encoded !== undefined && Buffer.byteLength(encoded) > 1024 * 1024) throw new ProviderError('VPN_PROVIDER_REQUEST_TOO_LARGE');
      const response = await this.fetchFn(target, {
        method,
        headers: { accept: 'application/json', authorization: `Bearer ${this.token}`, ...(encoded === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(encoded === undefined ? {} : { body: encoded }),
        redirect: 'manual', signal: AbortSignal.timeout(10_000),
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new ProviderError('VPN_PROVIDER_REDIRECT_REJECTED');
      }
      if (response.status === 404 && allowMissing) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new ProviderError();
      }
      const text = await readBoundedResponse(response, 1024 * 1024);
      return object(JSON.parse(text)).response;
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError();
    }
  }

  private user(data: unknown, expectedUsername: string): VpnUser {
    try {
      const user = object(data);
      const traffic = object(user.userTraffic);
      if (typeof user.id !== 'number' || !Number.isSafeInteger(user.id) || user.id < 1 || user.username !== expectedUsername || !['ACTIVE', 'DISABLED', 'LIMITED', 'EXPIRED'].includes(String(user.status))) throw new Error();
      if (typeof user.subscriptionUrl !== 'string') throw new Error();
      return {
        id: user.id,
        username: expectedUsername,
        subscriptionUrl: validateSubscriptionUrl(user.subscriptionUrl, this.subscriptionHosts).href,
        expiresAt: iso(user.expireAt),
        status: user.status as VpnUser['status'],
        usedTrafficBytes: nonnegative(traffic.usedTrafficBytes),
        totalTrafficBytes: nonnegative(user.trafficLimitBytes),
        deviceLimit: user.hwidDeviceLimit === null ? 0 : nonnegative(user.hwidDeviceLimit),
      };
    } catch {
      throw new ProviderError('INVALID_PROVIDER_RESPONSE');
    }
  }

  async getUser(input: { username: string }): Promise<VpnUser | null> {
    const name = username(input.username);
    const data = await this.request('GET', `users/by-username/${encodeURIComponent(name)}`, undefined, true);
    return data === null ? null : this.user(data, name);
  }

  /** Suspend at the actual VPN control plane, including credentials cached by Happ. */
  async suspendUser(input: { username: string }): Promise<void> {
    const name = username(input.username);
    const found = await this.request('GET', `users/by-username/${encodeURIComponent(name)}`, undefined, true);
    if (found === null) return;
    // Disabling must not depend on optional subscription metadata being readable.
    const current = object(found);
    if (typeof current.id !== 'number' || !Number.isSafeInteger(current.id) || current.id < 1 || current.username !== name) throw new ProviderError('INVALID_PROVIDER_RESPONSE');
    const updated = object(await this.request('PATCH', 'users', { id: current.id, status: 'DISABLED' }));
    if (updated.id !== current.id || updated.username !== name || updated.status !== 'DISABLED') throw new ProviderError('INVALID_PROVIDER_RESPONSE');
  }

  async ensureUser(input: EnsureVpnUser): Promise<VpnUser> {
    const name = username(input.username);
    let expiresAt: string;
    try {
      expiresAt = iso(input.expiresAt);
      nonnegative(input.deviceLimit);
      nonnegative(input.trafficLimitBytes);
      if (input.telegramId !== undefined && (!Number.isSafeInteger(input.telegramId) || input.telegramId <= 0)) throw new Error();
    } catch { throw new ProviderError('INVALID_VPN_USER', 400); }
    const current = await this.getUser({ username: name });
    const desired: Record<string, unknown> = {
      status: 'ACTIVE', expireAt: expiresAt,
      trafficLimitBytes: input.trafficLimitBytes,
      hwidDeviceLimit: input.deviceLimit,
      activeInternalSquads: this.squads,
      ...(input.telegramId === undefined ? {} : { telegramId: input.telegramId }),
    };
    // PATCH uses absolute expiry. Replaying an outbox job must not extend time twice.
    if (current) {
      return this.user(await this.request('PATCH', 'users', { id: current.id, ...desired }), name);
    }
    // The stable unique username is persisted by our caller before this request.
    // If POST has an unknown result, the next attempt starts with GET-by-username.
    return this.user(await this.request('POST', 'users', { username: name, ...desired }), name);
  }
}
