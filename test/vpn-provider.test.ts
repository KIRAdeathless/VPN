import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderError, RemnawaveProvider } from '../server/vpn-provider.js';

const TOKEN = 'private-provider-token-for-local-tests';
const SQUAD = '6f082b55-60e0-43f5-9d28-f8d852c13bc7';
const NAME = 'u_local_test';
const EXPIRY = '2030-05-20T10:00:00.000Z';
const input = { username: NAME, telegramId: 123456, expiresAt: EXPIRY, deviceLimit: 3, trafficLimitBytes: 100_000_000_000 };

function remote(overrides: Record<string, unknown> = {}) {
  return {
    id: 17, username: NAME, subscriptionUrl: 'https://sub.example.test/credential',
    expireAt: EXPIRY, status: 'ACTIVE', trafficLimitBytes: input.trafficLimitBytes,
    hwidDeviceLimit: 3, userTraffic: { usedTrafficBytes: 1500 },
    // These private SDK fields must never escape in the public DTO.
    vlessUuid: 'provider-secret', trojanPassword: 'provider-secret',
    ...overrides,
  };
}
function response(value: unknown, status = 200) {
  return new Response(JSON.stringify({ response: value }), { status, headers: { 'content-type': 'application/json' } });
}
function provider(fetchFn: typeof globalThis.fetch, changes: Partial<ConstructorParameters<typeof RemnawaveProvider>[0]> = {}) {
  return new RemnawaveProvider({ baseUrl: 'https://panel.example.test', apiToken: TOKEN, squadIds: [SQUAD], subscriptionHosts: ['sub.example.test'], fetchFn, ...changes });
}

test('provider is unavailable without explicit configuration and rejects unsafe configuration', async () => {
  let calls = 0;
  const adapter = provider(async () => { calls++; return response(remote()); }, { apiToken: '' });
  assert.equal(adapter.enabled, false);
  await assert.rejects(() => adapter.ensureUser(input), { code: 'VPN_PROVIDER_NOT_CONFIGURED' });
  assert.equal(calls, 0);
  for (const baseUrl of ['http://panel.example.test', 'https://user:pass@panel.example.test', 'https://panel.example.test?token=unsafe', 'https://panel.example.test/#fragment']) {
    assert.throws(() => provider(async () => response(remote()), { baseUrl }), { code: 'VPN_PROVIDER_CONFIGURATION' });
  }
  assert.throws(() => provider(async () => response(remote()), { squadIds: ['invalid'] }), { code: 'VPN_PROVIDER_CONFIGURATION' });
});

test('v3 create first resolves username, uses numeric response id and exposes only the bounded DTO', async () => {
  const calls: { url: URL; init: RequestInit | undefined }[] = [];
  const adapter = provider(async (url, init) => {
    calls.push({ url: new URL(String(url)), init });
    return init?.method === 'GET' ? response(null, 404) : response(remote(), 201);
  });
  const user = await adapter.ensureUser(input);
  assert.deepEqual(calls.map(call => [call.init?.method, call.url.pathname]), [['GET', `/api/users/by-username/${NAME}`], ['POST', '/api/users']]);
  assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), {
    username: NAME, status: 'ACTIVE', expireAt: EXPIRY, trafficLimitBytes: input.trafficLimitBytes,
    hwidDeviceLimit: 3, activeInternalSquads: [SQUAD], telegramId: 123456,
  });
  assert.equal(user.id, 17);
  assert.equal(user.expiresAt, EXPIRY);
  assert.equal(user.usedTrafficBytes, 1500);
  assert.equal(Object.hasOwn(user, 'vlessUuid'), false);
  assert.equal(Object.hasOwn(user, 'trojanPassword'), false);
  for (const call of calls) {
    assert.equal(new Headers(call.init?.headers).get('authorization'), `Bearer ${TOKEN}`);
    assert.equal(call.init?.redirect, 'manual');
    assert.ok(call.init?.signal);
  }
});

test('repeated provisioning writes the same absolute expiration and does not call additive extend', async () => {
  const writes: Record<string, unknown>[] = [];
  const adapter = provider(async (url, init) => {
    assert.ok(!String(url).includes('/actions/extend'));
    if (init?.method === 'PATCH') writes.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return response(remote());
  });
  await adapter.ensureUser(input);
  await adapter.ensureUser(input);
  assert.equal(writes.length, 2);
  assert.equal(writes[0]?.id, 17);
  assert.equal(Object.hasOwn(writes[0] ?? {}, 'username'), false);
  assert.equal(writes[0]?.expireAt, EXPIRY);
  assert.deepEqual(writes[0], writes[1]);
});

