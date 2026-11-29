import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../server/store.js';

const NOW = 1_850_000_000_000;
const DAY = 86_400_000;
function fixture(t: TestContext, demo = false) {
  let time = NOW;
  const store = new Store(':memory:', { now: () => time });
  t.after(() => store.close());
  const inviter = demo ? store.createDemoUser() : store.upsertTelegramUser({ telegramId: '101', name: 'Inviter' });
  const user = demo ? store.createDemoUser({ referralCode: inviter.referralCode }) :
    store.upsertTelegramUser({ telegramId: '202', name: 'Customer', referralCode: inviter.referralCode });
  function order(requestId = randomUUID()) {
    return store.createOrder(user.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3,
      paymentMethod: 'sbp', rubKopecks: 19900, sbpTest: demo, requestId });
  }
  function bind(orderId: string, paymentId = randomUUID()) {
    return store.bindSbpPayment(user.id, orderId, { paymentId, confirmationUrl: `https://yoomoney.ru/checkout/payments/v2/contract?orderId=${paymentId}`, test: demo });
  }
  function settle(orderId: string, paymentId: string) {
    return store.settleSbpPayment({ orderId, paymentId, rubKopecks: 19900, currency: 'RUB', test: demo });
  }
  return { store, user, inviter, order, bind, settle, advance: (ms: number) => { time += ms; } };
}

test('SBP order snapshots bind currency, amount, method and environment to the idempotency key', t => {
  const f = fixture(t);
  const id = randomUUID(); const order = f.order(id);
  assert.equal(f.order(id).id, order.id);
  assert.equal(order.paymentMethod, 'sbp'); assert.equal(order.rubKopecks, 19900); assert.equal(order.sbpTest, false);
  assert.throws(() => f.store.createOrder(f.user.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: id }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.throws(() => f.store.createOrder(f.user.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID(), paymentMethod: 'sbp', rubKopecks: 19900, sbpTest: true }), { code: 'SBP_MODE_MISMATCH' });
  const demo = f.store.createDemoUser();
  assert.throws(() => f.store.createOrder(demo.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID(), paymentMethod: 'sbp', rubKopecks: 19900, sbpTest: false }), { code: 'SBP_MODE_MISMATCH' });
  assert.equal(f.store.authorizeStarsOrder({ orderId: order.id, queryId: 'q', telegramId: '202', currency: 'XTR', totalAmount: 100 }), false);
  assert.throws(() => f.store.settleStarsPayment({ orderId: order.id, chargeId: 'wrong-method-charge', telegramId: '202', currency: 'XTR', totalAmount: 100 }), { code: 'PAYMENT_MISMATCH' });
  assert.throws(() => f.store.setInvoiceUrl(f.user.id, order.id, 'https://t.me/$fixture'), { code: 'ORDER_NOT_PAYABLE' });
});

test('SBP request bodies are hashed and immutable across retries and timeout recovery', t => {
  const f = fixture(t); const order = f.order();
  const hash = 'a'.repeat(64);
  const first = f.store.registerSbpRequest(f.user.id, order.id, hash);
  f.advance(10000);
  assert.deepEqual(f.store.registerSbpRequest(f.user.id, order.id, hash), first);
  assert.throws(() => f.store.registerSbpRequest(f.user.id, order.id, 'b'.repeat(64)), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.throws(() => f.store.registerSbpRequest(f.inviter.id, order.id, hash), { code: 'ORDER_NOT_FOUND' });
  assert.throws(() => f.store.db.prepare('UPDATE sbp_requests SET request_hash=?').run('b'.repeat(64)), /Append-only/);
  f.advance(30 * 60000); const expired = f.order(); f.advance(30 * 60000);
  assert.throws(() => f.store.registerSbpRequest(f.user.id, expired.id, hash), { code: 'ORDER_NOT_PAYABLE' });
});

test('SBP bindings enforce owner, unique provider ID, safe redirect and immutable environment', t => {
  const f = fixture(t); const order = f.order(); const paymentId = randomUUID();
  assert.throws(() => f.store.bindSbpPayment(f.inviter.id, order.id, { paymentId, confirmationUrl: null, test: false }), { code: 'ORDER_NOT_FOUND' });
  for (const confirmationUrl of ['http://yoomoney.ru/pay', 'https://yoomoney.ru.attacker.test/pay', 'https://user:secret@yoomoney.ru/pay', 'https://evil.test/']) {
    assert.throws(() => f.store.bindSbpPayment(f.user.id, order.id, { paymentId, confirmationUrl, test: false }), { code: 'INVALID_SBP_CONFIRMATION_URL' });
  }
  assert.throws(() => f.store.bindSbpPayment(f.user.id, order.id, { paymentId, confirmationUrl: null, test: true }), { code: 'SBP_PAYMENT_MISMATCH' });
  const binding = f.bind(order.id, paymentId);
  assert.deepEqual(f.bind(order.id, paymentId), binding);
  assert.throws(() => f.bind(order.id), { code: 'SBP_PAYMENT_CONFLICT' });
  assert.throws(() => f.bind(f.order().id, paymentId), { code: 'SBP_PAYMENT_CONFLICT' });
  assert.throws(() => f.store.db.prepare('UPDATE sbp_payments SET payment_id=? WHERE order_id=?').run(randomUUID(), order.id), /immutable/);
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, null);
});

