import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { validateInitData } from '../server/telegram.js';

const TOKEN = 'telegram-fixture-not-a-real-token';
const NOW = 1_800_000_000_000;
const USER = { id: 12345678, first_name: 'Анна', last_name: 'Private family name', username: 'anna_test' };

function signed(fields: Record<string, string>, token = TOKEN): string {
  const params = new URLSearchParams(fields);
  const check = [...params.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}
function fields(overrides: Record<string, string> = {}): Record<string, string> {
  return { auth_date: String(NOW / 1000), user: JSON.stringify(USER), ...overrides };
}
const options = { now: NOW };
const invalid = (raw: string, token = TOKEN) => assert.throws(
  () => validateInitData(raw, token, options), { message: 'Invalid Telegram authorization' },
);

test('signed identity binds Telegram ID, uses first name only, and retains signed referral start parameter', () => {
  assert.deepEqual(validateInitData(signed(fields({ start_param: 'ref_example_code' })), TOKEN, options), {
    telegramId: '12345678', name: 'Анна', username: 'anna_test', startParam: 'ref_example_code',
  });
});

test('signature field is covered by the bot-token HMAC and tampering cannot change identity or referral', () => {
  const valid = signed(fields({ signature: 'telegram-third-party-signature', start_param: 'ref_original' }));
  assert.equal(validateInitData(valid, TOKEN, options).startParam, 'ref_original');
  for (const [key, value] of [['user', JSON.stringify({ ...USER, id: 999 })], ['signature', 'replaced'], ['start_param', 'ref_attacker']]) {
    const params = new URLSearchParams(valid);
    params.set(key!, value!);
    invalid(params.toString());
  }
  invalid(valid, 'wrong-fixture-token');
});

test('duplicate authorization fields fail even when the original signature was valid', () => {
  const valid = signed(fields());
  for (const appended of ['user=null', 'hash=' + '0'.repeat(64), 'auth_date=1', 'signature=a&signature=b']) {
    invalid(`${valid}&${appended}`);
  }
});

test('expired, future, malformed dates and invalid hash encodings fail closed', () => {
  invalid(signed(fields({ auth_date: String(NOW / 1000 - 3601) })));
  invalid(signed(fields({ auth_date: String(NOW / 1000 + 31) })));
  for (const auth_date of ['0', '-1', '1e9', '1800000000.0', '']) invalid(signed(fields({ auth_date })));
  const valid = new URLSearchParams(signed(fields()));
  for (const hash of ['', 'xyz', '0'.repeat(63), 'g'.repeat(64)]) { valid.set('hash', hash); invalid(valid.toString()); }
  assert.equal(validateInitData(signed(fields({ auth_date: String(NOW / 1000 - 3600) })), TOKEN, options).telegramId, '12345678');
});

test('bot identities, malformed user JSON, invalid IDs and empty names are rejected', () => {
  for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '12345678']) {
    invalid(signed(fields({ user: JSON.stringify({ ...USER, id }) })));
  }
  for (const user of ['null', '[]', '{}', '{broken', JSON.stringify({ ...USER, is_bot: true }), JSON.stringify({ ...USER, first_name: '\u0000 ' }), JSON.stringify({ ...USER, username: { bad: true } })]) {
    invalid(signed(fields({ user })));
  }
});

test('names are sanitized, optional fields are absent, and input size is bounded', () => {
  assert.deepEqual(validateInitData(signed(fields({ user: JSON.stringify({ id: 42, first_name: '  Ал\u0000ексей\n  ' }) })), TOKEN, options), {
    telegramId: '42', name: 'Алексей',
  });
  invalid(signed(fields({ start_param: 'x'.repeat(513) })));
  invalid('x'.repeat(16_385));
  invalid(signed(fields()), '');
});
