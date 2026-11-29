import { randomUUID } from 'node:crypto';
import { Store, StoreError } from './store.js';

/** Local simulation only. Never calls a bank, YooKassa or a real VPN provider. */
export class MockSbpPayments {
  constructor(private readonly store: Store) {}
  readonly enabled = true;

  async createPayment(userId: string, orderId: string, _email?: string) {
    const user = this.store.getUser(userId);
    const order = this.store.getOrder(userId, orderId);
    if (!user?.isDemo || order.paymentMethod !== 'sbp' || order.sbpTest !== true) throw new StoreError('SBP_MOCK_ONLY', 403);
    const existing = this.store.getSbpPayment(orderId);
    if (existing) return existing;
    return this.store.bindSbpPayment(userId, orderId, { paymentId: randomUUID(), confirmationUrl: null, test: true });
  }

  async refreshPayment(userId: string, orderId: string) {
    const user = this.store.getUser(userId);
    this.store.getOrder(userId, orderId);
    const payment = this.store.getSbpPayment(orderId);
    if (!user?.isDemo || !payment?.test) throw new StoreError('SBP_MOCK_ONLY', 403);
    return payment;
  }

  confirm(userId: string, orderId: string) {
    const user = this.store.getUser(userId);
    const order = this.store.getOrder(userId, orderId);
    const payment = this.store.getSbpPayment(orderId);
    if (!user?.isDemo || order.paymentMethod !== 'sbp' || order.sbpTest !== true || !payment?.test || order.rubKopecks === null) throw new StoreError('SBP_MOCK_ONLY', 403);
    return this.store.settleSbpPayment({ orderId, paymentId: payment.paymentId, rubKopecks: order.rubKopecks, currency: 'RUB', test: true });
  }
}