test('verified SBP charges grant exact access and first referral reward only once across Stars and SBP', t => {
  const f = fixture(t); const order = f.order(); const bound = f.bind(order.id);
  assert.equal(f.settle(order.id, bound.paymentId).credited, true);
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, new Date(NOW + 30 * DAY).toISOString());
  assert.equal(f.store.getSubscription(f.inviter.id).expiresAt, new Date(NOW + 7 * DAY).toISOString());
  assert.equal(f.settle(order.id, bound.paymentId).credited, false);
  const stars = f.store.createOrder(f.user.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID() });
  assert.equal(f.store.authorizeStarsOrder({ orderId: stars.id, queryId: 'stars-after-sbp', telegramId: '202', currency: 'XTR', totalAmount: 100 }), true);
  assert.equal(f.store.settleStarsPayment({ orderId: stars.id, chargeId: 'stars-after-sbp', telegramId: '202', currency: 'XTR', totalAmount: 100 }).rewardGranted, false);
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, new Date(NOW + 60 * DAY).toISOString());
  assert.equal(f.store.referralStats(f.inviter.id).bonusDays, 7);
  assert.equal(f.store.listPendingProvisioning().length, 2);
  assert.throws(() => f.store.db.prepare('DELETE FROM sbp_charges').run(), /Append-only/);
});

test('mismatched, unbound and canceled SBP payments never grant access', t => {
  const f = fixture(t); const order = f.order();
  assert.throws(() => f.settle(order.id, randomUUID()), { code: 'SBP_PAYMENT_MISMATCH' });
  const binding = f.bind(order.id);
  const base = { orderId: order.id, paymentId: binding.paymentId, rubKopecks: 19900, currency: 'RUB', test: false };
  for (const mismatch of [{ paymentId: randomUUID() }, { rubKopecks: 19901 }, { rubKopecks: 19900.5 }, { currency: 'XTR' }, { test: true }]) {
    assert.throws(() => f.store.settleSbpPayment({ ...base, ...mismatch }), { code: 'SBP_PAYMENT_MISMATCH' });
  }
  f.store.markSbpCanceled(order.id, binding.paymentId);
  assert.equal(f.store.getOrder(f.user.id, order.id).status, 'failed');
  assert.throws(() => f.settle(order.id, binding.paymentId), { code: 'ORDER_NOT_PAYABLE' });
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, null);
  assert.equal(f.store.referralStats(f.inviter.id).bonusDays, 0);
});

test('test SBP only extends isolated demo access and cannot use demo-confirm or earn referral rewards', t => {
  const f = fixture(t, true); const order = f.order(); const binding = f.bind(order.id);
  assert.throws(() => f.store.confirmDemoOrder(f.user.id, order.id), { code: 'DEMO_REQUIRED' });
  assert.equal(f.settle(order.id, binding.paymentId).credited, true);
  assert.equal(f.store.getSubscription(f.user.id).status, 'demo');
  assert.equal(f.store.getSubscription(f.inviter.id).expiresAt, null);
  assert.equal(f.store.referralStats(f.inviter.id).bonusDays, 0);
  assert.deepEqual(f.store.listPendingProvisioning(), []);
  f.store.markSbpRefundReview({ orderId: order.id, paymentId: binding.paymentId, refundId: randomUUID(), rubKopecks: 19900, currency: 'RUB', test: true });
  assert.equal(f.store.getSubscription(f.user.id).status, 'review');
  assert.deepEqual(f.store.listPendingSuspensions(), []);
});

test('verified partial refunds preserve history and suspend payer and rewarded inviter once', t => {
  const f = fixture(t); const order = f.order(); const binding = f.bind(order.id); f.settle(order.id, binding.paymentId);
  const before = f.store.getSubscription(f.user.id);
  const refund = { orderId: order.id, paymentId: binding.paymentId, refundId: randomUUID(), rubKopecks: 1000, currency: 'RUB', test: false };
  assert.equal(f.store.markSbpRefundReview(refund).reviewRequired, true);
  const version = f.store.getSubscription(f.user.id).version;
  f.store.markSbpRefundReview(refund);
  assert.equal(f.store.getSubscription(f.user.id).version, version);
  assert.equal(f.store.getSubscription(f.user.id).expiresAt, before.expiresAt);
  assert.equal(f.store.getSubscription(f.user.id).status, 'review');
  assert.equal(f.store.getSubscription(f.inviter.id).status, 'review');
  assert.equal(f.store.listPendingSuspensions().length, 2);
  assert.throws(() => f.store.markSbpRefundReview({ ...refund, rubKopecks: 2000 }), { code: 'SBP_REFUND_CONFLICT' });
  assert.throws(() => f.store.markSbpRefundReview({ ...refund, refundId: randomUUID(), rubKopecks: 19900 }), { code: 'SBP_REFUND_MISMATCH' });
  assert.throws(() => f.store.markSbpRefundReview({ ...refund, test: true }), { code: 'SBP_REFUND_MISMATCH' });
  assert.equal(f.settle(order.id, binding.paymentId).credited, false);
  assert.throws(() => f.store.markSbpCanceled(order.id, binding.paymentId), { code: 'SBP_PAYMENT_CONFLICT' });
  assert.throws(() => f.store.db.prepare('DELETE FROM sbp_refund_reviews').run(), /Append-only/);
});

