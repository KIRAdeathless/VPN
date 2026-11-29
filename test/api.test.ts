import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createApplication } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import type { Config } from '../server/config.js';
import type { EnsureVpnUser, VpnUser } from '../server/vpn-provider.js';
import type { VpnProvider } from '../server/provisioner.js';
import type { Order } from '../server/store.js';

const BOT_TOKEN = 'local-fixture-bot-token';
const WEBHOOK_SECRET = 'fixture_webhook_secret_123456';
const APP_SECRET = 'fixture_application_secret_at_least_32_characters';
const USER_ID = '880000000111';
const INVITER_ID = '880000000222';
const OTHER_ID = '880000000333';
const DAY = 86_400_000;

function initData(telegramId: string, startParam?: string) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: Number(telegramId), first_name: 'Тестовый пользователь' }) });
  if (startParam) params.set('start_param', startParam);
  const check = [...params.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  params.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}

class FixtureProvider implements VpnProvider {
  readonly enabled = true;
  readonly created: EnsureVpnUser[] = [];
  readonly suspended: string[] = [];
  readonly users = new Map<string, VpnUser>();
  async ensureUser(input: EnsureVpnUser) {
    this.created.push({ ...input });
    const user: VpnUser = {
      id: this.users.get(input.username)?.id ?? this.users.size + 1,
      username: input.username, expiresAt: input.expiresAt, status: 'ACTIVE',
      subscriptionUrl: `https://provider.example.test/sub/${input.username}?key=upstream-bearer-secret`,
      usedTrafficBytes: 1024, totalTrafficBytes: input.trafficLimitBytes, deviceLimit: input.deviceLimit,
    };
    this.users.set(user.username, user); return user;
  }
  async getUser({ username }: { username: string }) { return this.users.get(username) ?? null; }
  async suspendUser({ username }: { username: string }) {
    this.suspended.push(username);
    const current = this.users.get(username);
    if (current) this.users.set(username, { ...current, status: 'DISABLED' });
  }
}

type ApiJson = Record<string, any>;
async function fixture(t: TestContext, options: { live?: boolean; subscriptionFetch?: (url: URL, init?: RequestInit) => Promise<Response> } = {}) {
  const config: Config = loadConfig({
    DB_PATH: ':memory:', DEMO_MODE: options.live ? 'false' : 'true',
    APP_URL: options.live ? 'https://app.example.test' : 'http://localhost:5173',
    BOT_TOKEN, BOT_USERNAME: 'NovaFixtureBot', TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    APP_SECRET, PAYMENTS_ENABLED: options.live ? 'true' : 'false',
    REMNAWAVE_URL: 'https://panel.example.test', REMNAWAVE_TOKEN: 'fixture-provider-api-token',
    REMNAWAVE_SQUAD_IDS: '8f449c22-f203-44df-9dd9-b828d634491d',
    REMNAWAVE_SUBSCRIPTION_HOSTS: 'provider.example.test',
  });
  const provider = new FixtureProvider();
  const telegramCalls: { method: string; body: ApiJson }[] = [];
  const upstreamCalls: { url: string; headers: Headers }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === 'https://api.telegram.org') {
      const method = url.pathname.split('/').at(-1)!;
      const body = JSON.parse(String(init?.body)) as ApiJson;
      telegramCalls.push({ method, body });
      const result = method === 'createInvoiceLink' ? `https://t.me/$fixture-${String(body.payload).slice(4)}` : true;
      return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } });
    }
    assert.equal(url.hostname, 'provider.example.test', 'fixture must never call an external service');
    upstreamCalls.push({ url: url.href, headers: new Headers(init?.headers) });
    return options.subscriptionFetch?.(url, init) ?? new Response('dmxlc3M6Ly9zeW50aGV0aWMtY29uZmln', { headers: { 'content-type': 'text/plain', 'profile-title': 'Fixture VPN' } });
  };
  const application = createApplication({ config, provider, fetchFn, enableTimers: false });
  await new Promise<void>(resolve => application.server.listen(0, '127.0.0.1', resolve));
  const address = application.server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(() => application.close());
  async function request(route: string, options: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string>; method?: string } = {}) {
    const payload = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
    const response = await fetch(base + route, {
      method: options.method ?? (payload === undefined ? 'GET' : 'POST'),
      headers: { ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...options.headers },
      ...(payload === undefined ? {} : { body: payload }),
    });
    const text = await response.text();
    let data: ApiJson;
    try { data = JSON.parse(text) as ApiJson; } catch { data = {}; }
    return { status: response.status, data, text, headers: response.headers };
  }
  async function auth(telegramId = USER_ID, startParam?: string, extra: ApiJson = {}) {
    const response = await request(options.live ? '/api/auth/telegram' : '/api/auth/demo', {
      body: options.live ? { initData: initData(telegramId, startParam), ...extra } : extra,
    });
    assert.equal(response.status, 200, response.text);
    return response.data as { token: string; user: { id: string; name: string; isDemo: boolean } };
  }
  async function webhook(body: unknown) {
    return request('/api/telegram/webhook', { body, headers: { 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET } });
  }
  return { ...application, base, request, auth, webhook, fixtureProvider: provider, telegramCalls, upstreamCalls };
}

