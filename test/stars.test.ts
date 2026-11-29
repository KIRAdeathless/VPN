import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store, type Order } from '../server/store.js';
import { StarsPayments } from '../server/stars.js';

const TOKEN = 'fixture-not-real';
const NOW = 1_850_000_000_000;
const DAY = 86_400_000;
type Call = { method: string; body: Record<string, unknown> };

function fixture(t: TestContext, options: { token?: string; response?: (method: string) => Response | Promise<Response>; allowPreCheckout?: () => boolean } = {}) {
  let time = NOW;
  const now = () => time;
  const store = new Store(':memory:', { now });
  t.after(() => store.close());
  const inviter = store.upsertTelegramUser({ telegramId: '101', name: 'Пригласивший' });
  const user = store.upsertTelegramUser({ telegramId: '202', name: 'Покупатель', referralCode: inviter.referralCode });
  const calls: Call[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const method = String(input).split('/').at(-1)!;
    calls.push({ method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return options.response?.(method) ?? new Response(JSON.stringify({
      ok: true, result: method === 'createInvoiceLink' ? 'https://t.me/$fixture' : true,
    }), { headers: { 'content-type': 'application/json' } });
  };
  const payments = new StarsPayments({ store, botToken: options.token ?? TOKEN, fetchFn, now,
    ...(options.allowPreCheckout ? { allowPreCheckout: options.allowPreCheckout } : {}) });
  const order = () => store.createOrder(user.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID() });
  return { store, inviter, user, calls, payments, order, advance: (ms: number) => { time += ms; } };
}

function checkout(order: Order, overrides: Record<string, unknown> = {}) {
  return { pre_checkout_query: {
    id: `checkout-${order.id}`, from: { id: 202 }, currency: 'XTR', total_amount: 100,
    invoice_payload: `vpn:${order.id}`, ...overrides,
  } };
}
function success(order: Order, overrides: Record<string, unknown> = {}) {
  return { message: { from: { id: 202 }, successful_payment: {
    invoice_payload: `vpn:${order.id}`, currency: 'XTR', total_amount: 100,
    telegram_payment_charge_id: `charge-${order.id}`, ...overrides,
  } } };
}

test('invoice links are payer-owned and cached; creating an invoice never grants access or a referral bonus', async t => {
  const f = fixture(t); const order = f.order();
  assert.equal(await f.payments.createInvoice(f.user.id, order.id), 'https://t.me/$fixture');
  assert.equal(await f.payments.createInvoice(f.user.id, order.id), 'https://t.me/$fixture');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.method, 'createInvoiceLink');
  assert.equal(f.calls[0]!.body.payload, `vpn:${order.id}`);
  assert.equal(f.calls[0]!.body.currency, 'XTR');
  assert.equal(f.calls[0]!.body.provider_token, '');
  assert.deepEqual(f.calls[0]!.body.prices, [{ label: 'Подписка на 30 дней', amount: 100 }]);
  await assert.rejects(() => f.payments.createInvoice(f.inviter.id, order.id), { code: 'ORDER_NOT_FOUND' });
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, null);
  assert.equal(f.store.getSubscription(f.inviter.id).expiresAt, null);
  assert.equal(f.store.referralStats(f.inviter.id).qualifiedCount, 0);
  assert.deepEqual(f.store.listPendingProvisioning(), []);
});

test('concurrent invoice requests share one in-flight Telegram operation', async t => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const f = fixture(t, { response: () => pending }); const order = f.order();
  const first = f.payments.createInvoice(f.user.id, order.id);
  const second = f.payments.createInvoice(f.user.id, order.id);
  assert.equal(f.calls.length, 1);
  release(new Response(JSON.stringify({ ok: true, result: 'https://t.me/$fixture' })));
  assert.deepEqual(await Promise.all([first, second]), ['https://t.me/$fixture', 'https://t.me/$fixture']);
});