test('billing capabilities are scoped, hashed, expire and retain at most five per account', t => {
  const f = fixture(t); const first = f.store.createBillingAccess(f.user.id, 60);
  assert.equal(f.store.resolveBillingAccess(first.token)?.id, f.user.id);
  assert.equal(f.store.resolveSession(first.token), null);
  const session = f.store.createSession(f.user.id);
  assert.equal(f.store.resolveBillingAccess(session.token), null);
  assert.equal(JSON.stringify(f.store.db.prepare('SELECT * FROM billing_access').all()).includes(first.token), false);
  for (let i = 0; i < 5; i++) f.store.createBillingAccess(f.user.id);
  assert.equal(f.store.resolveBillingAccess(first.token), null);
  const last = f.store.createBillingAccess(f.user.id, 60);
  f.advance(60000);
  assert.equal(f.store.resolveBillingAccess(last.token), null);
  assert.equal(f.store.resolveBillingAccess('invalid'), null);
});

test('additive migration preserves existing Stars orders and safely reopens the database', t => {
  const directory = mkdtempSync(join(tmpdir(), 'nova-sbp-migration-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'legacy.sqlite');
  const original = new Store(path);
  const user = original.upsertTelegramUser({ telegramId: '404', name: 'Legacy customer' });
  const order = original.createOrder(user.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID() });
  original.close();
  const legacy = new DatabaseSync(path);
  legacy.exec('ALTER TABLE orders DROP COLUMN payment_method; ALTER TABLE orders DROP COLUMN rub_kopecks; ALTER TABLE orders DROP COLUMN sbp_test;');
  legacy.close();
  const reopened = new Store(path);
  try {
    const migrated = reopened.getOrder(user.id, order.id);
    assert.equal(migrated.paymentMethod, 'stars'); assert.equal(migrated.rubKopecks, null); assert.equal(migrated.sbpTest, null);
    assert.equal(reopened.authorizeStarsOrder({ orderId: order.id, queryId: 'legacy-query', telegramId: '404', currency: 'XTR', totalAmount: 100 }), true);
    assert.equal(reopened.settleStarsPayment({ orderId: order.id, chargeId: 'legacy-charge', telegramId: '404', currency: 'XTR', totalAmount: 100 }).credited, true);
  } finally { reopened.close(); }
});

test('Stars-first purchases do not earn another referral award when followed by SBP', t => {
  const f = fixture(t);
  const stars = f.store.createOrder(f.user.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID() });
  assert.equal(f.store.authorizeStarsOrder({ orderId: stars.id, queryId: 'stars-first', telegramId: '202', currency: 'XTR', totalAmount: 100 }), true);
  assert.equal(f.store.settleStarsPayment({ orderId: stars.id, chargeId: 'stars-first', telegramId: '202', currency: 'XTR', totalAmount: 100 }).rewardGranted, true);
  const order = f.order(); const binding = f.bind(order.id);
  assert.equal(f.settle(order.id, binding.paymentId).rewardGranted, false);
  assert.equal(f.store.referralStats(f.inviter.id).bonusDays, 7);
});

test('authoritative aggregate refunds suspend access before individual callbacks and remain replay-safe', t => {
  const f = fixture(t); const order = f.order(); const binding = f.bind(order.id); f.settle(order.id, binding.paymentId);
  const review = { orderId: order.id, paymentId: binding.paymentId, rubKopecks: 1000, currency: 'RUB', test: false };
  assert.throws(() => f.store.reviewSbpRefundedPayment({ ...review, rubKopecks: 20000 }), { code: 'SBP_REFUND_MISMATCH' });
  assert.equal(f.store.reviewSbpRefundedPayment(review).reviewRequired, true);
  const version = f.store.getSubscription(f.user.id).version;
  f.store.reviewSbpRefundedPayment({ ...review, rubKopecks: 2000 });
  f.store.markSbpRefundReview({ ...review, refundId: randomUUID() });
  assert.equal(f.store.getSubscription(f.user.id).version, version);
  assert.equal(f.store.getSubscription(f.user.id).status, 'review');
  assert.equal(f.store.listPendingSuspensions().length, 2);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM sbp_payment_reviews').get()!.n, 1);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM sbp_refund_reviews').get()!.n, 1);
});
