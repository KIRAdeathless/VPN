import test from 'node:test';
import assert from 'node:assert/strict';
import { createHappLink, safeFetchSubscription, SubscriptionError, validateSubscriptionUrl } from '../server/happ.js';

const URL = 'https://sub.example.test/s/bearer-secret?format=base64&client=happ';
const hosts = ['sub.example.test'];

test('Happ import keeps its HTTPS subscription URL rather than percent-encoding the whole URL', () => {
  assert.equal(createHappLink(URL, { hosts }), `happ://add/${URL}`);
});

test('unsafe URLs and untrusted exact hosts are rejected before any subscription request', async () => {
  const invalid = ['http://sub.example.test/s/key', 'javascript:alert(1)', 'https://user:pass@sub.example.test/s/key', 'https://sub.example.test.evil/s/key', 'https://sub.example.test:8443/s/key', 'https://sub.example.test/s/key#fragment', 'https://sub.example.test/s/\nkey'];
  let calls = 0;
  for (const url of invalid) {
    assert.throws(() => createHappLink(url, { hosts }), { code: 'INVALID_SUBSCRIPTION_URL' });
    await assert.rejects(() => safeFetchSubscription(url, { hosts, fetchFn: async () => { calls++; return new Response('config'); } }), { code: 'INVALID_SUBSCRIPTION_URL' });
  }
  assert.equal(calls, 0);
  assert.throws(() => validateSubscriptionUrl(URL, []), { code: 'INVALID_SUBSCRIPTION_URL' });
});

test('subscription proxy forwards bounded Happ metadata and only safe response headers', async () => {
  const result = await safeFetchSubscription(URL, { hosts, requestHeaders: {
    'user-agent': 'Happ/1.0 (test)', 'x-hwid': 'TEST-DEVICE-12345',
    'x-device-os': 'Android', authorization: 'never-forward', cookie: 'never-forward',
  }, fetchFn: async (url, options) => {
    assert.equal(String(url), URL);
    assert.equal(options?.redirect, 'manual');
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('user-agent'), 'Happ/1.0 (test)');
    assert.equal(headers.get('x-hwid'), 'TEST-DEVICE-12345');
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('cookie'), null);
    assert.ok(options?.signal);
    return new Response('dmxlc3M6Ly9jb25maWc=', { headers: {
      'content-type': 'text/plain', 'subscription-userinfo': 'upload=0; download=500; total=1000; expire=1900000000',
      'profile-title': 'Nova VPN', 'profile-update-interval': '12', 'support-url': 'https://t.me/novavpnsupport',
      'set-cookie': 'secret=none', location: 'https://evil.example.test',
      'profile-web-page-url': 'https://panel.example.test/secret',
    } });
  } });
  assert.equal(result.body, 'dmxlc3M6Ly9jb25maWc=');
  assert.equal(result.headers['profile-title'], 'Nova VPN');
  assert.equal(result.headers['profile-update-interval'], '12');
  assert.equal(result.headers['cache-control'], 'no-store, private');
  assert.equal(result.headers['subscription-userinfo'], 'upload=0; download=500; total=1000; expire=1900000000');
  for (const key of ['set-cookie', 'location', 'profile-web-page-url']) assert.equal(result.headers[key], undefined);
});

test('metadata cannot inject headers, invalid HWID is rejected, and unsafe optional links are omitted', async () => {
  let calls = 0;
  await assert.rejects(() => safeFetchSubscription(URL, { hosts, requestHeaders: { 'x-hwid': 'invalid' }, fetchFn: async () => { calls++; return new Response('config'); } }), { code: 'INVALID_CLIENT_METADATA' });
  assert.equal(calls, 0);
  const result = await safeFetchSubscription(URL, { hosts, requestHeaders: { 'user-agent': 'Bad\r\nAuthorization: secret', 'x-device-os': 'x'.repeat(500) }, fetchFn: async (_url, options) => {
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('user-agent'), 'Happ');
    assert.equal(headers.get('x-device-os'), null);
    return new Response('config', { headers: { 'support-url': 'javascript:alert(1)', 'profile-update-interval': '0', 'subscription-userinfo': 'download=not-a-number' } });
  } });
  assert.equal(result.headers['support-url'], undefined);
  assert.equal(result.headers['profile-update-interval'], undefined);
  assert.equal(result.headers['subscription-userinfo'], undefined);
});

test('HTTP redirects are never followed, and network errors do not disclose bearer links', async () => {
  await assert.rejects(() => safeFetchSubscription(URL, { hosts, fetchFn: async () => new Response(null, { status: 307, headers: { location: 'https://evil.example.test' } }) }), { code: 'SUBSCRIPTION_REDIRECT_REJECTED' });
  await assert.rejects(() => safeFetchSubscription(URL, { hosts, fetchFn: async () => { throw new Error(`Network failure to ${URL}`); } }), error => error instanceof SubscriptionError && !error.message.includes('bearer-secret'));
});

test('large and HTML responses fail closed instead of becoming an imported configuration', async () => {
  for (const response of [
    new Response('x'.repeat(2 * 1024 * 1024 + 1)),
    new Response('small', { headers: { 'content-length': String(3 * 1024 * 1024) } }),
    new Response('<!doctype html><html>Login page</html>'),
    new Response('html', { headers: { 'content-type': 'text/html' } }),
    new Response(''),
  ]) {
    await assert.rejects(() => safeFetchSubscription(URL, { hosts, fetchFn: async () => response }), error => error instanceof SubscriptionError);
  }
});
