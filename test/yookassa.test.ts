import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { SbpPayments } from '../server/yookassa.js';
import type { SbpReceipt } from '../server/yookassa.js';

const SHOP = '123456';
const SECRET = 'private-fixture-yookassa-key';
const PAYMENT = '2a1a43cc-000f-5000-9000-102030405060';
const REFUND = '2a1a43dd-000f-5000-9000-102030405061';
const NOW = 1_850_000_000_000;
const DAY = 86_400_000;
type Json = Record<string, any>;
function json(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } }); }
function notification(event = 'payment.succeeded', id = PAYMENT, overrides: Json = {}) { return { type: 'notification', event, object: { id, ...overrides } }; }

function fixture(t: TestContext, options: { demo?: boolean; receipt?: SbpReceipt; response?: (url: URL, init?: RequestInit) => Response | Promise<Response> } = {}) {
  let time = NOW;
  const store = new Store(':memory:', { now: () => time }); t.after(() => store.close());
  const inviter = options.demo ? store.createDemoUser() : store.upsertTelegramUser({ telegramId: '101', name: 'Inviter' });
  const user = options.demo ? store.createDemoUser({ referralCode: inviter.referralCode }) : store.upsertTelegramUser({ telegramId: '202', name: 'Buyer', referralCode: inviter.referralCode });
  const order = store.createOrder(user.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID(), paymentMethod: 'sbp', rubKopecks: 19900, sbpTest: Boolean(options.demo) });
  let fields: Json = {};
  let refundFields: Json = {};
  const payment = (overrides: Json = {}) => ({
    id: PAYMENT, status: 'pending', paid: false, test: Boolean(options.demo),
    amount: { value: '199.00', currency: 'RUB' }, recipient: { account_id: SHOP },
    payment_method: { type: 'sbp' }, metadata: { order_id: order.id, user_id: user.id },
    confirmation: { type: 'redirect', confirmation_url: `https://yoomoney.ru/checkout/payments/v2/contract?orderId=${PAYMENT}` },
    ...overrides,
  });
  const refund = () => ({ id: REFUND, payment_id: PAYMENT, amount: { value: '99.00', currency: 'RUB' }, status: 'succeeded', ...refundFields });
  const calls: { url: URL; init?: RequestInit }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input)); calls.push({ url, init });
    assert.equal(url.origin, 'https://api.yookassa.ru', 'fixture must never call any external service');
    return options.response ? options.response(url, init) : json(url.pathname.includes('/refunds/') ? refund() : payment(fields));
  };
  const payments = new SbpPayments({ store, shopId: SHOP, secretKey: SECRET, testMode: Boolean(options.demo), returnUrl: 'https://app.example.test/billing', fetchFn, now: () => time, ...(options.receipt ? { receipt: options.receipt } : {}) });
  return { store, user, inviter, order, payments, calls, payment, fetchFn, setPayment: (value: Json) => { fields = value; }, setRefund: (value: Json) => { refundFields = value; }, advance: (ms: number) => { time += ms; } };
}

test('SBP creation uses server price, stable idempotence and Basic authentication without granting access', async t => {
  const f = fixture(t); const state = await f.payments.createPayment(f.user.id, f.order.id);
  assert.equal(state.paymentId, PAYMENT); assert.equal(state.status, 'pending');
  assert.deepEqual(await f.payments.createPayment(f.user.id, f.order.id), state);
  assert.equal(f.calls.length, 1);
  const call = f.calls[0]!; const headers = new Headers(call.init?.headers); const body = JSON.parse(String(call.init?.body));
  assert.equal(call.url.href, 'https://api.yookassa.ru/v3/payments');
  assert.equal(call.init?.method, 'POST'); assert.equal(call.init?.redirect, 'error'); assert.ok(call.init?.signal);
  assert.equal(headers.get('authorization'), `Basic ${Buffer.from(`${SHOP}:${SECRET}`).toString('base64')}`);
  assert.equal(headers.get('idempotence-key'), f.order.id);
  assert.deepEqual(body.amount, { value: '199.00', currency: 'RUB' });
  assert.deepEqual(body.payment_method_data, { type: 'sbp' }); assert.equal(body.capture, true);
  assert.deepEqual(body.metadata, { order_id: f.order.id, user_id: f.user.id });
  assert.equal(Object.values(body.metadata).includes('202'), false, 'Telegram identifier must not be sent to the payment provider');
  assert.equal(body.confirmation.return_url, 'https://app.example.test/billing');
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, null); assert.equal(f.store.referralStats(f.inviter.id).bonusDays, 0);
});