test('pre-checkout rejects wrong payer, currency, amount, payload and expired orders', async t => {
  const f = fixture(t); const order = f.order();
  for (const change of [
    { from: { id: 101 } }, { currency: 'RUB' }, { total_amount: 99 },
    { total_amount: 100.5 }, { invoice_payload: 'vpn:missing' }, { from: { id: 202, is_bot: true } },
  ]) {
    await f.payments.handleUpdate(checkout(order, change));
    assert.equal(f.calls.at(-1)!.body.ok, false);
    assert.equal(f.store.getOrder(f.user.id, order.id).status, 'pending');
  }
  f.advance(30 * 60_000);
  await f.payments.handleUpdate(checkout(order));
  assert.equal(f.calls.at(-1)!.body.ok, false);
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, null);
});

test('pre-checkout retries bind the first query ID and cannot authorize a second checkout for one order', async t => {
  const f = fixture(t); const order = f.order();
  await f.payments.handleUpdate(checkout(order));
  assert.equal(f.calls.at(-1)!.body.ok, true);
  await f.payments.handleUpdate(checkout(order));
  assert.equal(f.calls.at(-1)!.body.ok, true);
  await f.payments.handleUpdate(checkout(order, { id: 'other-checkout-query' }));
  assert.equal(f.calls.at(-1)!.body.ok, false);
  assert.equal(f.store.getOrder(f.user.id, order.id).status, 'authorized');
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, null);
});

test('pausing checkout rejects new payments but still records already authorized charges and refunds', async t => {
  let enabled = true;
  const f = fixture(t, { allowPreCheckout: () => enabled });
  const authorized = f.order();
  await f.payments.handleUpdate(checkout(authorized));
  assert.equal(f.calls.at(-1)!.body.ok, true);
  enabled = false;
  const pending = f.order();
  await f.payments.handleUpdate(checkout(pending));
  assert.equal(f.calls.at(-1)!.body.ok, false);
  assert.equal(f.store.getOrder(f.user.id, pending.id).status, 'pending');
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, null);
  assert.equal((await f.payments.handleUpdate(success(authorized))).credited, true);
  assert.equal(f.store.getOrder(f.user.id, authorized.id).status, 'paid');
  assert.equal((await f.payments.handleUpdate({ message: { from: { id: 202 }, refunded_payment: {
    currency: 'XTR', total_amount: 100, telegram_payment_charge_id: `charge-${authorized.id}`,
  } } })).reviewRequired, true);
  assert.equal(f.store.getSubscription(f.user.id).status, 'review');
});

test('verified authorized payments grant exact days and the first referral reward atomically, with replay protection', async t => {
  const f = fixture(t); const order = f.order();
  await f.payments.handleUpdate(checkout(order));
  const paid = await f.payments.handleUpdate(success(order));
  assert.equal(paid.credited, true);
  assert.equal(paid.rewardGranted, true);
  assert.equal(paid.inviterId, f.inviter.id);
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, new Date(NOW + 30 * DAY).toISOString());
  assert.equal(f.store.getSubscription(f.inviter.id).expiresAt, new Date(NOW + 7 * DAY).toISOString());
  assert.equal(f.store.getOrder(f.user.id, order.id).status, 'paid');
  assert.equal(f.store.listPendingProvisioning().length, 2);
  assert.equal((await f.payments.handleUpdate(success(order))).credited, false);
  assert.equal(f.store.referralStats(f.inviter.id).qualifiedCount, 1);
  assert.equal(f.store.referralStats(f.inviter.id).bonusDays, 7);
  const second = f.order();
  await f.payments.handleUpdate(checkout(second));
  assert.equal((await f.payments.handleUpdate(success(second))).rewardGranted, false);
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, new Date(NOW + 60 * DAY).toISOString());
  assert.equal(f.store.getSubscription(f.inviter.id).expiresAt, new Date(NOW + 7 * DAY).toISOString());
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM stars_charges').get()!.n, 2);
});

