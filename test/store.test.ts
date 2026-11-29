import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import type { Order, User } from '../server/store.js';

const DAY = 86_400_000;
function fixture(t: test.TestContext) {
  let now = 1_800_000_000_000;
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  return { store, now: () => now, advance: (ms: number) => { now += ms; } };
}
function user(store: Store, id = '100', referralCode?: string): User {
  return store.upsertTelegramUser({ telegramId: id, name: `Игрок ${id}`, ...(referralCode ? { referralCode } : {}) });
}
function order(store: Store, userId: string, overrides: Partial<Parameters<Store['createOrder']>[1]> = {}): Order {
  return store.createOrder(userId, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID(), ...overrides });
}
function pay(store: Store, customer: User, purchase: Order, chargeId = randomUUID()) {
  assert.equal(store.authorizeStarsOrder({ orderId: purchase.id, queryId: `query-${purchase.id}`, telegramId: customer.telegramId!, currency: 'XTR', totalAmount: purchase.stars }), true);
  return store.settleStarsPayment({ orderId: purchase.id, chargeId, telegramId: customer.telegramId!, currency: 'XTR', totalAmount: purchase.stars });
}

test('inviter binds only on creation, is immutable, and never crosses live/demo identities', t => {
  const { store } = fixture(t);
  const first = user(store, '100'); const other = user(store, '200');
  const referred = user(store, '300', first.referralCode);
  assert.equal(referred.inviterId, first.id);
  assert.equal(user(store, '300', other.referralCode).inviterId, first.id);
  assert.equal(user(store, '100', first.referralCode).inviterId, null);
  assert.throws(() => store.db.prepare('UPDATE users SET inviter_id=? WHERE id=?').run(other.id, referred.id), /immutable/);
  const demo = store.createDemoUser({ referralCode: first.referralCode });
  assert.equal(demo.inviterId, null);
  const demoFriend = store.createDemoUser({ referralCode: demo.referralCode });
  assert.equal(demoFriend.inviterId, demo.id);
  assert.equal(user(store, '400', demo.referralCode).inviterId, null);
  assert.equal(store.referralStats(first.id).invitedCount, 1);
});

test('sessions are opaque hashed, bounded per user, expire, and can be revoked', t => {
  const f = fixture(t); const customer = user(f.store);
  const sessions = Array.from({ length: 6 }, () => f.store.createSession(customer.id, 60));
  assert.equal(f.store.resolveSession(sessions[0]!.token), null);
  const latest = sessions.at(-1)!;
  assert.equal(f.store.resolveSession(latest.token)?.id, customer.id);
  assert.equal(f.store.db.prepare('SELECT 1 FROM sessions WHERE token_hash=?').get(latest.token), undefined);
  assert.equal(f.store.resolveSession('invalid'), null);
  f.store.revokeSession(latest.token);
  assert.equal(f.store.resolveSession(latest.token), null);
  f.advance(60_001);
  assert.equal(f.store.resolveSession(sessions[4]!.token), null);
});

