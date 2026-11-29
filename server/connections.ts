import { createHash, createHmac } from 'node:crypto';
import type { Store, User } from './store.js';
import type { Config } from './config.js';
import { createHappLink } from './happ.js';

type TokenRow = { user_id: string; generation: number; token_hash: string };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export class Connections {
  constructor(private store: Store, private config: Config, private providerEnabled: boolean) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS subscription_access (
      user_id TEXT PRIMARY KEY REFERENCES users(id), generation INTEGER NOT NULL, token_hash TEXT UNIQUE NOT NULL
    )`);
  }

  private token(userId: string): string {
    if (this.config.appSecret.length < 32) throw new Error('APP_SECRET is required for subscription URLs');
    return this.store.transaction(() => {
      const row = this.store.db.prepare('SELECT * FROM subscription_access WHERE user_id=?').get(userId) as TokenRow | undefined;
      const generation = row?.generation ?? 1;
      const token = createHmac('sha256', this.config.appSecret).update(`nova:subscription:${userId}:${generation}`).digest('base64url');
      // A changed signing key replaces the old access hash after authenticated issuance.
      this.store.db.prepare(`INSERT INTO subscription_access(user_id,generation,token_hash) VALUES (?,?,?)
        ON CONFLICT(user_id) DO UPDATE SET token_hash=excluded.token_hash`).run(userId, generation, hash(token));
      return token;
    });
  }

  publicState(user: User): { ready: boolean; reason?: string; subscriptionUrl?: string; happUrl?: string } {
    if (user.isDemo || this.config.demoMode) return { ready: false, reason: 'Демо показывает работу кабинета. Настоящая VPN-конфигурация в этом режиме не создаётся.' };
    if (!this.providerEnabled) return { ready: false, reason: 'VPN-сервер ещё не подключён. Администратору нужно настроить Remnawave и сервер доступа.' };
    const subscription = this.store.getSubscription(user.id);
    if (subscription.reviewRequired) return { ready: false, reason: 'Доступ приостановлен до проверки платежа. Обратитесь в поддержку.' };
    if (!subscription.expiresAt || Date.parse(subscription.expiresAt) <= Date.now()) return { ready: false, reason: 'Выберите и оплатите подписку, чтобы получить подключение.' };
    if (subscription.provisionState !== 'ready' || !subscription.providerSubscriptionUrl) return { ready: false, reason: 'Оплата учтена. Создаём доступ на VPN-сервере; обновите статус немного позже.' };
    const subscriptionUrl = `${this.config.appUrl}/s/${this.token(user.id)}`;
    return { ready: true, subscriptionUrl, happUrl: createHappLink(subscriptionUrl) };
  }

  resolve(token: unknown): { user: User; providerUrl: string } | null {
    if (!this.providerEnabled || this.config.demoMode || typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const row = this.store.db.prepare('SELECT * FROM subscription_access WHERE token_hash=?').get(hash(token)) as TokenRow | undefined;
    if (!row) return null;
    const user = this.store.getUser(row.user_id);
    if (!user || user.isDemo) return null;
    const subscription = this.store.getSubscription(user.id);
    if (subscription.status !== 'active' || subscription.reviewRequired || subscription.provisionState !== 'ready' || !subscription.providerSubscriptionUrl) return null;
    // Signing-key rotation must invalidate previously issued URLs immediately.
    const expected = createHmac('sha256', this.config.appSecret).update(`nova:subscription:${user.id}:${row.generation}`).digest('base64url');
    if (hash(expected) !== row.token_hash) return null;
    return { user, providerUrl: subscription.providerSubscriptionUrl };
  }
}