test('unapproved, mismatched and conflicting successful-payment updates never grant access', async t => {
  const f = fixture(t); const order = f.order();
  await assert.rejects(() => f.payments.handleUpdate(success(order)), { code: 'PAYMENT_NOT_AUTHORIZED' });
  await f.payments.handleUpdate(checkout(order));
  for (const change of [{ total_amount: 101 }, { currency: 'USD' }]) {
    await assert.rejects(() => f.payments.handleUpdate(success(order, change)), { code: 'PAYMENT_MISMATCH' });
  }
  const wrongPayer = success(order); wrongPayer.message.from.id = 101;
  await assert.rejects(() => f.payments.handleUpdate(wrongPayer), { code: 'PAYMENT_MISMATCH' });
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, null);
  await f.payments.handleUpdate(success(order));
  await assert.rejects(() => f.payments.handleUpdate(success(order, { telegram_payment_charge_id: 'different-charge' })), { code: 'PAYMENT_RECEIPT_CONFLICT' });
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, new Date(NOW + 30 * DAY).toISOString());
  assert.equal(f.store.referralStats(f.inviter.id).bonusDays, 7);
});

test('refunds preserve entitlement history and queue review/suspension for payer and rewarded inviter exactly once', async t => {
  const f = fixture(t); const order = f.order();
  await f.payments.handleUpdate(checkout(order)); await f.payments.handleUpdate(success(order));
  const before = f.store.getSubscription(f.user.id);
  const inviterBefore = f.store.getSubscription(f.inviter.id);
  const refund = { message: { from: { id: 202 }, refunded_payment: {
    currency: 'XTR', total_amount: 100, telegram_payment_charge_id: `charge-${order.id}`,
  } } };
  assert.equal((await f.payments.handleUpdate(refund)).reviewRequired, true);
  assert.equal(f.store.getSubscription(f.user.id).status, 'review');
  assert.equal(f.store.getSubscription(f.inviter.id).status, 'review');
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, before.expiresAt);
  assert.equal(f.store.getSubscription(f.inviter.id).expiresAt, inviterBefore.expiresAt);
  assert.equal(f.store.listPendingProvisioning().length, 0);
  assert.deepEqual(new Set(f.store.listPendingSuspensions().map(job => job.userId)), new Set([f.user.id, f.inviter.id]));
  const version = f.store.getSubscription(f.user.id).version;
  await f.payments.handleUpdate(refund);
  assert.equal(f.store.getSubscription(f.user.id).version, version);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM refund_reviews').get()!.n, 1);
});

test('Telegram provider failures are generic and preserve pending orders without exposing the bot token', async t => {
  for (const response of [
    () => { throw new Error(`Network failed for https://api.telegram.org/bot${TOKEN}/createInvoiceLink`); },
    () => new Response(JSON.stringify({ ok: false, description: TOKEN }), { status: 400 }),
    () => new Response('x'.repeat(65_537)),
  ]) {
    const f = fixture(t, { response }); const order = f.order();
    await assert.rejects(() => f.payments.createInvoice(f.user.id, order.id), error => {
      assert.equal((error as { code?: string }).code, 'TELEGRAM_API_UNAVAILABLE');
      assert.ok(error instanceof Error && !error.message.includes(TOKEN));
      return true;
    });
    assert.equal(f.store.getOrder(f.user.id, order.id).status, 'pending');
    assert.equal(f.store.getSubscription(f.user.id).expiresAt, null);
  }
});

test('missing credentials, DEMO identities, unsafe invoice destinations and expired invoices fail closed', async t => {
  const disabled = fixture(t, { token: '' }); const disabledOrder = disabled.order();
  await assert.rejects(() => disabled.payments.createInvoice(disabled.user.id, disabledOrder.id), { code: 'STARS_NOT_CONFIGURED' });
  assert.equal(disabled.calls.length, 0);
  const f = fixture(t); const demo = f.store.createDemoUser();
  const demoOrder = f.store.createOrder(demo.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID() });
  await assert.rejects(() => f.payments.createInvoice(demo.id, demoOrder.id), { code: 'LIVE_TELEGRAM_USER_REQUIRED' });
  assert.equal(f.calls.length, 0);
  const unsafe = fixture(t, { response: () => new Response(JSON.stringify({ ok: true, result: 'https://checkout-attacker.example/invoice' })) });
  const unsafeOrder = unsafe.order();
  await assert.rejects(() => unsafe.payments.createInvoice(unsafe.user.id, unsafeOrder.id), { code: 'INVALID_INVOICE_URL' });
  const order = f.order(); f.advance(30 * 60_000);
  await assert.rejects(() => f.payments.createInvoice(f.user.id, order.id), { code: 'ORDER_NOT_PAYABLE' });
});
