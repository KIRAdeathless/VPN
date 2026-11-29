import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import type { User, Order } from '../server/store.js';
import { Provisioner } from '../server/provisioner.js';
import type { VpnProvider } from '../server/provisioner.js';
import type { EnsureVpnUser, VpnUser } from '../server/vpn-provider.js';

const DAY = 86_400_000;
function result(input: EnsureVpnUser): VpnUser {
  return { id: 17, username: input.username, expiresAt: input.expiresAt, status: 'ACTIVE',
    subscriptionUrl: 'https://provider.example.test/sub/fixture-private-key',
    usedTrafficBytes: 512, totalTrafficBytes: input.trafficLimitBytes, deviceLimit: input.deviceLimit };
}
class FakeProvider implements VpnProvider {
  enabled = true;
  calls: EnsureVpnUser[] = [];
  suspended: string[] = [];
  ensure: (input: EnsureVpnUser) => Promise<VpnUser> = async input => result(input);
  suspend: (name: string) => Promise<void> = async () => undefined;
  async ensureUser(input: EnsureVpnUser): Promise<VpnUser> { this.calls.push({ ...input }); return this.ensure(input); }
  async getUser(): Promise<VpnUser | null> { return null; }
  async suspendUser(input: { username: string }): Promise<void> { this.suspended.push(input.username); await this.suspend(input.username); }
}
function fixture(t: test.TestContext) {
  let now = Date.now();
  const store = new Store(':memory:', { now: () => now });
  const provider = new FakeProvider();
  const workers: Provisioner[] = [];
  const worker = (enabled = true) => { const next = new Provisioner(store, provider, enabled); workers.push(next); return next; };
  t.after(async () => { for (const current of workers) await current.close(); store.close(); });
  return { store, provider, worker, advance: (ms: number) => { now += ms; } };
}
function pay(store: Store, user?: User) {
  const customer = user ?? store.upsertTelegramUser({ telegramId: '123456', name: 'Fixture' });
  const order = store.createOrder(customer.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID() });
  const chargeId = randomUUID();
  assert.equal(store.authorizeStarsOrder({ orderId: order.id, queryId: randomUUID(), telegramId: customer.telegramId!, currency: 'XTR', totalAmount: order.stars }), true);
  store.settleStarsPayment({ orderId: order.id, chargeId, telegramId: customer.telegramId!, currency: 'XTR', totalAmount: order.stars });
  return { user: customer, order, chargeId };
}
function refund(store: Store, paid: { user: User; order: Order; chargeId: string }) {
  store.markStarsRefundReview({ chargeId: paid.chargeId, telegramId: paid.user.telegramId!, currency: 'XTR', totalAmount: paid.order.stars });
}
function gate() {
  let release!: () => void;
  let entered!: () => void;
  return { wait: new Promise<void>(resolve => { release = resolve; }), started: new Promise<void>(resolve => { entered = resolve; }),
    release: () => release(), entered: () => entered() };
}

test('a paid outbox job uses absolute entitlement, marks ready only after success and is not replayed', async t => {
  const f = fixture(t); const paid = pay(f.store); const expected = f.store.getSubscription(paid.user.id).expiresAt;
  const worker = f.worker();
  await worker.flush();
  assert.equal(f.provider.calls.length, 1);
  assert.equal(f.provider.calls[0]?.expiresAt, expected);
  assert.equal(f.provider.calls[0]?.telegramId, Number(paid.user.telegramId));
  assert.equal(f.store.getSubscription(paid.user.id).provisionState, 'ready');
  assert.equal(f.store.getSubscription(paid.user.id).usedTrafficBytes, 512);
  assert.equal(f.store.listPendingProvisioning().length, 0);
  await worker.flush();
  assert.equal(f.provider.calls.length, 1);
});

test('provider errors remain durable, sanitized and retry the same expiration after restart', async t => {
  const f = fixture(t); const { user } = pay(f.store); const worker = f.worker();
  f.provider.ensure = async () => { throw Object.assign(new Error('secret-provider-token and https://provider.example.test/sub/key'), { code: 'https://secret.example' }); };
  await worker.flush();
  const failed = f.store.getSubscription(user.id);
  assert.equal(failed.provisionState, 'error');
  assert.equal(failed.lastError, 'VPN_PROVIDER_UNAVAILABLE');
  assert.equal(failed.providerSubscriptionUrl, null);
  assert.equal(f.store.listPendingProvisioning().length, 0, 'backoff prevents immediate retry');
  const firstExpiry = f.provider.calls[0]?.expiresAt;
  await worker.close();
  f.advance(10_001);
  f.provider.ensure = async input => result(input);
  await f.worker().flush();
  assert.equal(f.provider.calls.length, 2);
  assert.equal(f.provider.calls[1]?.expiresAt, firstExpiry);
  assert.equal(f.store.getSubscription(user.id).provisionState, 'ready');
});

