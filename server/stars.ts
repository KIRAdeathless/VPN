import { Store, StoreError } from './store.js';

type JsonRecord = Record<string, unknown>;
const record = (value: unknown): JsonRecord | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
const ORDER_TTL = 30 * 60_000;
const MAX_RESPONSE = 64 * 1024;

/** Telegram Stars for VPN access. No browser callback can settle an order. */
export class StarsPayments {
  private readonly store: Store;
  private readonly botToken: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly allowPreCheckout: () => boolean;
  private readonly creating = new Map<string, Promise<string>>();

  constructor({ store, botToken, fetchFn = globalThis.fetch, now = Date.now, allowPreCheckout = () => true }: { store: Store; botToken: string; fetchFn?: typeof fetch; now?: () => number; allowPreCheckout?: () => boolean }) {
    this.store = store; this.botToken = botToken; this.fetchFn = fetchFn; this.now = now; this.allowPreCheckout = allowPreCheckout;
  }
  get enabled() { return Boolean(this.botToken); }
  isConfigured() { return this.enabled; }
  publicStatus() { return { enabled: this.enabled, currency: 'XTR' }; }

  private async readJson(response: Response): Promise<unknown> {
    const length = response.headers?.get('content-length');
    if (length && Number(length) > MAX_RESPONSE) throw new Error();
    if (response.body?.getReader) {
      const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
      try {
        for (;;) {
          const chunk = await reader.read(); if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > MAX_RESPONSE) throw new Error();
          chunks.push(chunk.value);
        }
      } catch (error) { await reader.cancel().catch(() => {}); throw error; }
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    }
    const json: unknown = await response.json();
    if (Buffer.byteLength(JSON.stringify(json)) > MAX_RESPONSE) throw new Error();
    return json;
  }
  private async botApi(method: string, body: JsonRecord): Promise<unknown> {
    if (!this.enabled) throw new StoreError('STARS_NOT_CONFIGURED', 503);
    try {
      const response = await this.fetchFn(`https://api.telegram.org/bot${this.botToken}/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(method === 'answerPreCheckoutQuery' ? 8_000 : 15_000), redirect: 'error',
      });
      const data = record(await this.readJson(response));
      if (!response.ok || !data || data.ok !== true) throw new Error();
      return data.result;
    } catch { throw new StoreError('TELEGRAM_API_UNAVAILABLE', 502); }
  }

  async createInvoice(userId: string, orderId: string): Promise<string> {
    if (!this.enabled) throw new StoreError('STARS_NOT_CONFIGURED', 503);
    const user = this.store.getUser(userId); const order = this.store.getOrder(userId, orderId);
    if (!user || user.isDemo || !user.telegramId || order.mode !== 'live' || order.paymentMethod !== 'stars') throw new StoreError('LIVE_TELEGRAM_USER_REQUIRED', 403);
    if (!['pending', 'authorized'].includes(order.status) || Date.parse(order.createdAt) + ORDER_TTL <= this.now()) throw new StoreError('ORDER_NOT_PAYABLE', 409);
    if (order.invoiceUrl) return order.invoiceUrl;
    const existing = this.creating.get(order.id); if (existing) return existing;
    const creation = this.createRemoteInvoice(userId, orderId);
    this.creating.set(orderId, creation);
    try { return await creation; } finally { this.creating.delete(orderId); }
  }
  private async createRemoteInvoice(userId: string, orderId: string): Promise<string> {
    const order = this.store.getOrder(userId, orderId);
    const result = await this.botApi('createInvoiceLink', {
      title: 'NOVA VPN', description: `Доступ к VPN на ${order.days} дней. До ${order.deviceLimit} устройств.`,
      payload: `vpn:${order.id}`, provider_token: '', currency: 'XTR',
      prices: [{ label: `Подписка на ${order.days} дней`, amount: order.stars }],
    });
    if (typeof result !== 'string') throw new StoreError('INVALID_TELEGRAM_INVOICE', 502);
    return this.store.setInvoiceUrl(userId, orderId, result);
  }
  private orderId(payload: unknown): string | null {
    return typeof payload === 'string' && /^vpn:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(payload) ? payload.slice(4) : null;
  }
  private payer(from: unknown): string | null {
    const user = record(from);
    return user && user.is_bot !== true && typeof user.id === 'number' && Number.isSafeInteger(user.id) && user.id > 0 ? String(user.id) : null;
  }

  /** Called only after the HTTP layer authenticates the Telegram webhook secret. */
  async handleUpdate(raw: unknown): Promise<{ credited: boolean; userId?: string; inviterId?: string; rewardGranted?: boolean; reviewRequired?: boolean }> {
    const update = record(raw); if (!update) throw new StoreError('INVALID_TELEGRAM_UPDATE');
    const query = record(update.pre_checkout_query);
    if (query) {
      const id = this.orderId(query.invoice_payload); const payer = this.payer(query.from);
      let approved = false;
      if (this.allowPreCheckout() && id && payer && typeof query.id === 'string' && query.id.length > 0 && query.id.length <= 200 && typeof query.currency === 'string' && typeof query.total_amount === 'number') {
        approved = this.store.authorizeStarsOrder({ orderId: id, queryId: query.id, telegramId: payer, currency: query.currency, totalAmount: query.total_amount });
      }
      if (typeof query.id !== 'string' || query.id.length > 200 || !query.id) throw new StoreError('INVALID_PRECHECKOUT_QUERY');
      await this.botApi('answerPreCheckoutQuery', { pre_checkout_query_id: query.id, ok: approved,
        ...(approved ? {} : { error_message: 'Счёт недоступен или его параметры изменились. Создайте новый счёт в приложении.' }) });
      return { credited: false };
    }
    const message = record(update.message); if (!message) return { credited: false };
    const payment = record(message.successful_payment);
    if (payment) {
      const orderId = this.orderId(payment.invoice_payload); const telegramId = this.payer(message.from);
      if (!orderId || !telegramId || typeof payment.telegram_payment_charge_id !== 'string' || typeof payment.currency !== 'string' || typeof payment.total_amount !== 'number') throw new StoreError('INVALID_STARS_PAYMENT');
      return this.store.settleStarsPayment({ orderId, telegramId, chargeId: payment.telegram_payment_charge_id, currency: payment.currency, totalAmount: payment.total_amount });
    }
    const refund = record(message.refunded_payment);
    if (refund) {
      const telegramId = this.payer(message.from);
      if (!telegramId || typeof refund.telegram_payment_charge_id !== 'string' || typeof refund.currency !== 'string' || typeof refund.total_amount !== 'number') throw new StoreError('INVALID_STARS_REFUND');
      return this.store.markStarsRefundReview({ telegramId, chargeId: refund.telegram_payment_charge_id, currency: refund.currency, totalAmount: refund.total_amount });
    }
    if (typeof message.text === 'string' && message.text.startsWith('/paysupport')) {
      const chat = record(message.chat);
      if (chat && typeof chat.id === 'number' && Number.isSafeInteger(chat.id)) await this.botApi('sendMessage', {
        chat_id: chat.id, text: 'По вопросам оплаты откройте раздел «Поддержка» в NOVA VPN. Укажите идентификатор заказа из истории. Не присылайте коды входа, пароли и ссылку подписки.',
      });
    }
    return { credited: false };
  }
}