test('unknown POST outcome recovers by stable username before retrying creation', async () => {
  let created = false;
  let posts = 0;
  let patches = 0;
  const adapter = provider(async (_url, init) => {
    if (init?.method === 'GET') return created ? response(remote()) : response(null, 404);
    if (init?.method === 'POST') {
      posts++; created = true;
      throw new Error(`Connection lost to https://panel.example.test with ${TOKEN}`);
    }
    patches++; return response(remote());
  });
  await assert.rejects(() => adapter.ensureUser(input), error => error instanceof ProviderError && !error.message.includes(TOKEN));
  const user = await adapter.ensureUser(input);
  assert.equal(user.id, 17);
  assert.equal(posts, 1);
  assert.equal(patches, 1);
});

test('getUser reports actual provider status and counters without mutating it', async () => {
  const adapter = provider(async (_url, init) => {
    assert.equal(init?.method, 'GET');
    return response(remote({ status: 'LIMITED', trafficLimitBytes: 8000, hwidDeviceLimit: null, userTraffic: { usedTrafficBytes: 8000 } }));
  });
  const user = await adapter.getUser({ username: NAME });
  assert.equal(user?.status, 'LIMITED');
  assert.equal(user?.usedTrafficBytes, 8000);
  assert.equal(user?.totalTrafficBytes, 8000);
  assert.equal(user?.deviceLimit, 0);
});

test('redirects and subscription-host substitution fail closed without exposing secrets', async () => {
  const redirected = provider(async () => new Response(null, { status: 302, headers: { location: `https://evil.example.test/?token=${TOKEN}` } }));
  await assert.rejects(() => redirected.getUser({ username: NAME }), { code: 'VPN_PROVIDER_REDIRECT_REJECTED' });
  const substituted = provider(async () => response(remote({ subscriptionUrl: 'https://evil.example.test/secret' })));
  await assert.rejects(() => substituted.getUser({ username: NAME }), error => error instanceof ProviderError && error.code === 'INVALID_PROVIDER_RESPONSE' && !error.message.includes('secret'));
});

test('oversized provider responses are rejected even when content-length is absent or false', async () => {
  for (const headers of [{}, { 'content-length': '1' }]) {
    const adapter = provider(async () => new Response('x'.repeat(1024 * 1024 + 1), { headers }));
    await assert.rejects(() => adapter.getUser({ username: NAME }), error => error instanceof ProviderError && !error.message.includes(TOKEN));
  }
});

test('malformed IDs, mismatched users, unsafe counters and invalid inputs never become configured users', async () => {
  for (const fields of [{ id: 'old-uuid' }, { username: 'someone_else' }, { status: 'UNKNOWN' }, { expireAt: 'yesterday' }, { trafficLimitBytes: -1 }, { userTraffic: { usedTrafficBytes: Number.MAX_SAFE_INTEGER + 1 } }]) {
    await assert.rejects(() => provider(async () => response(remote(fields))).getUser({ username: NAME }), { code: 'INVALID_PROVIDER_RESPONSE' });
  }
  let calls = 0;
  const adapter = provider(async () => { calls++; return response(remote()); });
  for (const fields of [{ username: '../admin' }, { telegramId: -1 }, { deviceLimit: -1 }, { trafficLimitBytes: 0.5 }, { expiresAt: 'invalid' }]) {
    await assert.rejects(() => adapter.ensureUser({ ...input, ...fields }), { code: 'INVALID_VPN_USER' });
  }
  assert.equal(calls, 0);
});

test('suspension writes absolute DISABLED status without changing expiry or depending on subscription metadata', async () => {
  const writes: Record<string, unknown>[] = [];
  const adapter = provider(async (_url, init) => {
    if (init?.method === 'GET') return response(remote({ subscriptionUrl: 'invalid-optional-metadata' }));
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    writes.push(body);
    return response({ id: 17, username: NAME, status: 'DISABLED' });
  });
  await adapter.suspendUser({ username: NAME });
  await adapter.suspendUser({ username: NAME });
  assert.deepEqual(writes, [{ id: 17, status: 'DISABLED' }, { id: 17, status: 'DISABLED' }]);
});

test('absent provider users need no suspension while a mismatched suspension response cannot acknowledge success', async () => {
  let requests = 0;
  const absent = provider(async () => { requests++; return response(null, 404); });
  await absent.suspendUser({ username: NAME });
  assert.equal(requests, 1);
  const wrong = provider(async (_url, init) => init?.method === 'GET' ? response(remote()) : response({ id: 18, username: NAME, status: 'DISABLED' }));
  await assert.rejects(() => wrong.suspendUser({ username: NAME }), { code: 'INVALID_PROVIDER_RESPONSE' });
});
