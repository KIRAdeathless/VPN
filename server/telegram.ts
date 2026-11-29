import { createHmac, timingSafeEqual } from 'node:crypto';

export type TelegramIdentity = {
  telegramId: string;
  name: string;
  username?: string;
  startParam?: string;
};

export type TelegramValidationOptions = {
  now?: number;
  maxAgeSeconds?: number;
};

function invalid(): never {
  throw new Error('Invalid Telegram authorization');
}

function cleanName(value: string, maximum: number): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maximum);
}

/** Validate Telegram's HMAC initData method. No client-reported identity is trusted. */
export function validateInitData(
  raw: string,
  botToken: string,
  { now = Date.now(), maxAgeSeconds = 3600 }: TelegramValidationOptions = {},
): TelegramIdentity {
  if (
    typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > 16_384 ||
    typeof botToken !== 'string' || !botToken ||
    !Number.isSafeInteger(now) || now <= 0 ||
    !Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 0 || maxAgeSeconds > 86_400
  ) invalid();

  const params = new URLSearchParams(raw);
  const seen = new Set<string>();
  for (const [key] of params) {
    if (seen.has(key)) invalid();
    seen.add(key);
  }

  const suppliedHash = params.get('hash');
  const issuedRaw = params.get('auth_date');
  if (!suppliedHash || !/^[a-f0-9]{64}$/i.test(suppliedHash) ||
    !issuedRaw || !/^[1-9]\d{0,12}$/.test(issuedRaw)) invalid();

  params.delete('hash');
  // Telegram's bot-token HMAC covers every field except hash, including signature.
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expectedHash = createHmac('sha256', secret).update(dataCheckString).digest();
  if (!timingSafeEqual(expectedHash, Buffer.from(suppliedHash, 'hex'))) invalid();

  const issued = Number(issuedRaw);
  const nowSeconds = Math.floor(now / 1000);
  if (!Number.isSafeInteger(issued) || issued > nowSeconds + 30 || nowSeconds - issued > maxAgeSeconds) invalid();

  let user: unknown;
  try { user = JSON.parse(params.get('user') || 'null'); }
  catch { invalid(); }
  if (typeof user !== 'object' || user === null || Array.isArray(user)) invalid();
  const record = user as Record<string, unknown>;
  if (!Number.isSafeInteger(record.id) || (record.id as number) <= 0 ||
    (record.is_bot !== undefined && record.is_bot !== false) ||
    typeof record.first_name !== 'string') invalid();
  const name = cleanName(record.first_name, 64);
  if (!name) invalid();

  const identity: TelegramIdentity = { telegramId: String(record.id), name };
  if (record.username !== undefined) {
    if (typeof record.username !== 'string') invalid();
    const username = cleanName(record.username, 32);
    if (username && !/^[A-Za-z0-9_]+$/.test(username)) invalid();
    if (username) identity.username = username;
  }
  const startParam = params.get('start_param');
  if (startParam !== null) {
    if (Buffer.byteLength(startParam, 'utf8') > 512) invalid();
    identity.startParam = startParam;
  }
  return identity;
}