function checked<T extends { status: number; text: string; data: ApiJson }>(response: T, status = 200): ApiJson {
  assert.equal(response.status, status, response.text); return response.data;
}
function checkout(orderId: string, payer = USER_ID, stars = 100) {
  return { pre_checkout_query: { id: `checkout-${orderId}`, from: { id: Number(payer) }, invoice_payload: `vpn:${orderId}`, currency: 'XTR', total_amount: stars } };
}
function success(orderId: string, payer = USER_ID, stars = 100) {
  return { message: { from: { id: Number(payer) }, successful_payment: { invoice_payload: `vpn:${orderId}`, currency: 'XTR', total_amount: stars, telegram_payment_charge_id: `charge-${orderId}` } } };
}
function refund(orderId: string, payer = USER_ID, stars = 100) {
  return { message: { from: { id: Number(payer) }, refunded_payment: { currency: 'XTR', total_amount: stars, telegram_payment_charge_id: `charge-${orderId}` } } };
}
function paidDirect(f: Awaited<ReturnType<typeof fixture>>, userId: string, telegramId = USER_ID): Order {
  const order = f.store.createOrder(userId, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID() });
  assert.equal(f.store.authorizeStarsOrder({ orderId: order.id, queryId: `fixture-query-${order.id}`, telegramId, currency: 'XTR', totalAmount: 100 }), true);
  f.store.settleStarsPayment({ orderId: order.id, chargeId: `charge-${order.id}`, telegramId, currency: 'XTR', totalAmount: 100 });
  return order;
}

test('DEMO ignores client prices, confirms access once and never provisions real users or invoices', async t => {
  const f = await fixture(t); const account = await f.auth();
  const body = { planId: 'month', requestId: randomUUID(), stars: 1, days: 10000, deviceLimit: 9999 };
  const order = checked(await f.request('/api/orders', { token: account.token, body })).order;
  assert.equal(order.stars, 100);
  assert.equal(checked(await f.request('/api/orders', { token: account.token, body })).order.id, order.id);
  const stored = f.store.getOrder(account.user.id, order.id);
  assert.equal(stored.days, 30); assert.equal(stored.deviceLimit, 3);
  assert.equal(checked(await f.request(`/api/orders/${order.id}/demo-confirm`, { token: account.token, body: {} })).credited, true);
  const expiresAt = f.store.getSubscription(account.user.id).expiresAt;
  assert.equal(checked(await f.request(`/api/orders/${order.id}/demo-confirm`, { token: account.token, body: {} })).credited, false);
  assert.equal(f.store.getSubscription(account.user.id).expiresAt, expiresAt);
  await f.provisioner.flush();
  const me = checked(await f.request('/api/me', { token: account.token }));
  assert.equal(me.subscription.status, 'demo'); assert.equal(me.subscription.configReady, false);
  assert.equal(checked(await f.request('/api/connection', { token: account.token })).ready, false);
  assert.equal(f.fixtureProvider.created.length, 0); assert.equal(f.telegramCalls.length, 0);
});

test('orders are owner-bound and cannot be confirmed or inspected by another account', async t => {
  const f = await fixture(t); const owner = await f.auth(); const other = await f.auth();
  const order = checked(await f.request('/api/orders', { token: owner.token, body: { planId: 'month', requestId: randomUUID() } })).order;
  checked(await f.request(`/api/orders/${order.id}`, { token: other.token }), 404);
  checked(await f.request(`/api/orders/${order.id}/demo-confirm`, { token: other.token, body: {} }), 404);
  assert.equal(f.store.getOrder(owner.user.id, order.id).status, 'pending');
  assert.equal(f.store.getSubscription(owner.user.id).expiresAt, null);
});