test('concurrent requests share one POST and another account cannot access an order', async t => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const f = fixture(t, { response: () => pending });
  const first = f.payments.createPayment(f.user.id, f.order.id); const second = f.payments.createPayment(f.user.id, f.order.id);
  assert.equal(f.calls.length, 1); release(json(f.payment()));
  assert.deepEqual(await first, await second);
  await assert.rejects(() => f.payments.createPayment(f.inviter.id, f.order.id), { code: 'ORDER_NOT_FOUND' });
  await assert.rejects(() => f.payments.refreshPayment(f.inviter.id, f.order.id), { code: 'ORDER_NOT_FOUND' });
});

test('a fake success webhook is only a reconciliation hint and never grants access from its supplied fields', async t => {
  const f = fixture(t); await f.payments.createPayment(f.user.id, f.order.id);
  assert.equal((await f.payments.handleNotification(notification('payment.succeeded', PAYMENT, { status: 'succeeded', paid: true, amount: { value: '199.00', currency: 'RUB' } }))).credited, false);
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, null);
  f.setPayment({ status: 'succeeded', paid: true, confirmation: undefined });
  assert.equal((await f.payments.handleNotification(notification())).credited, true);
  assert.equal((await f.payments.refreshPayment(f.user.id, f.order.id)).credited, false);
  assert.equal((await f.payments.handleNotification(notification())).credited, false);
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, new Date(NOW + 30 * DAY).toISOString());
  assert.equal(f.store.getSubscription(f.inviter.id).expiresAt, new Date(NOW + 7 * DAY).toISOString());
  assert.equal(f.store.referralStats(f.inviter.id).qualifiedCount, 1);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM sbp_charges').get()!.n, 1);
});

test('wrong provider payment ID, amount, currency, merchant, test flag, payer metadata and paid flag fail closed', async t => {
  for (const change of [
    { id: REFUND }, { amount: { value: '1.00', currency: 'RUB' } }, { amount: { value: '199.00', currency: 'USD' } },
    { amount: { value: '199', currency: 'RUB' } }, { recipient: { account_id: '999' } }, { test: true },
    { metadata: { order_id: randomUUID(), user_id: randomUUID() } }, { payment_method: { type: 'bank_card' } },
    { status: 'succeeded', paid: false }, { status: 'waiting_for_capture', paid: true },
  ]) {
    const f = fixture(t); await f.payments.createPayment(f.user.id, f.order.id); f.setPayment(change);
    await assert.rejects(() => f.payments.refreshPayment(f.user.id, f.order.id));
    assert.equal(f.store.getSubscription(f.user.id).expiresAt, null);
  }
});

test('unsafe confirmation destinations are never shown to a customer', async t => {
  for (const url of ['http://yoomoney.ru/pay', 'https://yoomoney.ru.attacker.test/pay', 'https://user:pass@yoomoney.ru/pay', 'https://yoomoney.ru:8443/pay']) {
    const f = fixture(t); f.setPayment({ confirmation: { type: 'redirect', confirmation_url: url } });
    await assert.rejects(() => f.payments.createPayment(f.user.id, f.order.id), { code: 'YOOKASSA_INVALID_RESPONSE' });
    assert.equal(f.store.getSbpPayment(f.order.id), null);
  }
});

