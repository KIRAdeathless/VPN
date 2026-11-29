import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import type { User } from '../server/store.js';
import { Connections } from '../server/connections.js';
import { loadConfig } from '../server/config.js';

const PROVIDER_URL = 'https://provider.example.test/sub/private-provider-credential';
function fixture(t: test.TestContext) {
  const store = new Store(':memory:');
  const config = { ...loadConfig({ DB_PATH: ':memory:' }), demoMode: false,
    appUrl: 'https://vpn.example.test', appSecret: 'fixture-signing-secret-for-connections-32' };
  const connections = new Connections(store, config, true);
  t.after(() => store.close());
  return { store, config, connections };
}
function paidReady(store: Store, telegramId = '123456') {
  const user = store.upsertTelegramUser({ telegramId, name: 'Fixture User' });
  const order = store.createOrder(user.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID() });
  const chargeId = randomUUID();
  assert.equal(store.authorizeStarsOrder({ orderId: order.id, queryId: randomUUID(), telegramId, currency: 'XTR', totalAmount: order.stars }), true);
  store.settleStarsPayment({ orderId: order.id, chargeId, telegramId, currency: 'XTR', totalAmount: order.stars });
  const job = store.listPendingProvisioning().find(item => item.userId === user.id)!;
  store.markProvisioned(job, { id: 1, username: job.providerUsername, subscriptionUrl: PROVIDER_URL,
    expiresAt: job.expiresAt, status: 'ACTIVE', usedTrafficBytes: 0, totalTrafficBytes: 0 });
  return { user, order, chargeId };
}
function tokenOf(url: string | undefined): string {
  assert.ok(url);
  const token = new URL(url).pathname.split('/').at(-1)!;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  return token;
}

test('Happ links use opaque stable per-user gateway credentials without Telegram IDs or provider URLs', t => {
  const { store, connections } = fixture(t);
  const { user } = paidReady(store);
  const state = connections.publicState(user);
  assert.equal(state.ready, true);
  assert.ok(state.subscriptionUrl?.startsWith('https://vpn.example.test/s/'));
  assert.equal(state.happUrl, `happ://add/${state.subscriptionUrl}`);
  assert.deepEqual(connections.publicState(user), state);
  const encoded = JSON.stringify(state);
  assert.ok(!encoded.includes(user.telegramId!));
  assert.ok(!encoded.includes(user.id));
  assert.ok(!encoded.includes('provider.example.test'));
  assert.ok(!encoded.includes('private-provider-credential'));
  const token = tokenOf(state.subscriptionUrl);
  assert.equal(connections.resolve(token)?.user.id, user.id);
  assert.equal(connections.resolve(token)?.providerUrl, PROVIDER_URL);
  const stored = store.db.prepare('SELECT token_hash FROM subscription_access WHERE user_id=?').get(user.id) as { token_hash: string };
  assert.notEqual(stored.token_hash, token);
  assert.match(stored.token_hash, /^[a-f0-9]{64}$/);
  const other = paidReady(store, '234567').user;
  const otherToken = tokenOf(connections.publicState(other).subscriptionUrl);
  assert.notEqual(otherToken, token);
  assert.equal(connections.resolve(otherToken)?.user.id, other.id);
});

test('gateway tokens fail closed when malformed, unknown, expired, unconfigured or in demo mode', t => {
  const { store, config, connections } = fixture(t);
  const { user } = paidReady(store);
  const token = tokenOf(connections.publicState(user).subscriptionUrl);
  for (const invalid of [undefined, null, [], {}, '', '../token', 'a'.repeat(42), 'a'.repeat(44), 'a'.repeat(43)]) {
    assert.equal(connections.resolve(invalid), null);
  }
  const unavailable = new Connections(store, config, false);
  assert.equal(unavailable.publicState(user).ready, false);
  assert.equal(unavailable.resolve(token), null);
  const demo = new Connections(store, { ...config, demoMode: true }, true);
  assert.equal(demo.publicState(user).ready, false);
  assert.equal(demo.resolve(token), null);
  store.db.prepare('UPDATE subscriptions SET expires_at=? WHERE user_id=?').run(Date.now() - 1, user.id);
  assert.equal(connections.publicState(user).ready, false);
  assert.equal(connections.resolve(token), null);
});

test('demo identities and not-yet-provisioned subscriptions never receive real configuration URLs', t => {
  const { store, connections } = fixture(t);
  const demo = store.createDemoUser();
  const order = store.createOrder(demo.id, { planId: 'month', days: 30, stars: 100, deviceLimit: 3, requestId: randomUUID() });
  store.confirmDemoOrder(demo.id, order.id);
  assert.equal(connections.publicState(demo).ready, false);
  assert.equal(connections.publicState(demo).subscriptionUrl, undefined);
  const user = store.upsertTelegramUser({ telegramId: '777888', name: 'Pending' });
  assert.equal(connections.publicState(user).ready, false);
  assert.equal((store.db.prepare('SELECT count(*) AS n FROM subscription_access').get() as { n: number }).n, 0);
});

test('payment review immediately revokes the gateway while retaining a durable provider-suspension job', t => {
  const { store, connections } = fixture(t);
  const { user, order, chargeId } = paidReady(store);
  const token = tokenOf(connections.publicState(user).subscriptionUrl);
  store.markStarsRefundReview({ chargeId, telegramId: user.telegramId!, currency: 'XTR', totalAmount: order.stars });
  const state = connections.publicState(user);
  assert.equal(state.ready, false);
  assert.equal(state.subscriptionUrl, undefined);
  assert.equal(connections.resolve(token), null);
  assert.equal(store.listPendingSuspensions()[0]?.userId, user.id);
});

test('signing-key rotation invalidates previously issued tokens before authenticated reissuance', t => {
  const { store, config, connections } = fixture(t);
  const { user } = paidReady(store);
  const oldToken = tokenOf(connections.publicState(user).subscriptionUrl);
  const rotated = new Connections(store, { ...config, appSecret: 'different-fixture-signing-key-at-least-32' }, true);
  assert.equal(rotated.resolve(oldToken), null);
  const newToken = tokenOf(rotated.publicState(user).subscriptionUrl);
  assert.notEqual(newToken, oldToken);
  assert.equal(rotated.resolve(oldToken), null);
  assert.equal(rotated.resolve(newToken)?.user.id, user.id);
  assert.equal(connections.resolve(newToken), null);
});