test('concurrent flush calls share one in-flight provisioning operation', async t => {
  const f = fixture(t); pay(f.store); const barrier = gate(); const worker = f.worker();
  f.provider.ensure = async input => { barrier.entered(); await barrier.wait; return result(input); };
  const first = worker.flush(); const second = worker.flush();
  try {
    await barrier.started;
    assert.equal(first, second);
    assert.equal(f.provider.calls.length, 1);
  } finally { barrier.release(); }
  await Promise.all([first, second]);
  assert.equal(f.provider.calls.length, 1);
});

test('demo users, disabled application provisioning and unconfigured providers never create VPN accounts', async t => {
  const f = fixture(t); const demo = f.store.createDemoUser();
  const demoOrder = f.store.createOrder(demo.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID() });
  f.store.confirmDemoOrder(demo.id, demoOrder.id);
  await f.worker().flush();
  assert.equal(f.provider.calls.length, 0);
  pay(f.store);
  await f.worker(false).flush();
  assert.equal(f.provider.calls.length, 0);
  f.provider.enabled = false;
  await f.worker().flush();
  assert.equal(f.provider.calls.length, 0);
  assert.equal(f.store.listPendingProvisioning().length, 1);
});

test('refund during a provider request suspends the actual provider account and cannot publish its returned URL', async t => {
  const f = fixture(t); const paid = pay(f.store); const barrier = gate(); const worker = f.worker();
  f.provider.ensure = async input => { barrier.entered(); await barrier.wait; return result(input); };
  const work = worker.flush();
  try { await barrier.started; refund(f.store, paid); }
  finally { barrier.release(); }
  await work;
  const subscription = f.store.getSubscription(paid.user.id);
  assert.equal(subscription.status, 'review');
  assert.equal(subscription.providerSubscriptionUrl, null);
  assert.equal(subscription.provisionState, 'error');
  assert.deepEqual(f.provider.suspended, [subscription.providerUsername]);
  assert.equal(f.store.listPendingSuspensions().length, 0);
});

test('refund suspension retries durably and takes priority over another customer provision', async t => {
  const f = fixture(t); const paid = pay(f.store); const worker = f.worker();
  await worker.flush(); refund(f.store, paid);
  let fail = true;
  const events: string[] = [];
  f.provider.suspend = async () => { events.push('suspend'); if (fail) throw new Error('private secret'); };
  const other = f.store.upsertTelegramUser({ telegramId: '222333', name: 'Other' }); pay(f.store, other);
  f.provider.ensure = async input => { events.push('provision'); return result(input); };
  await worker.flush();
  assert.deepEqual(events, ['suspend', 'provision']);
  assert.equal(f.store.getSubscription(paid.user.id).status, 'review');
  assert.equal(f.store.getSubscription(paid.user.id).providerSubscriptionUrl !== null, true, 'cached metadata does not mean gateway access');
  assert.equal(f.store.listPendingSuspensions().length, 0, 'failed suspension is held in backoff');
  f.advance(10_001); fail = false;
  await worker.flush();
  assert.equal(f.store.listPendingSuspensions().length, 0);
  assert.equal(f.store.getSubscription(paid.user.id).providerSubscriptionUrl, null);
  assert.equal(f.provider.suspended.length, 2);
});

test('stale provider expiry never marks a subscription ready and its job remains retryable', async t => {
  const f = fixture(t); const { user } = pay(f.store);
  f.provider.ensure = async input => ({ ...result(input), expiresAt: new Date(Date.parse(input.expiresAt) - DAY).toISOString() });
  await f.worker().flush();
  const subscription = f.store.getSubscription(user.id);
  assert.equal(subscription.provisionState, 'error');
  assert.equal(subscription.lastError, 'PROVIDER_STATE_MISMATCH');
  assert.equal(subscription.providerSubscriptionUrl, null);
  assert.notEqual(subscription.status, 'active');
});

test('renewal arriving during provisioning keeps the newer outbox version and retries its absolute expiry', async t => {
  const f = fixture(t); const firstPayment = pay(f.store); const barrier = gate(); const worker = f.worker();
  f.provider.ensure = async input => { barrier.entered(); await barrier.wait; return result(input); };
  const work = worker.flush();
  try { await barrier.started; pay(f.store, firstPayment.user); }
  finally { barrier.release(); }
  await work;
  assert.notEqual(f.store.getSubscription(firstPayment.user.id).provisionState, 'ready');
  assert.equal(f.store.listPendingProvisioning().length, 1);
  f.provider.ensure = async input => result(input);
  await worker.flush();
  assert.equal(f.provider.calls.length, 2);
  assert.equal(Date.parse(f.provider.calls[1]!.expiresAt) - Date.parse(f.provider.calls[0]!.expiresAt), 30 * DAY);
  assert.equal(f.store.getSubscription(firstPayment.user.id).provisionState, 'ready');
});