test('HTTP boundary rejects unauthorized access, foreign origins, large bodies and unsigned webhook before JSON parsing', async t => {
  const f = await fixture(t);
  checked(await f.request('/api/me'), 401);
  checked(await f.request('/api/auth/demo', { body: {}, headers: { origin: 'https://evil.example.test' } }), 403);
  checked(await f.request('/api/auth/demo', { body: {}, headers: { 'sec-fetch-site': 'cross-site' } }), 403);
  checked(await f.request('/api/auth/demo', { body: { padding: 'x'.repeat(33 * 1024) } }), 413);
  const unauthorized = await f.request('/api/telegram/webhook', { raw: '{invalid-json' });
  checked(unauthorized, 403); assert.equal(unauthorized.data.error.code, 'INVALID_WEBHOOK');
  checked(await f.request('/api/telegram/webhook', { raw: '{invalid-json', headers: { 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET } }), 400);
  assert.equal(f.telegramCalls.length, 0);
});

test('Telegram identity and inviter bind only from signed initData at first registration', async t => {
  const f = await fixture(t, { live: true }); const inviter = await f.auth(INVITER_ID);
  const code = f.store.getUser(inviter.user.id)!.referralCode;
  const unsigned = await f.auth(USER_ID, undefined, { referralCode: code, startParam: `ref_${code}` });
  assert.equal(f.store.getUser(unsigned.user.id)?.inviterId, null);
  await f.auth(USER_ID, `ref_${code}`);
  assert.equal(f.store.getUser(unsigned.user.id)?.inviterId, null, 'a later link must not replace first registration');
  const referred = await f.auth(OTHER_ID, `ref_${code}`);
  assert.equal(f.store.getUser(referred.user.id)?.inviterId, inviter.user.id);
  const tampered = new URLSearchParams(initData('880000000444'));
  tampered.set('start_param', `ref_${code}`);
  checked(await f.request('/api/auth/telegram', { body: { initData: tampered.toString() } }), 401);
  checked(await f.request('/api/auth/telegram', { body: { initData: '', user: { id: 9999 } } }), 401);
});

