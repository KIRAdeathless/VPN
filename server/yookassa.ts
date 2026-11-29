import { createHash } from 'node:crypto';
import { Store, StoreError } from './store.js';
import type { Order } from './store.js';

type Json = Record<string, unknown>;
const object = (value: unknown): Json | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const RESPONSE_LIMIT = 128 * 1024;
const RETRY_WINDOW = 23 * 60 * 60_000;

export type SbpPaymentState = { paymentId: string; confirmationUrl: string | null; status: string; test: boolean };
export type SbpReceipt = { taxSystemCode: number; vatCode: number; paymentMode: 'full_prepayment' | 'prepayment' | 'advance' | 'full_payment' | 'partial_payment' | 'credit' | 'credit_payment' };
export type SbpResult = { credited: boolean; userId?: string; inviterId?: string; rewardGranted?: boolean; reviewRequired?: boolean };

function fail(code: string, status = 502): never { throw new StoreError(code, status); }
function money(value: unknown): number {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,8})\.\d{2}$/.test(value)) fail('YOOKASSA_INVALID_RESPONSE');
  const [rubles, kopecks] = value.split('.');
  const result = Number(rubles) * 100 + Number(kopecks);
  if (!Number.isSafeInteger(result)) fail('YOOKASSA_INVALID_RESPONSE');
  return result;
}
function amount(kopecks: number) { return `${Math.floor(kopecks / 100)}.${String(kopecks % 100).padStart(2, '0')}`; }
function confirmation(value: unknown): string | null {
  const item = object(value);
  if (!item || item.confirmation_url === undefined) return null;
  if (item.type !== 'redirect' || typeof item.confirmation_url !== 'string' || item.confirmation_url.length > 4096) fail('YOOKASSA_INVALID_RESPONSE');
  let url: URL;
  try { url = new URL(item.confirmation_url); } catch { return fail('YOOKASSA_INVALID_RESPONSE'); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
    !['yoomoney.ru', 'yookassa.ru'].some(domain => host === domain || host.endsWith(`.${domain}`))) fail('YOOKASSA_INVALID_RESPONSE');
  return url.href;
}

/** YooKassa server-to-server SBP integration for the independent web checkout. */
export class SbpPayments {
  private readonly store: Store;
  private readonly shopId: string;
  private readonly secretKey: string;
  readonly testMode: boolean;
  private readonly returnUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly receipt: SbpReceipt | undefined;
  private readonly creating = new Map<string, Promise<SbpPaymentState>>();

  constructor(options: { store: Store; shopId: string; secretKey: string; testMode?: boolean; returnUrl: string; fetchFn?: typeof fetch; now?: () => number; receipt?: SbpReceipt }) {
    this.store = options.store; this.shopId = options.shopId; this.secretKey = options.secretKey;
    this.testMode = options.testMode ?? false; this.returnUrl = options.returnUrl;
    this.fetchFn = options.fetchFn ?? globalThis.fetch; this.now = options.now ?? Date.now; this.receipt = options.receipt;
    if (this.shopId && !/^\d{1,20}$/.test(this.shopId) || /[\r\n:]/.test(this.secretKey)) fail('YOOKASSA_CONFIGURATION', 500);
    let url: URL;
    try { url = new URL(this.returnUrl); } catch { return fail('YOOKASSA_CONFIGURATION', 500); }
    if (!['http:', 'https:'].includes(url.protocol) || this.enabled && url.protocol !== 'https:' || url.username || url.password || url.hash) fail('YOOKASSA_CONFIGURATION', 500);
    if (this.receipt && (!Number.isInteger(this.receipt.taxSystemCode) || this.receipt.taxSystemCode < 1 || this.receipt.taxSystemCode > 6 ||
      !Number.isInteger(this.receipt.vatCode) || this.receipt.vatCode < 1 || this.receipt.vatCode > 12 ||
      !['full_prepayment', 'prepayment', 'advance', 'full_payment', 'partial_payment', 'credit', 'credit_payment'].includes(this.receipt.paymentMode))) fail('YOOKASSA_CONFIGURATION', 500);
  }
  get enabled() { return Boolean(this.shopId && this.secretKey); }

