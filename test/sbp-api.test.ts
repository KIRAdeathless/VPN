import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import type { VpnProvider } from '../server/provisioner.js';

const merchant = '900123';
const webhookSecret = 'fixture_sbp_webhook_secret_at_least_32_chars';
async function fixture(t: TestContext, live = false) {
  const config = loadConfig({ DB_PATH: ':memory:', DEMO_MODE: live ? 'false' : 'true', SBP_MODE: live ? 'live' : 'mock',
    APP_URL: live ? 'https://vpn.example.test' : 'http://localhost:5173', BOT_TOKEN: 'fixture-not-real', BOT_USERNAME: 'NovaFixtureBot',
    TELEGRAM_WEBHOOK_SECRET: 'fixture_telegram_webhook_secret', APP_SECRET: 'fixture_app_secret_at_least_32_characters',
    REMNAWAVE_URL: 'https://panel.example.test', REMNAWAVE_TOKEN: 'fixture-provider', REMNAWAVE_SQUAD_IDS: 'fixture-squad', REMNAWAVE_SUBSCRIPTION_HOSTS: 'sub.example.test',
    YOOKASSA_SHOP_ID: merchant, YOOKASSA_SECRET_KEY: 'live_fixture_not_a_real_secret', YOOKASSA_WEBHOOK_SECRET: webhookSecret,
    YOOKASSA_RECEIPTS_MANAGED: 'true',
  });
  const provider: VpnProvider = { enabled: true, ensureUser: async () => { throw new Error('No VPN provisioning in this HTTP fixture'); },
    suspendUser: async () => {}, getUser: async () => null };
  const remotes = new Map<string, Record<string, any>>();
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input); calls.push(url);
    assert.ok(url.startsWith('https://api.yookassa.ru/v3/'), 'only synthetic provider calls permitted');
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      const id = randomUUID();
      const remote = { id, status: 'pending', paid: false, test: false, amount: body.amount, metadata: body.metadata,
        recipient: { account_id: merchant }, payment_method: { type: 'sbp' },
        confirmation: { type: 'redirect', confirmation_url: `https://yoomoney.ru/checkout/payments/v2/contract?orderId=${id}` } };
      remotes.set(id, remote); return Response.json(remote);
    }
    const remote = remotes.get(url.split('/').at(-1)!);
    return remote ? Response.json(remote) : Response.json({}, { status: 404 });
  };
  const app = createApplication({ config, provider, fetchFn, enableTimers: false });
  await new Promise<void>((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', resolve); });
  t.after(() => app.close());
  const address = app.server.address(); assert.ok(address && typeof address !== 'string');
  async function request(path: string, token?: string, body?: unknown, raw?: string) {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: body === undefined && raw === undefined ? 'GET' : 'POST',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined || raw !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined || raw !== undefined ? { body: raw ?? JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json() as Record<string, any> };
  }
  function account(id: string) {
    const user = live ? app.store.upsertTelegramUser({ telegramId: id, name: 'Тест' }) : app.store.createDemoUser();
    return { user, token: app.store.createBillingAccess(user.id).token };
  }
  return { ...app, calls, remotes, request, account };
}

test('local SBP simulation uses server prices, confirms once and never calls a payment service or provisions VPN', async t => {
  const f = await fixture(t); const account = f.account('101');
  const body = { planId: 'month', requestId: randomUUID(), rubKopecks: 1, days: 10000, paymentMethod: 'stars' };
  const created = await f.request('/api/billing/orders', account.token, body);
  assert.equal(created.status, 200); const id = created.data.order.id;
  assert.equal(created.data.order.rubKopecks, 19900); assert.equal(created.data.order.paymentMethod, 'sbp');
  assert.equal(created.data.payment.test, true); assert.equal(created.data.payment.confirmationUrl, null);
  assert.equal((await f.request('/api/billing/orders', account.token, body)).data.order.id, id);
  await f.request(`/api/billing/orders/${id}/refresh`, account.token, { paid: true });
  assert.equal(f.store.getSubscription(account.user.id).expiresAt, null);
  const settled = await f.request(`/api/billing/orders/${id}/mock-confirm`, account.token, {});
  assert.equal(settled.data.order.status, 'paid');
  const expiry = f.store.getSubscription(account.user.id).expiresAt;
  await f.request(`/api/billing/orders/${id}/mock-confirm`, account.token, {});
  assert.equal(f.store.getSubscription(account.user.id).expiresAt, expiry);
  assert.equal(f.store.listPendingProvisioning().length, 0); assert.equal(f.calls.length, 0);
});

test('payment capabilities cannot access Mini App data and other users cannot inspect or confirm orders', async t => {
  const f = await fixture(t); const owner = f.account('101'); const other = f.account('102');
  const created = await f.request('/api/billing/orders', owner.token, { planId: 'month', requestId: randomUUID() });
  const id = created.data.order.id;
  assert.equal((await f.request('/api/me', owner.token)).status, 401);
  assert.equal((await f.request('/api/billing/me', f.store.createSession(owner.user.id).token)).status, 401);
  assert.equal((await f.request(`/api/billing/orders/${id}/refresh`, other.token, {})).status, 404);
  assert.equal((await f.request(`/api/billing/orders/${id}/mock-confirm`, other.token, {})).status, 404);
  assert.equal((await f.request(`/api/orders/${id}/demo-confirm`, f.store.createSession(owner.user.id).token, {})).status, 403);
});

test('live SBP creation and bank return do not grant access; authoritative API status does', async t => {
  const f = await fixture(t, true); const account = f.account('101');
  assert.equal((await f.request('/api/billing/demo', undefined, {})).status, 403);
  const created = await f.request('/api/billing/orders', account.token, { planId: 'month', requestId: randomUUID() });
  assert.equal(created.status, 200);
  const id = created.data.order.id; const paymentId = created.data.payment.paymentId;
  assert.equal((await f.request(`/api/billing/orders/${id}/mock-confirm`, account.token, {})).status, 403);
  await f.request(`/api/billing/orders/${id}/refresh`, account.token, { status: 'succeeded', paid: true });
  assert.equal(f.store.getSubscription(account.user.id).expiresAt, null);
  Object.assign(f.remotes.get(paymentId)!, { status: 'succeeded', paid: true });
  assert.equal((await f.request(`/api/billing/orders/${id}/refresh`, account.token, {})).data.order.status, 'paid');
  const expiry = f.store.getSubscription(account.user.id).expiresAt;
  await f.request(`/api/billing/orders/${id}/refresh`, account.token, {});
  assert.equal(f.store.getSubscription(account.user.id).expiresAt, expiry);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM provisioning_outbox WHERE user_id=?').get(account.user.id)!.n, 1);
});

test('SBP webhook authenticates before JSON parsing and rechecks forged success against provider amount and test flag', async t => {
  const f = await fixture(t, true); const account = f.account('101');
  assert.equal((await f.request('/api/yookassa/webhook/wrong', undefined, undefined, '{bad-json')).status, 403);
  const created = await f.request('/api/billing/orders', account.token, { planId: 'month', requestId: randomUUID() });
  const paymentId = created.data.payment.paymentId;
  const notice = { type: 'notification', event: 'payment.succeeded', object: { id: paymentId, status: 'succeeded', paid: true } };
  const route = `/api/yookassa/webhook/${webhookSecret}`;
  assert.equal((await f.request(route, undefined, notice)).status, 200);
  assert.equal(f.store.getSubscription(account.user.id).expiresAt, null);
  const remote = f.remotes.get(paymentId)!;
  Object.assign(remote, { status: 'succeeded', paid: true, test: true });
  assert.equal((await f.request(route, undefined, notice)).status, 409);
  remote.test = false; remote.amount.value = '0.01';
  assert.equal((await f.request(route, undefined, notice)).status, 409);
  assert.equal(f.store.getSubscription(account.user.id).expiresAt, null);
});

test('durable pending payment reconciliation confirms a lost webhook exactly once', async t => {
  const f = await fixture(t, true); const account = f.account('101');
  const created = await f.request('/api/billing/orders', account.token, { planId: 'month', requestId: randomUUID() });
  const orderId = created.data.order.id; const paymentId = created.data.payment.paymentId;
  Object.assign(f.remotes.get(paymentId)!, { status: 'succeeded', paid: true });
  f.store.db.prepare('UPDATE sbp_reconciliation SET retry_at=0 WHERE order_id=?').run(orderId);
  await Promise.all([f.reconcileSbp(), f.reconcileSbp()]);
  assert.equal(f.store.getOrder(account.user.id, orderId).status, 'paid');
  const expiry = f.store.getSubscription(account.user.id).expiresAt;
  await f.reconcileSbp();
  assert.equal(f.store.getSubscription(account.user.id).expiresAt, expiry);
  assert.equal(f.calls.filter(url => url.endsWith(paymentId)).length, 1);
});

test('configuration fails closed for mixed demo/live SBP, test-shop secrets and missing fiscal setup', () => {
  assert.throws(() => loadConfig({ DEMO_MODE: 'true', SBP_MODE: 'live' }));
  assert.throws(() => loadConfig({ SBP_MODE: 'unknown' }));
  assert.throws(() => loadConfig({ YOOKASSA_TAX_SYSTEM_CODE: '1', YOOKASSA_VAT_CODE: '1' }));
  assert.throws(() => loadConfig({ PLAN_MONTH_RUB_KOPECKS: '1' }));
  const settings = { DEMO_MODE: 'false', SBP_MODE: 'live', APP_URL: 'https://vpn.example.test',
    BOT_TOKEN: 'fixture-not-real', BOT_USERNAME: 'NovaFixtureBot', TELEGRAM_WEBHOOK_SECRET: 'fixture_telegram_webhook_secret',
    APP_SECRET: 'fixture_app_secret_at_least_32_characters', YOOKASSA_SHOP_ID: merchant, YOOKASSA_WEBHOOK_SECRET: webhookSecret,
    REMNAWAVE_URL: 'https://panel.example.test', REMNAWAVE_TOKEN: 'fixture-provider', REMNAWAVE_SQUAD_IDS: 'fixture-squad', REMNAWAVE_SUBSCRIPTION_HOSTS: 'sub.example.test' };
  assert.throws(() => loadConfig({ ...settings, YOOKASSA_SECRET_KEY: 'test_fixture_not_a_real_secret', YOOKASSA_RECEIPTS_MANAGED: 'true' }));
  assert.throws(() => loadConfig({ ...settings, YOOKASSA_SECRET_KEY: 'live_fixture_not_a_real_secret' }));
});
