import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const DAY = 86_400_000;
const ORDER_TTL = 30 * 60_000;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const iso = (value: number) => new Date(value).toISOString();

export class StoreError extends Error {
  constructor(public code: string, public status = 400) { super(code); this.name = 'StoreError'; }
}
function fail(code: string, status = 400): never { throw new StoreError(code, status); }
function integer(value: number, minimum: number, maximum: number, label: string) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) fail(`INVALID_${label}`);
  return value;
}
function text(value: unknown, label: string, max = 200): string {
  if (typeof value !== 'string' || !value || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) fail(`INVALID_${label}`);
  return value;
}
function tgId(value: string) {
  if (!/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value))) fail('INVALID_TELEGRAM_ID');
  return value;
}
function displayName(value: string) {
  const name = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/gu, '').trim().slice(0, 64) : '';
  if (!name) fail('INVALID_NAME');
  return name;
}

export type User = {
  id: string; telegramId: string | null; name: string; username: string | null;
  isDemo: boolean; referralCode: string; inviterId: string | null; createdAt: string;
};
export type Order = {
  id: string; userId: string; planId: string; days: number; stars: number; deviceLimit: number;
  trafficLimitBytes: number; requestId: string; mode: 'demo' | 'live';
  status: 'pending' | 'authorized' | 'paid' | 'failed' | 'review';
  createdAt: string; paidAt: string | null; invoiceUrl: string | null;
  paymentMethod: 'stars' | 'sbp'; rubKopecks: number | null; sbpTest: boolean | null;
};
export type SbpPayment = {
  orderId: string; paymentId: string; confirmationUrl: string | null; test: boolean;
  status: 'pending' | 'paid' | 'canceled'; createdAt: string;
};
export type ProvisionJob = {
  userId: string; version: number; providerUsername: string; expiresAt: string;
  deviceLimit: number; trafficLimitBytes: number; telegramId: number | null;
};
export type SuspensionJob = { userId: string; providerUsername: string };
export type ProviderUser = {
  id: number; username: string; subscriptionUrl: string; expiresAt: string; status: string;
  usedTrafficBytes: number; totalTrafficBytes: number; deviceLimit: number;
};
export type Subscription = {
  userId: string; status: 'none' | 'pending' | 'active' | 'expired' | 'demo' | 'review';
  expiresAt: string | null; entitledUntilISO: string | null; planId: string | null; deviceLimit: number;
  version: number; providerUsername: string; providerId: number | null; providerSubscriptionUrl: string | null;
  provisionState: 'unconfigured' | 'pending' | 'ready' | 'error'; usedTrafficBytes: number;
  totalTrafficBytes: number; lastSyncedAt: string | null; reviewRequired: boolean; lastError: string | null;
};
type DbUser = { id: string; telegram_id: string | null; name: string; username: string | null; is_demo: number; referral_code: string; inviter_id: string | null; created_at: number };
type DbOrder = { id: string; user_id: string; plan_id: string; days: number; stars: number; device_limit: number; traffic_limit_bytes: number; request_id: string; mode: 'demo' | 'live'; status: Order['status']; created_at: number; paid_at: number | null; invoice_url: string | null; payment_method: Order['paymentMethod']; rub_kopecks: number | null; sbp_test: number | null };
type DbSubscription = { user_id: string; expires_at: number | null; plan_id: string | null; device_limit: number; version: number; provider_username: string; provider_id: number | null; subscription_url: string | null; provision_state: Subscription['provisionState']; used_traffic_bytes: number; traffic_limit_bytes: number; synced_at: number | null; review_required: number; last_error: string | null };

/** One authoritative application process. All entitlement/reward changes commit atomically. */
export class Store {
  readonly db: DatabaseSync;
  readonly referralBonusDays: number;
  private readonly now: () => number;
  private inTransaction = false;
  private closed = false;