test('unknown POST outcomes recover with the same request key and cannot be blindly retried after provider idempotence expires', async t => {
  let first = true;
  const f = fixture(t, { response: () => { if (first) { first = false; throw new Error(SECRET); } return json(f.payment()); } });
  await assert.rejects(() => f.payments.createPayment(f.user.id, f.order.id), { code: 'YOOKASSA_API_UNAVAILABLE' });
  await f.payments.createPayment(f.user.id, f.order.id);
  assert.equal(new Headers(f.calls[0]!.init?.headers).get('idempotence-key'), new Headers(f.calls[1]!.init?.headers).get('idempotence-key'));
  const expired = fixture(t, { response: () => { throw new Error('Unknown POST result'); } });
  await assert.rejects(() => expired.payments.createPayment(expired.user.id, expired.order.id));
  expired.advance(23 * 60 * 60_000);
  await assert.rejects(() => expired.payments.createPayment(expired.user.id, expired.order.id), { code: 'SBP_RECONCILIATION_REQUIRED' });
  assert.equal(expired.calls.length, 1);
});

test('receipt fields are explicit and a changed retry email cannot change the original provider request', async t => {
  const f = fixture(t, { receipt: { taxSystemCode: 2, vatCode: 1, paymentMode: 'full_prepayment' }, response: () => { throw new Error('Unknown POST result'); } });
  await assert.rejects(() => f.payments.createPayment(f.user.id, f.order.id), { code: 'SBP_RECEIPT_EMAIL_REQUIRED' });
  await assert.rejects(() => f.payments.createPayment(f.user.id, f.order.id, 'buyer@example.test'), { code: 'YOOKASSA_API_UNAVAILABLE' });
  const body = JSON.parse(String(f.calls[0]!.init?.body));
  assert.equal(body.receipt.customer.email, 'buyer@example.test');
  assert.equal(body.receipt.tax_system_code, 2); assert.equal(body.receipt.items[0].vat_code, 1);
  assert.equal(body.receipt.items[0].payment_mode, 'full_prepayment'); assert.equal(body.receipt.items[0].payment_subject, 'service');
  await assert.rejects(() => f.payments.createPayment(f.user.id, f.order.id, 'different@example.test'), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(f.calls.length, 1);
  const records = JSON.stringify(f.store.db.prepare('SELECT * FROM sbp_requests').all());
  assert.equal(records.includes('buyer@example.test'), false);
});

test('authoritative success notification recovers a payment whose initial POST response was lost', async t => {
  const f = fixture(t); f.setPayment({ status: 'succeeded', paid: true, confirmation: undefined });
  assert.equal((await f.payments.handleNotification(notification())).credited, true);
  assert.equal(f.store.getSbpPayment(f.order.id)?.paymentId, PAYMENT);
  assert.equal(f.store.getOrder(f.user.id, f.order.id).status, 'paid');
  assert.equal(f.calls[0]!.init?.method, 'GET');
});

test('provider cancellation records failure while browser and webhook fields cannot cancel a paid order', async t => {
  const f = fixture(t); await f.payments.createPayment(f.user.id, f.order.id); f.setPayment({ status: 'canceled', paid: false, confirmation: undefined });
  assert.equal((await f.payments.handleNotification(notification('payment.canceled'))).credited, false);
  assert.equal(f.store.getOrder(f.user.id, f.order.id).status, 'failed');
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, null);
});

test('refunds are fetched from the provider, preserve history and suspend payer and rewarded inviter once', async t => {
  const f = fixture(t); f.setPayment({ status: 'succeeded', paid: true, confirmation: undefined });
  await f.payments.handleNotification(notification());
  const expiry = f.store.getSubscription(f.user.id).expiresAt;
  f.setRefund({ status: 'pending' });
  assert.equal((await f.payments.handleNotification(notification('refund.succeeded', REFUND, { status: 'succeeded' }))).credited, false);
  assert.notEqual(f.store.getSubscription(f.user.id).status, 'review');
  f.setRefund({ status: 'succeeded' });
  assert.equal((await f.payments.handleNotification(notification('refund.succeeded', REFUND))).reviewRequired, true);
  const version = f.store.getSubscription(f.user.id).version;
  assert.equal((await f.payments.handleNotification(notification('refund.succeeded', REFUND))).reviewRequired, true);
  assert.equal(f.store.getSubscription(f.user.id).version, version);
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, expiry);
  assert.equal(f.store.getSubscription(f.inviter.id).status, 'review');
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM sbp_refund_reviews').get()!.n, 1);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM sbp_charges').get()!.n, 1);
  assert.equal(f.store.listPendingSuspensions().length, 2);
});