test('order owner and immutable server price bind idempotency; pending invoices do not grant access', t => {
  const { store } = fixture(t); const customer = user(store); const another = user(store, '200');
  const purchase = order(store, customer.id);
  assert.deepEqual(order(store, customer.id, { requestId: purchase.requestId }), purchase);
  assert.throws(() => order(store, customer.id, { requestId: purchase.requestId, stars: 1 }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.throws(() => store.getOrder(another.id, purchase.id), { code: 'ORDER_NOT_FOUND' });
  assert.equal(store.getSubscription(customer.id).status, 'none');
  assert.equal(store.listPendingProvisioning().length, 0);
  for (const days of [0, 0.5, NaN, 3661]) assert.throws(() => order(store, customer.id, { days }));
});

test('precheckout binds payer, currency, amount, expiry and a single checkout query', t => {
  const f = fixture(t); const customer = user(f.store); const purchase = order(f.store, customer.id);
  const query = { orderId: purchase.id, queryId: 'checkout-fixture', telegramId: customer.telegramId!, currency: 'XTR', totalAmount: purchase.stars };
  for (const change of [{ telegramId: '999' }, { currency: 'USD' }, { totalAmount: 99 }]) assert.equal(f.store.authorizeStarsOrder({ ...query, ...change }), false);
  assert.equal(f.store.authorizeStarsOrder(query), true);
  assert.equal(f.store.authorizeStarsOrder(query), true);
  assert.equal(f.store.authorizeStarsOrder({ ...query, queryId: 'second-checkout' }), false);
  const expired = order(f.store, customer.id); f.advance(30 * 60_000);
  assert.equal(f.store.authorizeStarsOrder({ ...query, orderId: expired.id, queryId: 'expired-checkout' }), false);
});

test('verified paid receipt grants absolute expiry and exactly one referral bonus atomically', t => {
  const f = fixture(t); const inviter = user(f.store); const customer = user(f.store, '200', inviter.referralCode);
  const purchase = order(f.store, customer.id); const charge = 'charge-fixture-1';
  assert.equal(pay(f.store, customer, purchase, charge).rewardGranted, true);
  assert.equal(Date.parse(f.store.getSubscription(customer.id).expiresAt!), f.now() + 30 * DAY);
  assert.equal(Date.parse(f.store.getSubscription(inviter.id).expiresAt!), f.now() + 7 * DAY);
  assert.deepEqual(f.store.referralStats(inviter.id), { code: inviter.referralCode, invitedCount: 1, qualifiedCount: 1, bonusDays: 7 });
  assert.equal(f.store.listPendingProvisioning().length, 2);
  const replay = f.store.settleStarsPayment({ orderId: purchase.id, chargeId: charge, telegramId: customer.telegramId!, currency: 'XTR', totalAmount: purchase.stars });
  assert.equal(replay.credited, false);
  assert.equal(f.store.referralStats(inviter.id).bonusDays, 7);
  assert.throws(() => f.store.settleStarsPayment({ orderId: purchase.id, chargeId: 'different-charge', telegramId: customer.telegramId!, currency: 'XTR', totalAmount: purchase.stars }), { code: 'PAYMENT_RECEIPT_CONFLICT' });
  const renewal = order(f.store, customer.id);
  assert.equal(pay(f.store, customer, renewal).rewardGranted, false);
  assert.equal(Date.parse(f.store.getSubscription(customer.id).expiresAt!), f.now() + 60 * DAY);
  assert.equal(f.store.referralStats(inviter.id).bonusDays, 7);
  assert.equal((f.store.db.prepare('SELECT count(*) AS n FROM stars_charges').get() as { n: number }).n, 2);
  assert.throws(() => f.store.db.prepare('DELETE FROM referral_rewards').run(), /Append-only/);
  assert.throws(() => f.store.db.prepare('UPDATE entitlement_events SET days=999').run(), /Append-only/);
});

test('unapproved, cross-user and wrong-amount payments cannot change entitlement', t => {
  const { store } = fixture(t); const customer = user(store); const purchase = order(store, customer.id);
  const payment = { orderId: purchase.id, chargeId: 'unapproved-charge', telegramId: customer.telegramId!, currency: 'XTR', totalAmount: purchase.stars };
  assert.throws(() => store.settleStarsPayment(payment), { code: 'PAYMENT_NOT_AUTHORIZED' });
  for (const change of [{ telegramId: '999' }, { currency: 'USD' }, { totalAmount: 99 }]) assert.throws(() => store.settleStarsPayment({ ...payment, ...change }), { code: 'PAYMENT_MISMATCH' });
  assert.equal(store.getSubscription(customer.id).expiresAt, null);
  assert.equal(store.listPendingProvisioning().length, 0);
});

test('demo checkout is explicit, owner-bound, idempotent and creates no live rewards or provider jobs', t => {
  const { store } = fixture(t); const liveInviter = user(store); const demo = store.createDemoUser({ referralCode: liveInviter.referralCode });
  const purchase = order(store, demo.id);
  assert.equal(store.confirmDemoOrder(demo.id, purchase.id).credited, true);
  assert.equal(store.confirmDemoOrder(demo.id, purchase.id).credited, false);
  assert.equal(store.getSubscription(demo.id).status, 'demo');
  assert.equal(store.getSubscription(demo.id).providerSubscriptionUrl, null);
  assert.equal(store.listPendingProvisioning().length, 0);
  assert.equal(store.referralStats(liveInviter.id).bonusDays, 0);
  const live = order(store, liveInviter.id);
  assert.throws(() => store.confirmDemoOrder(liveInviter.id, live.id), { code: 'DEMO_REQUIRED' });
  assert.equal(store.authorizeStarsOrder({ orderId: purchase.id, queryId: 'demo-attempt', telegramId: '999', currency: 'XTR', totalAmount: purchase.stars }), false);
});

test('provisioning refuses stale snapshots, backs off failures and only records genuine configured access', t => {
  const f = fixture(t); const customer = user(f.store); pay(f.store, customer, order(f.store, customer.id));
  const old = f.store.listPendingProvisioning()[0]!;
  pay(f.store, customer, order(f.store, customer.id));
  const result = { id: 1, username: old.providerUsername, subscriptionUrl: 'https://subscriptions.example.test/private-token', expiresAt: old.expiresAt,
    status: 'ACTIVE', usedTrafficBytes: 123, totalTrafficBytes: 0, deviceLimit: 3 };
  assert.equal(f.store.markProvisioned(old, result), false);
  const current = f.store.listPendingProvisioning()[0]!;
  f.store.markProvisionFailed(current, 'secret-bearing lower-case message');
  assert.equal(f.store.getSubscription(customer.id).lastError, 'PROVIDER_UNAVAILABLE');
  assert.equal(f.store.listPendingProvisioning().length, 0);
  f.advance(10_001);
  assert.equal(f.store.listPendingProvisioning().length, 1);
  assert.equal(f.store.markProvisioned(current, { ...result, expiresAt: current.expiresAt }), true);
  assert.equal(f.store.getSubscription(customer.id).status, 'active');
  assert.equal(f.store.getSubscription(customer.id).usedTrafficBytes, 123);
  assert.equal(f.store.listPendingProvisioning().length, 0);
});

test('refund preserves time and immutable receipt history while queuing payer and inviter suspension', t => {
  const f = fixture(t); const inviter = user(f.store); const customer = user(f.store, '200', inviter.referralCode); const purchase = order(f.store, customer.id);
  pay(f.store, customer, purchase, 'refunded-charge');
  const before = f.store.getSubscription(customer.id).expiresAt;
  const oldJob = f.store.listPendingProvisioning().find(job => job.userId === customer.id)!;
  const event = { chargeId: 'refunded-charge', telegramId: customer.telegramId!, currency: 'XTR', totalAmount: purchase.stars };
  f.store.markStarsRefundReview(event); f.store.markStarsRefundReview(event);
  assert.equal(f.store.getSubscription(customer.id).expiresAt, before);
  assert.equal(f.store.getSubscription(customer.id).status, 'review');
  assert.equal(f.store.listPendingProvisioning().length, 0);
  assert.equal(f.store.markProvisioned(oldJob, { id: 1, username: oldJob.providerUsername, subscriptionUrl: 'https://sub.example.test/private', expiresAt: oldJob.expiresAt, status: 'ACTIVE', usedTrafficBytes: 0, totalTrafficBytes: 0, deviceLimit: 3 }), false);
  assert.deepEqual(new Set(f.store.listPendingSuspensions().map(job => job.userId)), new Set([customer.id, inviter.id]));
  const suspension = f.store.listPendingSuspensions()[0]!;
  f.store.markSuspensionFailed(suspension, 'PROVIDER_UNAVAILABLE');
  assert.equal(f.store.listPendingSuspensions().length, 1);
  f.advance(10_001); assert.equal(f.store.listPendingSuspensions().length, 2);
  for (const job of f.store.listPendingSuspensions()) f.store.markSuspended(job);
  assert.equal(f.store.listPendingSuspensions().length, 0);
  assert.equal((f.store.db.prepare('SELECT count(*) AS n FROM stars_charges').get() as { n: number }).n, 1);
  assert.equal((f.store.db.prepare('SELECT count(*) AS n FROM refund_reviews').get() as { n: number }).n, 1);
});

test('paid access, referral binding and pending provisioning survive restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-store-')); const path = join(dir, 'db.sqlite'); let store = new Store(path);
  try {
    const inviter = user(store); const customer = user(store, '200', inviter.referralCode); pay(store, customer, order(store, customer.id));
    const subscription = store.getSubscription(customer.id); const token = store.createSession(customer.id).token;
    store.close(); store = new Store(path);
    assert.deepEqual(store.getSubscription(customer.id), subscription);
    assert.equal(store.resolveSession(token)?.id, customer.id);
    assert.equal(store.referralStats(inviter.id).bonusDays, 7);
    assert.equal(store.listPendingProvisioning().length, 2);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