  private async json(response: Response): Promise<Json> {
    const declared = response.headers.get('content-length');
    if (declared && Number(declared) > RESPONSE_LIMIT) fail('YOOKASSA_API_UNAVAILABLE');
    const reader = response.body?.getReader();
    if (!reader) fail('YOOKASSA_API_UNAVAILABLE');
    const chunks: Uint8Array[] = []; let bytes = 0;
    try {
      for (;;) {
        const chunk = await reader.read(); if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > RESPONSE_LIMIT) fail('YOOKASSA_API_UNAVAILABLE');
        chunks.push(chunk.value);
      }
      const result = object(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
      if (!result) fail('YOOKASSA_INVALID_RESPONSE');
      return result;
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  }
  private async api(resource: string, body?: Json, idempotenceKey?: string): Promise<Json> {
    if (!this.enabled) fail('SBP_NOT_CONFIGURED', 503);
    try {
      const response = await this.fetchFn(`https://api.yookassa.ru/v3/${resource}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: `Basic ${Buffer.from(`${this.shopId}:${this.secretKey}`).toString('base64')}`,
          ...(body ? { 'content-type': 'application/json' } : {}), ...(idempotenceKey ? { 'Idempotence-Key': idempotenceKey } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000), redirect: 'error',
      });
      if (!response.ok) { await response.body?.cancel().catch(() => {}); fail('YOOKASSA_API_UNAVAILABLE'); }
      return await this.json(response);
    } catch { return fail('YOOKASSA_API_UNAVAILABLE'); }
  }
  private order(userId: string, orderId: string): Order {
    const order = this.store.getOrder(userId, orderId); const user = this.store.getUser(userId);
    if (order.paymentMethod !== 'sbp' || order.sbpTest !== this.testMode || user?.isDemo !== this.testMode || !order.rubKopecks) fail('SBP_ORDER_MISMATCH', 409);
    return order;
  }
  private validate(remote: Json, order: Order, expectedId?: string) {
    const metadata = object(remote.metadata); const payment = object(remote.payment_method); const total = object(remote.amount); const recipient = object(remote.recipient);
    if (typeof remote.id !== 'string' || !ID.test(remote.id) || expectedId && remote.id !== expectedId || remote.test !== this.testMode ||
      metadata?.order_id !== order.id || metadata.user_id !== order.userId || payment?.type !== 'sbp' ||
      total?.currency !== 'RUB' || money(total.value) !== order.rubKopecks ||
      recipient && recipient.account_id !== this.shopId || !['pending', 'waiting_for_capture', 'succeeded', 'canceled'].includes(String(remote.status)) ||
      typeof remote.paid !== 'boolean' || remote.status === 'succeeded' && remote.paid !== true || remote.status === 'waiting_for_capture') fail('SBP_PAYMENT_MISMATCH', 409);
    return { paymentId: remote.id, confirmationUrl: confirmation(remote.confirmation), status: String(remote.status), test: remote.test as boolean };
  }
  private localState(userId: string, orderId: string): SbpPaymentState | null {
    const payment = this.store.getSbpPayment(orderId); if (!payment) return null;
    const order = this.order(userId, orderId);
    return { paymentId: payment.paymentId, confirmationUrl: payment.confirmationUrl, status: order.status === 'paid' ? 'succeeded' : order.status === 'failed' ? 'canceled' : order.status === 'review' ? 'review' : 'pending', test: payment.test };
  }
  async createPayment(userId: string, orderId: string, receiptEmail?: string): Promise<SbpPaymentState> {
    if (!this.enabled) fail('SBP_NOT_CONFIGURED', 503);
    const order = this.order(userId, orderId);
    const existing = this.localState(userId, orderId); if (existing) return existing;
    if (order.status !== 'pending') fail('ORDER_NOT_PAYABLE', 409);
    let email: string | undefined;
    if (this.receipt) {
      if (typeof receiptEmail !== 'string' || receiptEmail.length > 254 || !/^[^\s@\u0000-\u001f]+@[^\s@\u0000-\u001f]+\.[^\s@\u0000-\u001f]+$/.test(receiptEmail)) fail('SBP_RECEIPT_EMAIL_REQUIRED', 400);
      email = receiptEmail.trim();
    }
    const value = amount(order.rubKopecks!);
    const body: Json = { amount: { value, currency: 'RUB' }, capture: true, payment_method_data: { type: 'sbp' },
      confirmation: { type: 'redirect', return_url: this.returnUrl }, description: `NOVA VPN: ${order.days} дней`,
      metadata: { order_id: order.id, user_id: order.userId },
      ...(this.receipt ? { receipt: { customer: { email }, tax_system_code: this.receipt.taxSystemCode,
        items: [{ description: `VPN на ${order.days} дней`, quantity: '1.00', amount: { value, currency: 'RUB' }, vat_code: this.receipt.vatCode,
          payment_subject: 'service', payment_mode: this.receipt.paymentMode }] } } : {}) };
    const requestHash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    const attempt = this.store.registerSbpRequest(userId, order.id, requestHash);
    if (Date.parse(attempt.createdAt) + RETRY_WINDOW <= this.now()) fail('SBP_RECONCILIATION_REQUIRED', 409);
    const inFlight = this.creating.get(order.id); if (inFlight) return inFlight;
    const operation = (async () => {
      const remote = await this.api('payments', body, order.id);
      const state = this.validate(remote, order);
      if (state.status === 'pending' && !state.confirmationUrl) fail('YOOKASSA_INVALID_RESPONSE');
      this.store.bindSbpPayment(userId, order.id, state);
      this.reconcile(order, remote, state);
      return state;
    })();
    this.creating.set(order.id, operation);
    try { return await operation; } finally { this.creating.delete(order.id); }
  }
  private reconcile(order: Order, remote: Json, state: SbpPaymentState): SbpResult {
    if (state.status === 'succeeded') {
      const refunded = object(remote.refunded_amount);
      if (refunded && refunded.currency !== 'RUB') fail('SBP_REFUND_MISMATCH', 409);
      if (refunded && money(refunded.value) > 0) {
        const rubKopecks = money(refunded.value);
        if (rubKopecks > order.rubKopecks!) fail('SBP_REFUND_MISMATCH', 409);
        return this.store.transaction(() => {
          this.store.settleSbpPayment({ orderId: order.id, paymentId: state.paymentId, rubKopecks: order.rubKopecks!, currency: 'RUB', test: state.test });
          return this.store.reviewSbpRefundedPayment({ orderId: order.id, paymentId: state.paymentId, rubKopecks, currency: 'RUB', test: state.test });
        });
      }
      return this.store.settleSbpPayment({ orderId: order.id, paymentId: state.paymentId, rubKopecks: order.rubKopecks!, currency: 'RUB', test: state.test });
    }
    if (state.status === 'canceled') this.store.markSbpCanceled(order.id, state.paymentId);
    return { credited: false };
  }
  async refreshPayment(userId: string, orderId: string): Promise<SbpPaymentState & SbpResult> {
    const order = this.order(userId, orderId); const stored = this.store.getSbpPayment(orderId);
    if (!stored) fail('SBP_PAYMENT_NOT_CREATED', 409);
    const remote = await this.api(`payments/${stored.paymentId}`); const state = this.validate(remote, order, stored.paymentId);
    return { ...state, ...this.reconcile(order, remote, state) };
  }
  async handleNotification(raw: unknown): Promise<SbpResult> {
    const notification = object(raw); const item = object(notification?.object);
    if (notification?.type !== 'notification' || !['payment.succeeded', 'payment.canceled', 'refund.succeeded'].includes(String(notification.event)) || typeof item?.id !== 'string' || !ID.test(item.id)) fail('INVALID_SBP_NOTIFICATION', 400);
    if (notification.event === 'refund.succeeded') return this.refund(item.id);
    // The notification is only a hint. Even its metadata and status are untrusted.
    const remote = await this.api(`payments/${item.id}`);
    const metadata = object(remote.metadata); const orderId = metadata?.order_id;
    const stored = typeof orderId === 'string' ? this.store.getOrderForPayment(orderId) : null;
    if (!stored) return { credited: false };
    const order = this.order(stored.userId, stored.id); const state = this.validate(remote, order, item.id);
    this.store.bindSbpPayment(order.userId, order.id, state);
    return this.reconcile(order, remote, state);
  }
  private async refund(refundId: string): Promise<SbpResult> {
    const refund = await this.api(`refunds/${refundId}`); const total = object(refund.amount);
    if (refund.id !== refundId || typeof refund.payment_id !== 'string' || !ID.test(refund.payment_id) || total?.currency !== 'RUB') fail('SBP_REFUND_MISMATCH', 409);
    if (refund.status !== 'succeeded') return { credited: false };
    const remote = await this.api(`payments/${refund.payment_id}`); const metadata = object(remote.metadata);
    const stored = typeof metadata?.order_id === 'string' ? this.store.getOrderForPayment(metadata.order_id) : null;
    if (!stored) return { credited: false };
    const order = this.order(stored.userId, stored.id); const state = this.validate(remote, order, refund.payment_id);
    if (state.status !== 'succeeded' || money(total.value) < 1 || money(total.value) > order.rubKopecks!) fail('SBP_REFUND_MISMATCH', 409);
    this.store.bindSbpPayment(order.userId, order.id, state);
    // A refund can arrive before the success notification. Preserve both records, then suspend.
    return this.store.transaction(() => {
      this.store.settleSbpPayment({ orderId: order.id, paymentId: state.paymentId, rubKopecks: order.rubKopecks!, currency: 'RUB', test: state.test });
      return this.store.markSbpRefundReview({ orderId: order.id, paymentId: state.paymentId, refundId, rubKopecks: money(total.value), currency: 'RUB', test: state.test });
    });
  }
}