  constructor(path = 'data/vpn.sqlite', { referralBonusDays = 7, now = Date.now }: { referralBonusDays?: number; now?: () => number } = {}) {
    this.referralBonusDays = integer(referralBonusDays, 1, 365, 'REFERRAL_DAYS');
    this.now = now;
    if (path !== ':memory:') {
      mkdirSync(dirname(resolve(path)), { recursive: true, mode: 0o700 });
      if (!existsSync(path)) {
        const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        closeSync(fd);
      }
      const info = lstatSync(path);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) fail('UNSAFE_DATABASE_PATH', 500);
      chmodSync(path, 0o600);
    }
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, telegram_id TEXT UNIQUE, name TEXT NOT NULL, username TEXT,
        is_demo INTEGER NOT NULL CHECK(is_demo IN(0,1)), referral_code TEXT NOT NULL UNIQUE,
        inviter_id TEXT REFERENCES users(id), created_at INTEGER NOT NULL,
        CHECK(inviter_id IS NULL OR inviter_id<>id)
      );
      CREATE INDEX IF NOT EXISTS users_inviter ON users(inviter_id,is_demo);
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id,created_at);
      CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
      CREATE TABLE IF NOT EXISTS billing_access (
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS billing_access_user ON billing_access(user_id,created_at);
      CREATE INDEX IF NOT EXISTS billing_access_expiry ON billing_access(expires_at);
      CREATE TABLE IF NOT EXISTS subscriptions (
        user_id TEXT PRIMARY KEY REFERENCES users(id), expires_at INTEGER, plan_id TEXT,
        device_limit INTEGER NOT NULL DEFAULT 3, version INTEGER NOT NULL DEFAULT 0,
        provider_username TEXT UNIQUE NOT NULL, provider_id INTEGER, subscription_url TEXT,
        provision_state TEXT NOT NULL DEFAULT 'unconfigured', used_traffic_bytes INTEGER NOT NULL DEFAULT 0,
        traffic_limit_bytes INTEGER NOT NULL DEFAULT 0, synced_at INTEGER,
        review_required INTEGER NOT NULL DEFAULT 0, last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), plan_id TEXT NOT NULL,
        days INTEGER NOT NULL CHECK(days>0), stars INTEGER NOT NULL CHECK(stars>0),
        device_limit INTEGER NOT NULL CHECK(device_limit>0), traffic_limit_bytes INTEGER NOT NULL DEFAULT 0,
        request_id TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN('demo','live')),
        status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, paid_at INTEGER, invoice_url TEXT,
        UNIQUE(user_id,request_id)
      );
      CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id,created_at DESC);
      CREATE TABLE IF NOT EXISTS stars_authorizations (
        order_id TEXT PRIMARY KEY REFERENCES orders(id), query_id TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS stars_charges (
        charge_id TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE REFERENCES orders(id), user_id TEXT NOT NULL REFERENCES users(id),
        stars INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sbp_requests (
        order_id TEXT PRIMARY KEY REFERENCES orders(id), request_hash TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sbp_payments (
        order_id TEXT PRIMARY KEY REFERENCES orders(id), payment_id TEXT UNIQUE NOT NULL,
        confirmation_url TEXT, test INTEGER NOT NULL CHECK(test IN(0,1)),
        status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sbp_reconciliation (
        order_id TEXT PRIMARY KEY REFERENCES orders(id), retry_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS sbp_reconciliation_due ON sbp_reconciliation(retry_at);
      CREATE TABLE IF NOT EXISTS sbp_charges (
        payment_id TEXT PRIMARY KEY REFERENCES sbp_payments(payment_id), order_id TEXT UNIQUE NOT NULL REFERENCES orders(id),
        user_id TEXT NOT NULL REFERENCES users(id), rub_kopecks INTEGER NOT NULL CHECK(rub_kopecks>0),
        test INTEGER NOT NULL CHECK(test IN(0,1)), created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sbp_payment_reviews (
        payment_id TEXT PRIMARY KEY REFERENCES sbp_charges(payment_id), order_id TEXT NOT NULL REFERENCES orders(id),
        rub_kopecks INTEGER NOT NULL CHECK(rub_kopecks>0), created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sbp_refund_reviews (
        refund_id TEXT PRIMARY KEY, payment_id TEXT NOT NULL REFERENCES sbp_charges(payment_id),
        order_id TEXT NOT NULL REFERENCES orders(id), rub_kopecks INTEGER NOT NULL CHECK(rub_kopecks>0), created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS entitlement_events (
        reference TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), days INTEGER NOT NULL CHECK(days>0),
        reason TEXT NOT NULL, old_expiry INTEGER, new_expiry INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS qualified_users (
        user_id TEXT PRIMARY KEY REFERENCES users(id), order_id TEXT UNIQUE NOT NULL REFERENCES orders(id), created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS referral_rewards (
        referred_user_id TEXT PRIMARY KEY REFERENCES users(id), inviter_id TEXT NOT NULL REFERENCES users(id),
        order_id TEXT NOT NULL UNIQUE REFERENCES orders(id), days INTEGER NOT NULL CHECK(days>0), created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS provisioning_outbox (
        user_id TEXT PRIMARY KEY REFERENCES users(id), version INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, last_error TEXT, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS provisioning_due ON provisioning_outbox(status,retry_at);
      CREATE TABLE IF NOT EXISTS refund_reviews (
        charge_id TEXT PRIMARY KEY REFERENCES stars_charges(charge_id), order_id TEXT NOT NULL REFERENCES orders(id), created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS suspension_outbox (
        user_id TEXT PRIMARY KEY REFERENCES users(id), status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, last_error TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS suspension_due ON suspension_outbox(status,retry_at);
      CREATE TRIGGER IF NOT EXISTS users_inviter_immutable BEFORE UPDATE OF inviter_id ON users
        WHEN OLD.inviter_id IS NOT NEW.inviter_id BEGIN SELECT RAISE(ABORT,'Inviter is immutable'); END;
    `);
    // Additive migration keeps existing Stars invoices and their immutable receipts valid.
    const orderColumns = new Set((this.db.prepare('PRAGMA table_info(orders)').all() as Array<{ name: string }>).map(column => column.name));
    if (!orderColumns.has('payment_method')) this.db.exec("ALTER TABLE orders ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'stars'");
    if (!orderColumns.has('rub_kopecks')) this.db.exec('ALTER TABLE orders ADD COLUMN rub_kopecks INTEGER');
    if (!orderColumns.has('sbp_test')) this.db.exec('ALTER TABLE orders ADD COLUMN sbp_test INTEGER');
    // Recover already-bound pending payments when upgrading an existing database.
    this.db.prepare(`INSERT OR IGNORE INTO sbp_reconciliation(order_id,retry_at,attempts)
      SELECT p.order_id,?,0 FROM sbp_payments p JOIN orders o ON o.id=p.order_id JOIN users u ON u.id=o.user_id
      WHERE p.status='pending' AND o.status='pending' AND o.payment_method='sbp' AND o.sbp_test=0 AND p.test=0 AND u.is_demo=0`).run(this.now() + 30000);
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS sbp_payment_binding_immutable BEFORE UPDATE OF order_id,payment_id,confirmation_url,test ON sbp_payments
      BEGIN SELECT RAISE(ABORT,'Payment binding is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS sbp_payments_no_delete BEFORE DELETE ON sbp_payments
      BEGIN SELECT RAISE(ABORT,'Payment binding is immutable'); END;`);
    for (const table of ['sbp_requests', 'sbp_charges', 'sbp_payment_reviews', 'sbp_refund_reviews', 'stars_charges', 'entitlement_events', 'qualified_users', 'referral_rewards', 'refund_reviews']) {
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'Append-only record'); END;
        CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'Append-only record'); END;`);
    }
    if (path !== ':memory:') for (const suffix of ['-wal', '-shm']) if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600);
  }

  transaction<T>(callback: () => T): T {
    if (this.inTransaction) {
      const result = callback();
      if (result && typeof (result as { then?: unknown }).then === 'function') throw new TypeError('Transactions must be synchronous');
      return result;
    }
    this.db.exec('BEGIN IMMEDIATE'); this.inTransaction = true;
    try {
      const result = callback();
      if (result && typeof (result as { then?: unknown }).then === 'function') throw new TypeError('Transactions must be synchronous');
      this.db.exec('COMMIT'); return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    finally { this.inTransaction = false; }
  }

  private user(row: DbUser | undefined): User | null {
    return row ? { id: row.id, telegramId: row.telegram_id, name: row.name, username: row.username,
      isDemo: row.is_demo === 1, referralCode: row.referral_code, inviterId: row.inviter_id, createdAt: iso(row.created_at) } : null;
  }
  getUser(id: string) { return this.user(this.db.prepare('SELECT * FROM users WHERE id=?').get(id) as DbUser | undefined); }
  getUserByTelegramId(telegramId: string) { return this.user(this.db.prepare('SELECT * FROM users WHERE telegram_id=?').get(tgId(telegramId)) as DbUser | undefined); }
  getUserByReferralCode(code: string) { return this.user(this.db.prepare('SELECT * FROM users WHERE referral_code=?').get(code) as DbUser | undefined); }

  private createUser(input: { telegramId: string | null; name: string; username?: string; referralCode?: string; isDemo: boolean }) {
    const id = randomUUID();
    const inviter = input.referralCode ? this.getUserByReferralCode(input.referralCode) : null;
    const inviterId = inviter && inviter.isDemo === input.isDemo && (input.isDemo || inviter.telegramId !== input.telegramId) ? inviter.id : null;
    const code = randomBytes(6).toString('hex').toUpperCase();
    this.db.prepare('INSERT INTO users(id,telegram_id,name,username,is_demo,referral_code,inviter_id,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, input.telegramId, displayName(input.name), input.username ?? null, Number(input.isDemo), code, inviterId, this.now());
    this.db.prepare('INSERT INTO subscriptions(user_id,provider_username) VALUES (?,?)').run(id, `u_${id.replaceAll('-', '')}`);
    return this.getUser(id)!;
  }
  upsertTelegramUser(input: { telegramId: string; name: string; username?: string; referralCode?: string }) {
    tgId(input.telegramId);
    if (input.username !== undefined && !/^[A-Za-z0-9_]{1,32}$/.test(input.username)) fail('INVALID_USERNAME');
    return this.transaction(() => {
      const existing = this.getUserByTelegramId(input.telegramId);
      if (existing) {
        this.db.prepare('UPDATE users SET name=?,username=? WHERE id=?').run(displayName(input.name), input.username ?? null, existing.id);
        return this.getUser(existing.id)!;
      }
      return this.createUser({ ...input, isDemo: false });
    });
  }
  createDemoUser(input: { name?: string; referralCode?: string } = {}) {
    return this.transaction(() => this.createUser({ telegramId: null, name: input.name ?? 'Демо-пользователь', isDemo: true,
      ...(input.referralCode ? { referralCode: input.referralCode } : {}) }));
  }

  createSession(userId: string, ttlSeconds = 3600) {
    if (!this.getUser(userId)) fail('USER_NOT_FOUND', 404);
    integer(ttlSeconds, 60, 86400, 'SESSION_TTL');
    const token = randomBytes(32).toString('base64url'); const now = this.now(); const expiresAt = now + ttlSeconds * 1000;
    this.transaction(() => {
      this.db.prepare('DELETE FROM sessions WHERE token_hash IN (SELECT token_hash FROM sessions WHERE expires_at<=? LIMIT 500)').run(now);
      this.db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)').run(hash(token), userId, expiresAt, now);
      this.db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE user_id=? ORDER BY created_at DESC,rowid DESC LIMIT 5)').run(userId, userId);
    });
    return { token, expiresAt };
  }
  resolveSession(token: string) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const session = this.db.prepare('SELECT user_id,expires_at FROM sessions WHERE token_hash=?').get(hash(token)) as { user_id: string; expires_at: number } | undefined;
    return session && session.expires_at > this.now() ? this.getUser(session.user_id) : null;
  }
  revokeSession(token: string) { this.db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hash(token)); }

  /** A scoped checkout capability never authenticates a normal application session. */
  createBillingAccess(userId: string, ttlSeconds = 1800) {
    if (!this.getUser(userId)) fail('USER_NOT_FOUND', 404);
    integer(ttlSeconds, 60, 3600, 'BILLING_TTL');
    const token = randomBytes(32).toString('base64url'); const now = this.now(); const expiresAt = now + ttlSeconds * 1000;
    this.transaction(() => {
      this.db.prepare('DELETE FROM billing_access WHERE token_hash IN (SELECT token_hash FROM billing_access WHERE expires_at<=? LIMIT 500)').run(now);
      this.db.prepare('INSERT INTO billing_access(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)').run(hash(token), userId, expiresAt, now);
      this.db.prepare('DELETE FROM billing_access WHERE user_id=? AND token_hash NOT IN (SELECT token_hash FROM billing_access WHERE user_id=? ORDER BY created_at DESC,rowid DESC LIMIT 5)').run(userId, userId);
    });
    return { token, expiresAt };
  }
  resolveBillingAccess(token: string): User | null {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const access = this.db.prepare('SELECT user_id,expires_at FROM billing_access WHERE token_hash=?').get(hash(token)) as { user_id: string; expires_at: number } | undefined;
    return access && access.expires_at > this.now() ? this.getUser(access.user_id) : null;
  }

  private subscriptionRow(userId: string) {
    const row = this.db.prepare('SELECT * FROM subscriptions WHERE user_id=?').get(userId) as DbSubscription | undefined;
    if (!row) fail('USER_NOT_FOUND', 404);
    return row;
  }
  getSubscription(userId: string): Subscription {
    const row = this.subscriptionRow(userId); const user = this.getUser(userId)!;
    let status: Subscription['status'] = row.expires_at === null ? 'none' : row.expires_at <= this.now() ? 'expired'
      : user.isDemo ? 'demo' : row.provision_state === 'ready' ? 'active' : 'pending';
    if (row.review_required) status = 'review';
    return { userId, status, expiresAt: row.expires_at === null ? null : iso(row.expires_at),
      entitledUntilISO: row.expires_at === null ? null : iso(row.expires_at), planId: row.plan_id, deviceLimit: row.device_limit,
      version: row.version, providerUsername: row.provider_username, providerId: row.provider_id,
      providerSubscriptionUrl: row.subscription_url, provisionState: row.provision_state,
      usedTrafficBytes: row.used_traffic_bytes, totalTrafficBytes: row.traffic_limit_bytes,
      lastSyncedAt: row.synced_at === null ? null : iso(row.synced_at), reviewRequired: Boolean(row.review_required), lastError: row.last_error };
  }

  private order(row: DbOrder): Order {
    return { id: row.id, userId: row.user_id, planId: row.plan_id, days: row.days, stars: row.stars,
      deviceLimit: row.device_limit, trafficLimitBytes: row.traffic_limit_bytes, requestId: row.request_id, mode: row.mode,
      status: row.status, createdAt: iso(row.created_at), paidAt: row.paid_at === null ? null : iso(row.paid_at), invoiceUrl: row.invoice_url,
      paymentMethod: row.payment_method, rubKopecks: row.rub_kopecks, sbpTest: row.sbp_test === null ? null : row.sbp_test === 1 };
  }
  getOrder(userId: string, id: string): Order {
    const row = this.db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(id, userId) as DbOrder | undefined;
    if (!row) fail('ORDER_NOT_FOUND', 404);
    return this.order(row);
  }
  getOrderForPayment(id: string): Order | null {
    const row = this.db.prepare('SELECT * FROM orders WHERE id=?').get(id) as DbOrder | undefined;
    return row ? this.order(row) : null;
  }
  listOrders(userId: string, limit = 50) {
    integer(limit, 1, 100, 'ORDER_LIMIT');
    return (this.db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?').all(userId, limit) as DbOrder[]).map(row => this.order(row));
  }
  createOrder(userId: string, input: { planId: string; days: number; stars: number; deviceLimit: number; requestId: string; trafficLimitBytes?: number; paymentMethod?: Order['paymentMethod']; rubKopecks?: number; sbpTest?: boolean }) {
    const user = this.getUser(userId); if (!user) fail('USER_NOT_FOUND', 404);
    text(input.planId, 'PLAN_ID', 64); text(input.requestId, 'REQUEST_ID', 100);
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(input.requestId)) fail('INVALID_REQUEST_ID');
    integer(input.days, 1, 3660, 'DAYS'); integer(input.stars, 1, 10_000_000, 'STARS'); integer(input.deviceLimit, 1, 100, 'DEVICE_LIMIT');
    integer(input.trafficLimitBytes ?? 0, 0, Number.MAX_SAFE_INTEGER, 'TRAFFIC_LIMIT');
    const paymentMethod = input.paymentMethod ?? 'stars';
    if (!['stars', 'sbp'].includes(paymentMethod)) fail('INVALID_PAYMENT_METHOD');
    const rubKopecks = paymentMethod === 'sbp' ? integer(input.rubKopecks!, 1, 100_000_000, 'RUB_KOPECKS') : null;
    const sbpTest = paymentMethod === 'sbp' ? input.sbpTest : null;
    if (paymentMethod === 'sbp' && (typeof sbpTest !== 'boolean' || sbpTest !== user.isDemo)) fail('SBP_MODE_MISMATCH', 409);
    if (paymentMethod === 'stars' && (input.rubKopecks !== undefined || input.sbpTest !== undefined)) fail('INVALID_PAYMENT_METHOD');
    return this.transaction(() => {
      if (this.subscriptionRow(userId).review_required) fail('ACCOUNT_REVIEW_REQUIRED', 409);
      const existing = this.db.prepare('SELECT * FROM orders WHERE user_id=? AND request_id=?').get(userId, input.requestId) as DbOrder | undefined;
      if (existing) {
        if (existing.plan_id !== input.planId || existing.days !== input.days || existing.stars !== input.stars || existing.device_limit !== input.deviceLimit || existing.traffic_limit_bytes !== (input.trafficLimitBytes ?? 0) || existing.payment_method !== paymentMethod || existing.rub_kopecks !== rubKopecks || existing.sbp_test !== (sbpTest === null ? null : Number(sbpTest))) fail('IDEMPOTENCY_CONFLICT', 409);
        return this.order(existing);
      }
      const pending = this.db.prepare("SELECT count(*) AS n FROM orders WHERE user_id=? AND status IN('pending','authorized') AND created_at>?").get(userId, this.now() - ORDER_TTL) as { n: number };
      if (pending.n >= 5) fail('TOO_MANY_PENDING_ORDERS', 429);
      const id = randomUUID();
      this.db.prepare('INSERT INTO orders(id,user_id,plan_id,days,stars,device_limit,traffic_limit_bytes,request_id,mode,created_at,payment_method,rub_kopecks,sbp_test) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, userId, input.planId, input.days, input.stars, input.deviceLimit, input.trafficLimitBytes ?? 0, input.requestId, user.isDemo ? 'demo' : 'live', this.now(), paymentMethod, rubKopecks, sbpTest === null ? null : Number(sbpTest));
      return this.getOrder(userId, id);
    });
  }
  setInvoiceUrl(userId: string, orderId: string, invoiceUrl: string) {
    const order = this.getOrder(userId, orderId);
    const url = new URL(invoiceUrl);
    if (url.protocol !== 'https:' || !['t.me', 'telegram.me'].includes(url.hostname) || url.username || url.password || invoiceUrl.length > 4096) fail('INVALID_INVOICE_URL');
    if (order.paymentMethod !== 'stars' || order.mode !== 'live' || !['pending', 'authorized'].includes(order.status)) fail('ORDER_NOT_PAYABLE', 409);
    this.db.prepare('UPDATE orders SET invoice_url=COALESCE(invoice_url,?) WHERE id=?').run(invoiceUrl, orderId);
    return this.getOrder(userId, orderId).invoiceUrl!;
  }
  markOrderFailed(userId: string, orderId: string) {
    this.getOrder(userId, orderId);
    this.db.prepare("UPDATE orders SET status='failed' WHERE id=? AND status='pending'").run(orderId);
  }

  authorizeStarsOrder(input: { orderId: string; queryId: string; telegramId: string; currency: string; totalAmount: number }): boolean {
    text(input.queryId, 'QUERY_ID', 200);
    return this.transaction(() => {
      const order = this.getOrderForPayment(input.orderId); const user = order ? this.getUser(order.userId) : null;
      if (!order || !user || order.paymentMethod !== 'stars' || user.isDemo || order.mode !== 'live' || user.telegramId !== input.telegramId || input.currency !== 'XTR' || input.totalAmount !== order.stars ||
        !['pending', 'authorized'].includes(order.status) || Date.parse(order.createdAt) + ORDER_TTL <= this.now() || this.subscriptionRow(user.id).review_required) return false;
      const authorization = this.db.prepare('SELECT query_id FROM stars_authorizations WHERE order_id=?').get(order.id) as { query_id: string } | undefined;
      if (authorization) return authorization.query_id === input.queryId;
      if (this.db.prepare('SELECT 1 FROM stars_authorizations WHERE query_id=?').get(input.queryId)) return false;
      this.db.prepare('INSERT INTO stars_authorizations(order_id,query_id,created_at) VALUES (?,?,?)').run(order.id, input.queryId, this.now());
      this.db.prepare("UPDATE orders SET status='authorized' WHERE id=?").run(order.id); return true;
    });
  }

  private grant(userId: string, input: { days: number; reference: string; reason: string; planId?: string; deviceLimit?: number; trafficLimitBytes?: number }) {
    const existing = this.db.prepare('SELECT user_id,days,reason FROM entitlement_events WHERE reference=?').get(input.reference) as { user_id: string; days: number; reason: string } | undefined;
    if (existing) {
      if (existing.user_id !== userId || existing.days !== input.days || existing.reason !== input.reason) fail('IDEMPOTENCY_CONFLICT', 409);
      return false;
    }
    const row = this.subscriptionRow(userId); const user = this.getUser(userId)!; const now = this.now();
    const expiresAt = Math.max(now, row.expires_at ?? 0) + input.days * DAY;
    if (!Number.isSafeInteger(expiresAt) || expiresAt > now + 36500 * DAY) fail('ENTITLEMENT_LIMIT', 409);
    this.db.prepare('INSERT INTO entitlement_events(reference,user_id,days,reason,old_expiry,new_expiry,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(input.reference, userId, input.days, input.reason, row.expires_at, expiresAt, now);
    this.db.prepare("UPDATE subscriptions SET expires_at=?,plan_id=?,device_limit=?,traffic_limit_bytes=?,version=version+1,provision_state=?,last_error=NULL WHERE user_id=?")
      .run(expiresAt, input.planId ?? row.plan_id ?? 'referral', input.deviceLimit ?? row.device_limit, input.trafficLimitBytes ?? row.traffic_limit_bytes, user.isDemo ? 'unconfigured' : 'pending', userId);
    if (!user.isDemo) this.queueProvisioning(userId);
    return true;
  }
  settleStarsPayment(input: { orderId: string; chargeId: string; telegramId: string; currency: string; totalAmount: number }) {
    text(input.chargeId, 'CHARGE_ID', 512);
    return this.transaction(() => {
      const order = this.getOrderForPayment(input.orderId); const user = order ? this.getUser(order.userId) : null;
      if (!order || !user || order.paymentMethod !== 'stars' || user.isDemo || order.mode !== 'live' || user.telegramId !== input.telegramId || input.currency !== 'XTR' || input.totalAmount !== order.stars) fail('PAYMENT_MISMATCH', 409);
      const receipt = this.db.prepare('SELECT * FROM stars_charges WHERE charge_id=? OR order_id=?').get(input.chargeId, order.id) as { charge_id: string; order_id: string; user_id: string; stars: number } | undefined;
      if (receipt) {
        if (receipt.charge_id !== input.chargeId || receipt.order_id !== order.id || receipt.user_id !== user.id || receipt.stars !== order.stars) fail('PAYMENT_RECEIPT_CONFLICT', 409);
        return { credited: false, userId: user.id, rewardGranted: false };
      }
      if (order.status !== 'authorized' || !this.db.prepare('SELECT 1 FROM stars_authorizations WHERE order_id=?').get(order.id)) fail('PAYMENT_NOT_AUTHORIZED', 409);
      this.db.prepare('INSERT INTO stars_charges(charge_id,order_id,user_id,stars,created_at) VALUES (?,?,?,?,?)').run(input.chargeId, order.id, user.id, order.stars, this.now());
      this.grant(user.id, { days: order.days, reference: `payment:${input.chargeId}`, reason: 'payment', planId: order.planId, deviceLimit: order.deviceLimit, trafficLimitBytes: order.trafficLimitBytes });
      this.db.prepare("UPDATE orders SET status='paid',paid_at=? WHERE id=?").run(this.now(), order.id);
      let rewardGranted = false; let inviterId: string | undefined;
      const qualified = this.db.prepare('INSERT OR IGNORE INTO qualified_users(user_id,order_id,created_at) VALUES (?,?,?)').run(user.id, order.id, this.now());
      const inviter = user.inviterId ? this.getUser(user.inviterId) : null;
      if (qualified.changes === 1 && inviter && !inviter.isDemo && inviter.id !== user.id) {
        this.db.prepare('INSERT INTO referral_rewards(referred_user_id,inviter_id,order_id,days,created_at) VALUES (?,?,?,?,?)').run(user.id, inviter.id, order.id, this.referralBonusDays, this.now());
        this.grant(inviter.id, { days: this.referralBonusDays, reference: `referral:${user.id}`, reason: 'referral' });
        rewardGranted = true; inviterId = inviter.id;
      }
      return { credited: true, userId: user.id, rewardGranted, ...(inviterId ? { inviterId } : {}) };
    });
  }
  registerSbpRequest(userId: string, orderId: string, requestHash: string) {
    if (!/^[a-f0-9]{64}$/.test(requestHash)) fail('INVALID_REQUEST_HASH');
    return this.transaction(() => {
      const order = this.getOrder(userId, orderId);
      if (order.paymentMethod !== 'sbp') fail('INVALID_PAYMENT_METHOD', 409);
      const existing = this.db.prepare('SELECT request_hash,created_at FROM sbp_requests WHERE order_id=?').get(orderId) as { request_hash: string; created_at: number } | undefined;
      if (existing) {
        if (existing.request_hash !== requestHash) fail('IDEMPOTENCY_CONFLICT', 409);
        return { createdAt: iso(existing.created_at) };
      }
      if (order.status !== 'pending' || Date.parse(order.createdAt) + ORDER_TTL <= this.now()) fail('ORDER_NOT_PAYABLE', 409);
      const createdAt = this.now();
      this.db.prepare('INSERT INTO sbp_requests(order_id,request_hash,created_at) VALUES (?,?,?)').run(orderId, requestHash, createdAt);
      return { createdAt: iso(createdAt) };
    });
  }
  getSbpPayment(orderId: string): SbpPayment | null {
    const row = this.db.prepare('SELECT * FROM sbp_payments WHERE order_id=?').get(orderId) as { order_id: string; payment_id: string; confirmation_url: string | null; test: number; status: SbpPayment['status']; created_at: number } | undefined;
    return row ? { orderId: row.order_id, paymentId: row.payment_id, confirmationUrl: row.confirmation_url, test: row.test === 1, status: row.status, createdAt: iso(row.created_at) } : null;
  }
  bindSbpPayment(userId: string, orderId: string, input: { paymentId: string; confirmationUrl: string | null; test: boolean }): SbpPayment {
    text(input.paymentId, 'SBP_PAYMENT_ID', 64);
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(input.paymentId)) fail('INVALID_SBP_PAYMENT_ID');
    if (typeof input.test !== 'boolean') fail('INVALID_SBP_TEST');
    if (input.confirmationUrl !== null) {
      let url: URL;
      try { url = new URL(input.confirmationUrl); } catch { fail('INVALID_SBP_CONFIRMATION_URL'); }
      const host = url.hostname.toLowerCase();
      if (url.protocol !== 'https:' || url.username || url.password || url.port || input.confirmationUrl.length > 4096 ||
        !['yoomoney.ru', 'yookassa.ru'].some(allowed => host === allowed || host.endsWith('.' + allowed))) fail('INVALID_SBP_CONFIRMATION_URL');
    }
    return this.transaction(() => {
      const order = this.getOrder(userId, orderId); const user = this.getUser(userId)!;
      if (order.paymentMethod !== 'sbp' || order.sbpTest !== input.test || user.isDemo !== input.test) fail('SBP_PAYMENT_MISMATCH', 409);
      const existing = this.getSbpPayment(orderId);
      if (existing) {
        if (existing.paymentId !== input.paymentId || existing.test !== input.test || input.confirmationUrl !== null && existing.confirmationUrl !== input.confirmationUrl) fail('SBP_PAYMENT_CONFLICT', 409);
        return existing;
      }
      if (order.status !== 'pending') fail('ORDER_NOT_PAYABLE', 409);
      if (this.db.prepare('SELECT 1 FROM sbp_payments WHERE payment_id=?').get(input.paymentId)) fail('SBP_PAYMENT_CONFLICT', 409);
      this.db.prepare('INSERT INTO sbp_payments(order_id,payment_id,confirmation_url,test,created_at) VALUES (?,?,?,?,?)').run(orderId, input.paymentId, input.confirmationUrl, Number(input.test), this.now());
      if (!input.test) this.db.prepare('INSERT INTO sbp_reconciliation(order_id,retry_at,attempts) VALUES (?,?,0)').run(orderId, this.now() + 30000);
      return this.getSbpPayment(orderId)!;
    });
  }
  listPendingSbpReconciliation(limit = 3): Array<{ orderId: string; userId: string }> {
    integer(limit, 1, 20, 'SBP_RECONCILIATION_LIMIT');
    const rows = this.db.prepare(`SELECT o.id AS order_id,o.user_id FROM sbp_reconciliation r
      JOIN orders o ON o.id=r.order_id JOIN sbp_payments p ON p.order_id=o.id JOIN users u ON u.id=o.user_id
      WHERE r.retry_at<=? AND o.created_at>=? AND o.status='pending' AND p.status='pending'
        AND o.payment_method='sbp' AND o.sbp_test=0 AND p.test=0 AND u.is_demo=0
      ORDER BY r.retry_at,o.id LIMIT ?`).all(this.now(), this.now() - 72 * 3600000, limit) as Array<{ order_id: string; user_id: string }>;
    return rows.map(row => ({ orderId: row.order_id, userId: row.user_id }));
  }
  /** Claim before the remote GET; a crash or timeout preserves the next retry deadline. */
  claimSbpReconciliation(orderId: string): boolean {
    const now = this.now();
    const result = this.db.prepare(`UPDATE sbp_reconciliation
      SET retry_at=?+min(300000,30000*(1<<min(attempts,4))),attempts=attempts+1
      WHERE order_id=? AND retry_at<=? AND EXISTS (
        SELECT 1 FROM orders o JOIN sbp_payments p ON p.order_id=o.id JOIN users u ON u.id=o.user_id
        WHERE o.id=sbp_reconciliation.order_id AND o.created_at>=? AND o.status='pending' AND p.status='pending'
          AND o.payment_method='sbp' AND o.sbp_test=0 AND p.test=0 AND u.is_demo=0
      )`).run(now, orderId, now, now - 72 * 3600000);
    return result.changes === 1;
  }
  settleSbpPayment(input: { orderId: string; paymentId: string; rubKopecks: number; currency: string; test: boolean }) {
    return this.transaction(() => {
      const order = this.getOrderForPayment(input.orderId); const user = order ? this.getUser(order.userId) : null;
      const payment = this.getSbpPayment(input.orderId);
      if (!order || !user || order.paymentMethod !== 'sbp' || !payment || payment.paymentId !== input.paymentId || input.currency !== 'RUB' ||
        !Number.isSafeInteger(input.rubKopecks) || input.rubKopecks !== order.rubKopecks || typeof input.test !== 'boolean' ||
        input.test !== order.sbpTest || input.test !== payment.test || input.test !== user.isDemo || order.mode !== (input.test ? 'demo' : 'live')) fail('SBP_PAYMENT_MISMATCH', 409);
      const charge = this.db.prepare('SELECT * FROM sbp_charges WHERE payment_id=? OR order_id=?').get(input.paymentId, order.id) as { payment_id: string; order_id: string; user_id: string; rub_kopecks: number; test: number } | undefined;
      if (charge) {
        if (charge.payment_id !== input.paymentId || charge.order_id !== order.id || charge.user_id !== user.id || charge.rub_kopecks !== input.rubKopecks || charge.test !== Number(input.test)) fail('SBP_PAYMENT_CONFLICT', 409);
        return { credited: false, userId: user.id, rewardGranted: false };
      }
      if (order.status !== 'pending' || payment.status !== 'pending') fail('ORDER_NOT_PAYABLE', 409);
      this.db.prepare('INSERT INTO sbp_charges(payment_id,order_id,user_id,rub_kopecks,test,created_at) VALUES (?,?,?,?,?,?)').run(input.paymentId, order.id, user.id, input.rubKopecks, Number(input.test), this.now());
      this.grant(user.id, { days: order.days, reference: `sbp:${input.paymentId}`, reason: input.test ? 'demo' : 'payment', planId: order.planId, deviceLimit: order.deviceLimit, trafficLimitBytes: order.trafficLimitBytes });
      this.db.prepare("UPDATE sbp_payments SET status='paid' WHERE order_id=?").run(order.id);
      this.db.prepare("UPDATE orders SET status='paid',paid_at=? WHERE id=?").run(this.now(), order.id);
      let rewardGranted = false; let inviterId: string | undefined;
      if (!input.test) {
        const qualified = this.db.prepare('INSERT OR IGNORE INTO qualified_users(user_id,order_id,created_at) VALUES (?,?,?)').run(user.id, order.id, this.now());
        const inviter = user.inviterId ? this.getUser(user.inviterId) : null;
        if (qualified.changes === 1 && inviter && !inviter.isDemo && inviter.id !== user.id) {
          this.db.prepare('INSERT INTO referral_rewards(referred_user_id,inviter_id,order_id,days,created_at) VALUES (?,?,?,?,?)').run(user.id, inviter.id, order.id, this.referralBonusDays, this.now());
          this.grant(inviter.id, { days: this.referralBonusDays, reference: `referral:${user.id}`, reason: 'referral' });
          rewardGranted = true; inviterId = inviter.id;
        }
      }
      return { credited: true, userId: user.id, rewardGranted, ...(inviterId ? { inviterId } : {}) };
    });
  }
  markSbpCanceled(orderId: string, paymentId: string) {
    return this.transaction(() => {
      const order = this.getOrderForPayment(orderId); const payment = this.getSbpPayment(orderId);
      if (!order || order.paymentMethod !== 'sbp' || !payment || payment.paymentId !== paymentId) fail('SBP_PAYMENT_MISMATCH', 409);
      if (payment.status === 'paid' || ['paid', 'review'].includes(order.status)) fail('SBP_PAYMENT_CONFLICT', 409);
      this.db.prepare("UPDATE sbp_payments SET status='canceled' WHERE order_id=?").run(orderId);
      this.db.prepare("UPDATE orders SET status='failed' WHERE id=? AND status='pending'").run(orderId);
      return { credited: false, userId: order.userId, canceled: true };
    });
  }
  markSbpRefundReview(input: { orderId: string; paymentId: string; refundId: string; rubKopecks: number; currency: string; test: boolean }) {
    text(input.refundId, 'SBP_REFUND_ID', 64);
    return this.transaction(() => {
      const order = this.getOrderForPayment(input.orderId); const payment = this.getSbpPayment(input.orderId);
      const charge = this.db.prepare('SELECT * FROM sbp_charges WHERE payment_id=?').get(input.paymentId) as { order_id: string; user_id: string; rub_kopecks: number; test: number } | undefined;
      if (!order || order.paymentMethod !== 'sbp' || !payment || !charge || charge.order_id !== order.id || payment.paymentId !== input.paymentId || input.currency !== 'RUB' ||
        typeof input.test !== 'boolean' || input.test !== order.sbpTest || input.test !== payment.test || Number(input.test) !== charge.test ||
        !Number.isSafeInteger(input.rubKopecks) || input.rubKopecks < 1 || input.rubKopecks > charge.rub_kopecks) fail('SBP_REFUND_MISMATCH', 409);
      const existing = this.db.prepare('SELECT payment_id,order_id,rub_kopecks FROM sbp_refund_reviews WHERE refund_id=?').get(input.refundId) as { payment_id: string; order_id: string; rub_kopecks: number } | undefined;
      if (existing) {
        if (existing.payment_id !== input.paymentId || existing.order_id !== order.id || existing.rub_kopecks !== input.rubKopecks) fail('SBP_REFUND_CONFLICT', 409);
        return { userId: charge.user_id, credited: false, reviewRequired: true };
      }
      const prior = this.db.prepare('SELECT COALESCE(sum(rub_kopecks),0) AS total FROM sbp_refund_reviews WHERE payment_id=?').get(input.paymentId) as { total: number };
      if (prior.total + input.rubKopecks > charge.rub_kopecks) fail('SBP_REFUND_MISMATCH', 409);
      this.db.prepare('INSERT INTO sbp_refund_reviews(refund_id,payment_id,order_id,rub_kopecks,created_at) VALUES (?,?,?,?,?)').run(input.refundId, input.paymentId, order.id, input.rubKopecks, this.now());
      this.db.prepare("UPDATE orders SET status='review' WHERE id=?").run(order.id);
      if (order.status !== 'review') {
        if (input.test) this.db.prepare('UPDATE subscriptions SET review_required=1,version=version+1 WHERE user_id=?').run(charge.user_id);
        else this.queueSuspension(charge.user_id);
        const inviter = this.db.prepare('SELECT inviter_id FROM referral_rewards WHERE order_id=?').get(order.id) as { inviter_id: string } | undefined;
        if (inviter) this.queueSuspension(inviter.inviter_id);
      }
      return { userId: charge.user_id, credited: false, reviewRequired: true };
    });
  }

  /** A provider GET may reveal a refund before its individual refund notification arrives. */
  reviewSbpRefundedPayment(input: { orderId: string; paymentId: string; rubKopecks: number; currency: string; test: boolean }) {
    return this.transaction(() => {
      const order = this.getOrderForPayment(input.orderId); const payment = this.getSbpPayment(input.orderId);
      const charge = this.db.prepare('SELECT * FROM sbp_charges WHERE payment_id=?').get(input.paymentId) as { order_id: string; user_id: string; rub_kopecks: number; test: number } | undefined;
      if (!order || order.paymentMethod !== 'sbp' || !payment || !charge || charge.order_id !== order.id || payment.paymentId !== input.paymentId || input.currency !== 'RUB' ||
        typeof input.test !== 'boolean' || input.test !== order.sbpTest || input.test !== payment.test || Number(input.test) !== charge.test ||
        !Number.isSafeInteger(input.rubKopecks) || input.rubKopecks < 1 || input.rubKopecks > charge.rub_kopecks) fail('SBP_REFUND_MISMATCH', 409);
      this.db.prepare('INSERT OR IGNORE INTO sbp_payment_reviews(payment_id,order_id,rub_kopecks,created_at) VALUES (?,?,?,?)').run(input.paymentId, order.id, input.rubKopecks, this.now());
      this.db.prepare("UPDATE orders SET status='review' WHERE id=?").run(order.id);
      if (order.status !== 'review') {
        if (input.test) this.db.prepare('UPDATE subscriptions SET review_required=1,version=version+1 WHERE user_id=?').run(charge.user_id);
        else this.queueSuspension(charge.user_id);
        const inviter = this.db.prepare('SELECT inviter_id FROM referral_rewards WHERE order_id=?').get(order.id) as { inviter_id: string } | undefined;
        if (inviter) this.queueSuspension(inviter.inviter_id);
      }
      return { userId: charge.user_id, credited: false, reviewRequired: true };
    });
  }

  confirmDemoOrder(userId: string, orderId: string) {
    return this.transaction(() => {
      const user = this.getUser(userId); const order = this.getOrder(userId, orderId);
      if (!user?.isDemo || order.paymentMethod !== 'stars' || order.mode !== 'demo') fail('DEMO_REQUIRED', 403);
      if (order.status === 'paid') return { credited: false, userId, rewardGranted: false as const };
      if (order.status !== 'pending') fail('ORDER_NOT_PAYABLE', 409);
      this.grant(userId, { days: order.days, reference: `demo:${order.id}`, reason: 'demo', planId: order.planId, deviceLimit: order.deviceLimit, trafficLimitBytes: order.trafficLimitBytes });
      this.db.prepare("UPDATE orders SET status='paid',paid_at=? WHERE id=?").run(this.now(), orderId);
      return { credited: true, userId, rewardGranted: false as const };
    });
  }
  markStarsRefundReview(input: { chargeId: string; telegramId: string; currency: string; totalAmount: number }) {
    return this.transaction(() => {
      const charge = this.db.prepare('SELECT * FROM stars_charges WHERE charge_id=?').get(input.chargeId) as { order_id: string; user_id: string; stars: number } | undefined;
      const user = charge ? this.getUser(charge.user_id) : null;
      if (!charge || !user || user.telegramId !== input.telegramId || input.currency !== 'XTR' || input.totalAmount !== charge.stars) fail('REFUND_MISMATCH', 409);
      const review = this.db.prepare('INSERT OR IGNORE INTO refund_reviews(charge_id,order_id,created_at) VALUES (?,?,?)').run(input.chargeId, charge.order_id, this.now());
      this.db.prepare("UPDATE orders SET status='review' WHERE id=?").run(charge.order_id);
      if (review.changes === 1) this.queueSuspension(user.id);
      const inviter = this.db.prepare('SELECT inviter_id FROM referral_rewards WHERE referred_user_id=?').get(user.id) as { inviter_id: string } | undefined;
      if (inviter) {
        if (review.changes === 1) this.queueSuspension(inviter.inviter_id);
      }
      return { userId: user.id, credited: false, reviewRequired: true };
    });
  }
  referralStats(userId: string) {
    const user = this.getUser(userId); if (!user) fail('USER_NOT_FOUND', 404);
    const invited = this.db.prepare('SELECT count(*) AS n FROM users WHERE inviter_id=? AND is_demo=?').get(userId, Number(user.isDemo)) as { n: number };
    const rewarded = this.db.prepare('SELECT count(*) AS n,COALESCE(sum(days),0) AS days FROM referral_rewards WHERE inviter_id=?').get(userId) as { n: number; days: number };
    return { code: user.referralCode, invitedCount: invited.n, qualifiedCount: rewarded.n, bonusDays: rewarded.days };
  }

  queueProvisioning(userId: string) {
    const row = this.subscriptionRow(userId); const user = this.getUser(userId)!;
    if (user.isDemo || row.review_required || row.expires_at === null || row.expires_at <= this.now()) return false;
    this.db.prepare(`INSERT INTO provisioning_outbox(user_id,version,status,attempts,retry_at,updated_at) VALUES (?,?,'pending',0,0,?)
      ON CONFLICT(user_id) DO UPDATE SET version=excluded.version,status='pending',attempts=0,retry_at=0,last_error=NULL,updated_at=excluded.updated_at`).run(userId, row.version, this.now());
    return true;
  }
  listPendingProvisioning(limit = 10): ProvisionJob[] {
    integer(limit, 1, 50, 'PROVISION_LIMIT');
    const rows = this.db.prepare(`SELECT s.*,u.telegram_id FROM provisioning_outbox o JOIN subscriptions s ON s.user_id=o.user_id JOIN users u ON u.id=s.user_id
      WHERE o.status='pending' AND o.retry_at<=? AND o.version=s.version AND u.is_demo=0 AND s.review_required=0 AND s.expires_at>?
      ORDER BY o.updated_at,s.user_id LIMIT ?`).all(this.now(), this.now(), limit) as Array<DbSubscription & { telegram_id: string | null }>;
    return rows.map(row => ({ userId: row.user_id, version: row.version, providerUsername: row.provider_username,
      expiresAt: iso(row.expires_at!), deviceLimit: row.device_limit, trafficLimitBytes: row.traffic_limit_bytes,
      telegramId: row.telegram_id === null ? null : Number(row.telegram_id) }));
  }
  markProvisioned(job: ProvisionJob, result: ProviderUser) {
    integer(result.id, 1, Number.MAX_SAFE_INTEGER, 'PROVIDER_ID');
    integer(result.usedTrafficBytes, 0, Number.MAX_SAFE_INTEGER, 'USED_TRAFFIC'); integer(result.totalTrafficBytes, 0, Number.MAX_SAFE_INTEGER, 'TOTAL_TRAFFIC');
    if (result.username !== job.providerUsername || result.status !== 'ACTIVE' || !Number.isFinite(Date.parse(result.expiresAt)) || Date.parse(result.expiresAt) < Date.parse(job.expiresAt) - 1000) fail('PROVIDER_STATE_MISMATCH', 502);
    const url = new URL(result.subscriptionUrl);
    if (url.protocol !== 'https:' || url.username || url.password || result.subscriptionUrl.length > 4096) fail('INVALID_PROVIDER_SUBSCRIPTION', 502);
    return this.transaction(() => {
      const row = this.subscriptionRow(job.userId);
      if (row.version !== job.version || row.review_required) return false;
      this.db.prepare("UPDATE subscriptions SET provider_id=?,subscription_url=?,provision_state='ready',used_traffic_bytes=?,traffic_limit_bytes=?,synced_at=?,last_error=NULL WHERE user_id=? AND version=?")
        .run(result.id, result.subscriptionUrl, result.usedTrafficBytes, result.totalTrafficBytes, this.now(), job.userId, job.version);
      this.db.prepare("UPDATE provisioning_outbox SET status='done',last_error=NULL,updated_at=? WHERE user_id=? AND version=?").run(this.now(), job.userId, job.version);
      return true;
    });
  }
  markProvisionFailed(job: ProvisionJob, errorCode = 'PROVIDER_UNAVAILABLE') {
    const safeCode = /^[A-Z0-9_]{1,64}$/.test(errorCode) ? errorCode : 'PROVIDER_UNAVAILABLE';
    this.db.prepare(`UPDATE provisioning_outbox SET attempts=attempts+1,last_error=?,retry_at=?+min(600000,10000*(1<<min(attempts,6))),updated_at=?
      WHERE user_id=? AND version=? AND status='pending'`).run(safeCode, this.now(), this.now(), job.userId, job.version);
    this.db.prepare("UPDATE subscriptions SET provision_state='error',last_error=? WHERE user_id=? AND version=?").run(safeCode, job.userId, job.version);
  }
  private queueSuspension(userId: string) {
    this.db.prepare('UPDATE subscriptions SET review_required=1,version=version+1 WHERE user_id=?').run(userId);
    this.db.prepare("UPDATE provisioning_outbox SET status='review' WHERE user_id=?").run(userId);
    this.db.prepare(`INSERT INTO suspension_outbox(user_id,status,attempts,retry_at,updated_at) VALUES (?,'pending',0,0,?)
      ON CONFLICT(user_id) DO UPDATE SET status='pending',attempts=0,retry_at=0,last_error=NULL,updated_at=excluded.updated_at`).run(userId, this.now());
  }
  listPendingSuspensions(limit = 10): SuspensionJob[] {
    integer(limit, 1, 50, 'SUSPENSION_LIMIT');
    const rows = this.db.prepare(`SELECT s.user_id,s.provider_username FROM suspension_outbox o JOIN subscriptions s ON s.user_id=o.user_id
      WHERE o.status='pending' AND o.retry_at<=? AND s.review_required=1 ORDER BY o.updated_at,s.user_id LIMIT ?`).all(this.now(), limit) as Array<{ user_id: string; provider_username: string }>;
    return rows.map(row => ({ userId: row.user_id, providerUsername: row.provider_username }));
  }
  markSuspended(job: SuspensionJob | string) {
    const userId = typeof job === 'string' ? job : job.userId;
    return this.transaction(() => {
      this.db.prepare("UPDATE suspension_outbox SET status='done',last_error=NULL,updated_at=? WHERE user_id=?").run(this.now(), userId);
      this.db.prepare("UPDATE subscriptions SET provision_state='error',subscription_url=NULL,last_error='ACCOUNT_REVIEW_REQUIRED',synced_at=? WHERE user_id=? AND review_required=1").run(this.now(), userId);
    });
  }
  markSuspensionFailed(job: SuspensionJob | string, errorCode = 'PROVIDER_UNAVAILABLE') {
    const userId = typeof job === 'string' ? job : job.userId;
    const safeCode = /^[A-Z0-9_]{1,64}$/.test(errorCode) ? errorCode : 'PROVIDER_UNAVAILABLE';
    this.db.prepare(`UPDATE suspension_outbox SET attempts=attempts+1,last_error=?,retry_at=?+min(600000,10000*(1<<min(attempts,6))),updated_at=?
      WHERE user_id=? AND status='pending'`).run(safeCode, this.now(), this.now(), userId);
  }
  close() { if (!this.closed) { this.closed = true; this.db.close(); } }
}