test('Stars authoritative receipt grants exact access and one referral reward, then exposes a private Happ gateway', async t => {
  const f = await fixture(t, { live: true }); const inviter = await f.auth(INVITER_ID);
  const code = f.store.getUser(inviter.user.id)!.referralCode;
  const account = await f.auth(USER_ID, `ref_${code}`);
  const before = Date.now();
  const result = checked(await f.request('/api/orders', { token: account.token, body: { planId: 'month', requestId: randomUUID(), stars: 1 } }));
  const id = result.order.id as string;
  assert.equal(result.order.stars, 100); assert.match(result.invoiceUrl, /^https:\/\/t\.me\//);
  assert.deepEqual(f.telegramCalls[0]?.body.prices, [{ label: 'Подписка на 30 дней', amount: 100 }]);
  assert.equal(f.store.getSubscription(account.user.id).expiresAt, null);
  checked(await f.request(`/api/orders/${id}/refresh`, { token: account.token, body: { paid: true, status: 'paid' } }));
  assert.equal(f.store.getSubscription(account.user.id).expiresAt, null, 'browser callback must not settle payment');
  checked(await f.webhook(checkout(id, USER_ID, 1)));
  assert.equal(f.telegramCalls.at(-1)?.body.ok, false);
  checked(await f.webhook(checkout(id)));
  assert.equal(f.telegramCalls.at(-1)?.body.ok, true);
  assert.equal(checked(await f.webhook(success(id))).credited, true);
  assert.equal(checked(await f.webhook(success(id))).credited, false);
  await f.provisioner.flush();
  const subscription = f.store.getSubscription(account.user.id);
  assert.ok(Date.parse(subscription.expiresAt!) >= before + 30 * DAY);
  assert.ok(Date.parse(subscription.expiresAt!) <= Date.now() + 30 * DAY);
  assert.equal(f.store.referralStats(inviter.user.id).qualifiedCount, 1);
  assert.equal(f.store.referralStats(inviter.user.id).bonusDays, 7);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM stars_charges').get()!.n, 1);
  const me = await f.request('/api/me', { token: account.token }); checked(me);
  assert.equal(me.data.subscription.configReady, true);
  for (const secret of [USER_ID, BOT_TOKEN, APP_SECRET, 'upstream-bearer-secret', 'provider.example.test']) assert.ok(!me.text.includes(secret), secret);
  const connection = checked(await f.request('/api/connection', { token: account.token }));
  assert.equal(connection.ready, true);
  assert.ok(!JSON.stringify(connection).includes('provider.example.test'));
  assert.equal(connection.happUrl, `happ://add/${connection.subscriptionUrl}`);
  const gateway = new URL(connection.subscriptionUrl);
  assert.equal(gateway.origin, 'https://app.example.test');
  assert.match(gateway.pathname, /^\/s\/[A-Za-z0-9_-]{43}$/);
  const imported = await f.request(gateway.pathname, { headers: { 'user-agent': 'Happ/fixture', 'x-hwid': 'FIXTURE-DEVICE-123' } });
  assert.equal(imported.status, 200); assert.equal(imported.text, 'dmxlc3M6Ly9zeW50aGV0aWMtY29uZmln');
  assert.match(imported.headers.get('cache-control')!, /no-store/);
  assert.equal(f.upstreamCalls.at(-1)?.headers.get('x-hwid'), 'FIXTURE-DEVICE-123');
  assert.equal(imported.headers.get('profile-web-page-url'), 'https://app.example.test');
});

test('refunds revoke gateway access and suspend actual provider users without erasing payment history', async t => {
  const f = await fixture(t, { live: true }); const inviter = await f.auth(INVITER_ID);
  const account = await f.auth(USER_ID, `ref_${f.store.getUser(inviter.user.id)!.referralCode}`);
  const order = paidDirect(f, account.user.id); await f.provisioner.flush();
  const connection = checked(await f.request('/api/connection', { token: account.token }));
  assert.equal(connection.ready, true);
  checked(await f.webhook(refund(order.id))); await f.provisioner.flush();
  const gateway = new URL(connection.subscriptionUrl).pathname;
  checked(await f.request(gateway), 404);
  const me = checked(await f.request('/api/me', { token: account.token }));
  assert.equal(me.subscription.status, 'review'); assert.equal(me.subscription.configReady, false);
  assert.equal(f.store.getOrder(account.user.id, order.id).status, 'review');
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM stars_charges').get()!.n, 1);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM referral_rewards').get()!.n, 1);
  assert.equal(f.fixtureProvider.suspended.length, 2);
  assert.ok([...f.fixtureProvider.users.values()].every(user => user.status === 'DISABLED'));
});

test('subscription gateway never follows upstream redirects or leaks its credentials', async t => {
  const f = await fixture(t, { live: true, subscriptionFetch: async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.test/steal' } }) });
  const account = await f.auth(); paidDirect(f, account.user.id); await f.provisioner.flush();
  const connection = checked(await f.request('/api/connection', { token: account.token }));
  const result = await f.request(new URL(connection.subscriptionUrl).pathname);
  checked(result, 503);
  assert.equal(result.data.error.code, 'SUBSCRIPTION_REDIRECT_REJECTED');
  assert.ok(!result.text.includes('upstream-bearer-secret')); assert.ok(!result.text.includes('evil.example.test'));
  assert.equal(f.upstreamCalls.length, 1);
});

test('a refund received during an upstream fetch prevents returning a now-revoked configuration', async t => {
  let release!: (value: Response) => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const f = await fixture(t, { live: true, subscriptionFetch: async () => { entered(); return pending; } });
  const account = await f.auth(); const order = paidDirect(f, account.user.id); await f.provisioner.flush();
  const connection = checked(await f.request('/api/connection', { token: account.token }));
  const fetching = f.request(new URL(connection.subscriptionUrl).pathname);
  await started;
  f.store.markStarsRefundReview({ telegramId: USER_ID, chargeId: `charge-${order.id}`, currency: 'XTR', totalAmount: 100 });
  release(new Response('sensitive-configuration-must-not-escape'));
  const result = await fetching;
  checked(result, 404); assert.ok(!result.text.includes('sensitive-configuration'));
});
