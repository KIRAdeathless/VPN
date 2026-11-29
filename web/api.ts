import type { AppConfig, Connection, Me, Order, User } from './types';

export const isPreview = import.meta.env.VITE_PREVIEW_MODE === 'true';
let bearer = '';
const previewRequests = new Map<string, string>();

const demoConfig: AppConfig = {
  brand: 'NOVA VPN', mode: 'demo', happInstallUrl: 'https://happ.info/',
  referralBonusDays: 7, providerConfigured: false, paymentsEnabled: false,
  plans: [
    { id: 'month', name: '1 месяц', days: 30, stars: 100, deviceLimit: 3 },
    { id: 'quarter', name: '3 месяца', days: 90, stars: 270, deviceLimit: 3 },
    { id: 'year', name: '12 месяцев', days: 365, stars: 900, deviceLimit: 3 },
  ],
};

function initialDemo(): Me {
  return {
    user: { id: 'demo-preview', name: 'Александр', isDemo: true },
    subscription: {
      status: 'demo', expiresAt: new Date(Date.now() + 27 * 86400000).toISOString(),
      planId: 'month', deviceLimit: 3, usedTrafficBytes: 0, totalTrafficBytes: 0,
      configReady: false, lastSyncedAt: null,
    },
    referrals: {
      code: 'NOVA-DEMO', url: `${location.origin}/?ref=NOVA-DEMO`,
      invitedCount: 0, qualifiedCount: 0, bonusDays: 0,
    },
    orders: [],
  };
}

let preview = initialDemo();
if (isPreview) {
  try {
    const saved = JSON.parse(localStorage.getItem('nova.preview.v1') || 'null') as Me | null;
    if (saved?.user?.isDemo && saved.subscription && saved.referrals && Array.isArray(saved.orders)) preview = saved;
    preview.referrals.url = `${location.origin}/?ref=NOVA-DEMO`;
  } catch { /* Preview storage is optional and contains no credentials. */ }
}

function savePreview() {
  try { localStorage.setItem('nova.preview.v1', JSON.stringify(preview)); } catch { /* No persistence required. */ }
}

async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) {
    const error = data?.error;
    const message = typeof error === 'string' ? error :
      error && typeof error === 'object' && 'message' in error ? String(error.message) : 'Не удалось выполнить запрос. Повторите позже.';
    throw new Error(message);
  }
  return data as T;
}

export const api = {
  async config(): Promise<AppConfig> {
    return isPreview ? structuredClone(demoConfig) : request<AppConfig>('/api/config');
  },
  async authenticate(initData: string, referralCode?: string): Promise<User> {
    if (isPreview) return preview.user;
    const data = await request<{ token: string; user: User }>(initData ? '/api/auth/telegram' : '/api/auth/demo', { initData, referralCode });
    bearer = data.token;
    return data.user;
  },
  async me(): Promise<Me> {
    return isPreview ? structuredClone(preview) : request<Me>('/api/me');
  },
  async connection(): Promise<Connection> {
    return isPreview ? { ready: false, reason: 'В деморежиме настоящая VPN-конфигурация не создаётся.' } : request<Connection>('/api/connection');
  },
  async refreshConnection(): Promise<Connection> {
    if (!isPreview) return request<Connection>('/api/connection/refresh', {});
    return this.connection();
  },
  async createOrder(planId: string, requestId: string): Promise<{ order: Order; invoiceUrl?: string }> {
    if (!isPreview) return request('/api/orders', { planId, requestId });
    const existingId = previewRequests.get(requestId);
    if (existingId) {
      const existing = preview.orders.find(item => item.id === existingId);
      if (existing && existing.planId !== planId) throw new Error('Этот запрос уже использован для другого тарифа.');
      if (existing) return { order: structuredClone(existing) };
    }
    const plan = demoConfig.plans.find(item => item.id === planId);
    if (!plan) throw new Error('Тариф не найден');
    const order: Order = { id: crypto.randomUUID(), planId, stars: plan.stars, status: 'pending', createdAt: new Date().toISOString() };
    previewRequests.set(requestId, order.id);
    if (previewRequests.size > 100) previewRequests.delete(previewRequests.keys().next().value as string);
    preview.orders.unshift(order);
    preview.orders = preview.orders.slice(0, 100);
    savePreview();
    return { order: structuredClone(order) };
  },
  async confirmDemo(id: string): Promise<void> {
    if (!isPreview) { await request(`/api/orders/${encodeURIComponent(id)}/demo-confirm`, {}); return; }
    const order = preview.orders.find(item => item.id === id);
    if (!order) throw new Error('Заказ не найден');
    if (order.status === 'paid' || order.status === 'demo_paid') return;
    const plan = demoConfig.plans.find(item => item.id === order.planId);
    if (!plan) throw new Error('Тариф не найден');
    order.status = 'demo_paid';
    const expiresAt = Math.max(Date.now(), Date.parse(preview.subscription.expiresAt || '') || 0) + plan.days * 86400000;
    preview.subscription = { ...preview.subscription, status: 'demo', expiresAt: new Date(expiresAt).toISOString(), planId: plan.id, deviceLimit: plan.deviceLimit };
    savePreview();
  },
  async refreshOrder(id: string): Promise<void> {
    if (!isPreview) await request(`/api/orders/${encodeURIComponent(id)}/refresh`, {});
  },
  async logout(): Promise<void> {
    if (!isPreview && bearer) await request('/api/logout', {});
    bearer = '';
  },
};