test('refund before success records both events atomically and never exposes usable access', async t => {
  const f = fixture(t); f.setPayment({ status: 'succeeded', paid: true, confirmation: undefined, refunded_amount: { value: '99.00', currency: 'RUB' } });
  assert.equal((await f.payments.handleNotification(notification())).reviewRequired, true);
  assert.equal(f.store.getSubscription(f.user.id).status, 'review');
  assert.equal(f.store.listPendingProvisioning().length, 0);
  assert.equal((await f.payments.handleNotification(notification('refund.succeeded', REFUND))).reviewRequired, true);
  assert.equal(f.store.getSubscription(f.user.id).status, 'review');
  assert.equal(f.store.listPendingProvisioning().length, 0);
});

test('refresh discovers a missed refund webhook and immediately suspends previously paid access', async t => {
  const f = fixture(t); f.setPayment({ status: 'succeeded', paid: true, confirmation: undefined });
  await f.payments.handleNotification(notification());
  f.setPayment({ status: 'succeeded', paid: true, confirmation: undefined, refunded_amount: { value: '1.00', currency: 'RUB' } });
  assert.equal((await f.payments.refreshPayment(f.user.id, f.order.id)).reviewRequired, true);
  assert.equal(f.store.getSubscription(f.user.id).status, 'review');
  assert.equal(f.store.getSubscription(f.inviter.id).status, 'review');
  assert.equal(f.store.listPendingSuspensions().length, 2);
  const version = f.store.getSubscription(f.user.id).version;
  await f.payments.refreshPayment(f.user.id, f.order.id);
  assert.equal(f.store.getSubscription(f.user.id).version, version);
});

test('synthetic test receipts grant only demo entitlement and never create a referral reward or VPN job', async t => {
  const f = fixture(t, { demo: true }); f.setPayment({ status: 'succeeded', paid: true, confirmation: undefined });
  assert.equal((await f.payments.handleNotification(notification())).credited, true);
  assert.equal(f.store.getSubscription(f.user.id).status, 'demo');
  assert.equal(f.store.referralStats(f.inviter.id).bonusDays, 0); assert.equal(f.store.listPendingProvisioning().length, 0);
});

test('network errors, redirects and oversized responses expose no credentials or provider response text', async t => {
  for (const response of [
    () => { throw new Error(`${SECRET} ${SHOP}`); },
    () => new Response(SECRET, { status: 302, headers: { location: 'https://attacker.test/' } }),
    () => new Response('x'.repeat(128 * 1024 + 1)),
  ]) {
    const f = fixture(t, { response });
    await assert.rejects(() => f.payments.createPayment(f.user.id, f.order.id), error => {
      assert.ok(error instanceof Error); assert.equal(error.message.includes(SECRET), false);
      assert.equal((error as { code?: string }).code, 'YOOKASSA_API_UNAVAILABLE'); return true;
    });
    assert.equal(f.store.getSubscription(f.user.id).expiresAt, null);
  }
});

test('disabled or unsafe provider configuration and malformed notification IDs cannot issue requests', async t => {
  const f = fixture(t);
  const disabled = new SbpPayments({ store: f.store, shopId: '', secretKey: '', returnUrl: 'https://app.example.test/billing', fetchFn: f.fetchFn });
  assert.equal(disabled.enabled, false);
  await assert.rejects(() => disabled.createPayment(f.user.id, f.order.id), { code: 'SBP_NOT_CONFIGURED' });
  assert.throws(() => new SbpPayments({ store: f.store, shopId: SHOP, secretKey: SECRET, returnUrl: 'http://app.example.test/billing' }), { code: 'YOOKASSA_CONFIGURATION' });
  await assert.rejects(() => f.payments.handleNotification(notification('payment.succeeded', '../other-account')), { code: 'INVALID_SBP_NOTIFICATION' });
  assert.equal(f.calls.length, 0);
});
