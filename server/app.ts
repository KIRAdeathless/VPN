import express from 'express';
import helmet from 'helmet';
import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import type { Config } from './config.js';
import { Store, StoreError } from './store.js';
import type { User, Order } from './store.js';
import { validateInitData } from './telegram.js';
import { StarsPayments } from './stars.js';
import { SbpPayments } from './yookassa.js';
import { MockSbpPayments } from './sbp-mock.js';
import { RemnawaveProvider, ProviderError } from './vpn-provider.js';
import { SubscriptionError, safeFetchSubscription } from './happ.js';
import { Provisioner } from './provisioner.js';
import type { VpnProvider } from './provisioner.js';
import { Connections } from './connections.js';
import { createRateLimit } from './rate-limit.js';
import type { Request, Response, NextFunction } from 'express';

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
function reject(status: number, code: string, message: string): never { throw new HttpError(status, code, message); }
const codePattern = /^[A-Za-z0-9_-]{6,64}$/;
const publicUser = (user: User) => ({ id: user.id, name: user.name, isDemo: user.isDemo });
const publicOrder = (order: Order) => ({ id: order.id, planId: order.planId, stars: order.stars, paymentMethod: order.paymentMethod, rubKopecks: order.rubKopecks, status: order.status, createdAt: order.createdAt, paidAt: order.paidAt, mode: order.mode });

export function createApplication(options: {
  config?: Config; store?: Store; provider?: VpnProvider; stars?: StarsPayments;
  fetchFn?: typeof globalThis.fetch; enableTimers?: boolean; clientDirectory?: string;
} = {}) {
  const config = options.config ?? loadConfig();
  const store = options.store ?? new Store(config.dbPath, { referralBonusDays: config.referralBonusDays });
  const provider = options.provider ?? new RemnawaveProvider({ baseUrl: config.remnawaveUrl, apiToken: config.remnawaveToken,
    squadIds: config.squadIds, subscriptionHosts: config.subscriptionHosts, ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}) });
  const stars = options.stars ?? new StarsPayments({ store, botToken: config.botToken,
    allowPreCheckout: () => !config.demoMode && config.paymentsEnabled && provider.enabled,
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}) });
  const provisioner = new Provisioner(store, provider, !config.demoMode);
  const sbp = config.sbpMode === 'mock' ? new MockSbpPayments(store) : new SbpPayments({ store,
    shopId: config.yookassaShopId, secretKey: config.yookassaSecretKey, testMode: false,
    returnUrl: `${config.appUrl}/billing`, ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    ...(config.yookassaTaxSystemCode !== null && config.yookassaVatCode !== null ? { receipt: {
      taxSystemCode: config.yookassaTaxSystemCode, vatCode: config.yookassaVatCode, paymentMode: config.yookassaPaymentMode,
    } } : {}),
  });
  const connections = new Connections(store, config, provider.enabled);
  if (config.demoMode && store.db.prepare('SELECT 1 FROM users WHERE is_demo=0 LIMIT 1').get()) {
    throw new Error('Use a separate DEMO database; live users require the live suspension worker');
  }
  const app = express();
  app.disable('x-powered-by'); app.enable('case sensitive routing'); app.enable('strict routing');
  if (config.trustProxy) app.set('trust proxy', config.trustProxy.split(',').map(value => value.trim()));
  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 15000, keepAliveTimeout: 5000 }, app);
  server.maxConnections = 512; server.maxHeadersCount = 64; server.maxRequestsPerSocket = 100;
  server.setTimeout(20000, socket => socket.destroy());
  const rate = createRateLimit();
  const sessions = new WeakMap<Request, { user: User; token: string }>();
  const billingSessions = new WeakMap<Request, User>();
  let externalWork = 0;
  let ordinaryWork = 0;
  const pending = new Set<Promise<unknown>>();
  let closed = false;
  const paymentsEnabled = () => !config.demoMode && config.paymentsEnabled && provider.enabled && Boolean(config.botToken && config.webhookSecret);
  const sbpEnabled = () => config.sbpMode === 'mock' && config.demoMode || config.sbpMode === 'live' && !config.demoMode && provider.enabled && sbp.enabled;
  const publicSbpPayment = (orderId: string) => {
    const payment = store.getSbpPayment(orderId);
    return payment ? { paymentId: payment.paymentId, confirmationUrl: payment.confirmationUrl, status: payment.status, test: payment.test } : null;
  };
  const publicConfig = () => ({ brand: config.brand, mode: config.demoMode ? 'demo' : 'live', botUsername: config.botUsername,
    supportUrl: config.supportUrl, supportUsername: config.supportUrl?.startsWith('https://t.me/') ? config.supportUrl.slice(13) : undefined,
    happInstallUrl: 'https://happ.info/', referralBonusDays: config.referralBonusDays, plans: config.plans,
    paymentsEnabled: paymentsEnabled(), providerConfigured: !config.demoMode && provider.enabled });
  function me(user: User) {
    const sub = store.getSubscription(user.id);
    const stats = store.referralStats(user.id);
    const ready = !user.isDemo && !config.demoMode && provider.enabled && sub.status === 'active' && sub.provisionState === 'ready' && Boolean(sub.providerSubscriptionUrl);
    return { user: publicUser(user), subscription: {
      status: sub.status, expiresAt: sub.expiresAt, planId: sub.planId, deviceLimit: sub.deviceLimit,
      usedTrafficBytes: sub.usedTrafficBytes, totalTrafficBytes: sub.totalTrafficBytes, configReady: ready, lastSyncedAt: sub.lastSyncedAt,
    }, referrals: { ...stats, url: config.botUsername && !user.isDemo ? `https://t.me/${config.botUsername}?startapp=ref_${stats.code}` : null },
    orders: store.listOrders(user.id).map(publicOrder) };
  }
  function user(req: Request): User { const session = sessions.get(req); return session?.user ?? reject(401, 'UNAUTHORIZED', 'Откройте приложение заново через Telegram.'); }
  function authenticate(req: Request, res: Response, next: NextFunction) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') || '')?.[1];
    const account = token ? store.resolveSession(token) : null;
    if (!account || (!config.demoMode && account.isDemo)) return next(new HttpError(401, 'UNAUTHORIZED', 'Откройте приложение заново через Telegram.'));
    if (!rate.take(`user:${account.id}`, 180, 60)) { res.setHeader('Retry-After', '10'); return next(new HttpError(429, 'RATE_LIMITED', 'Слишком много запросов. Повторите позже.')); }
    sessions.set(req, { user: account, token: token! }); next();
  }
  function cashier(req: Request, res: Response, next: NextFunction) {
    if (!rate.take(`cashier:${user(req).id}`, 12, 4)) { res.setHeader('Retry-After', '10'); return next(new HttpError(429, 'RATE_LIMITED', 'Повторите операцию немного позже.')); }
    next();
  }
  function billingUser(req: Request): User { return billingSessions.get(req) ?? reject(401, 'BILLING_ACCESS_REQUIRED', 'Откройте вашу платёжную ссылку заново.'); }
  function authenticateBilling(req: Request, res: Response, next: NextFunction) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') || '')?.[1];
    const account = token ? store.resolveBillingAccess(token) : null;
    if (!account || account.isDemo !== config.demoMode) return next(new HttpError(401, 'BILLING_ACCESS_REQUIRED', 'Платёжная ссылка истекла или недоступна.'));
    if (!rate.take(`billing:${account.id}`, 40, 6)) { res.setHeader('Retry-After', '10'); return next(new HttpError(429, 'RATE_LIMITED', 'Повторите немного позже.')); }
    billingSessions.set(req, account); next();
  }
  function expensive(handler: (req: Request, res: Response) => Promise<unknown>, { webhook = false } = {}) {
    return async (req: Request, res: Response) => {
      if (externalWork >= 4 || !webhook && ordinaryWork >= 3) { res.setHeader('Retry-After', '2'); reject(503, 'SERVER_BUSY', 'Сервис занят. Повторите позже.'); }
      externalWork++;
      if (!webhook) ordinaryWork++;
      const task = Promise.resolve().then(() => handler(req, res)); pending.add(task);
      try { await task; } finally { externalWork--; if (!webhook) ordinaryWork--; pending.delete(task); }
    };
  }
  const kick = () => { void provisioner.flush().catch(() => { /* Durable jobs remain pending. */ }); };
  let sbpReconciliation: Promise<void> | null = null;
  function reconcileSbp(): Promise<void> {
    if (sbpReconciliation) return sbpReconciliation;
    if (closed || config.sbpMode !== 'live' || !(sbp instanceof SbpPayments) || !sbp.enabled || externalWork >= 4 || ordinaryWork >= 3) return Promise.resolve();
    const job = store.listPendingSbpReconciliation(1)[0];
    if (!job || !store.claimSbpReconciliation(job.orderId)) return Promise.resolve();
    externalWork++; ordinaryWork++;
    const task = Promise.resolve().then(async () => {
      await sbp.refreshPayment(job.userId, job.orderId); kick();
    }).catch(() => { /* The durable backoff preserves retries without logging payment secrets. */ }).finally(() => {
      externalWork--; ordinaryWork--; pending.delete(task); sbpReconciliation = null;
    });
    sbpReconciliation = task; pending.add(task); return task;
  }

  app.use(helmet({ contentSecurityPolicy: { directives: {
    defaultSrc: ["'self'"], scriptSrc: ["'self'", 'https://telegram.org'],
    styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"],
    frameAncestors: ["'self'", 'https://web.telegram.org', 'https://*.telegram.org'], objectSrc: ["'none'"],
    upgradeInsecureRequests: config.demoMode ? null : [],
  } }, crossOriginEmbedderPolicy: false, referrerPolicy: { policy: 'no-referrer' } }));
  app.use((req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.path.startsWith('/api/') || req.path.startsWith('/s/') || req.path === '/billing') res.setHeader('Cache-Control', 'no-store, private');
    if (!['GET', 'HEAD', 'POST'].includes(req.method)) return next(new HttpError(405, 'METHOD_NOT_ALLOWED', 'Метод не поддерживается.'));
    if (req.method === 'POST' && req.path !== '/api/telegram/webhook' && !req.path.startsWith('/api/yookassa/webhook/')) {
      const origin = req.get('origin');
      if (req.get('sec-fetch-site') === 'cross-site' || origin && origin !== new URL(config.appUrl).origin) return next(new HttpError(403, 'INVALID_ORIGIN', 'Запрос из другого источника отклонён.'));
    }
    next();
  });
  app.use(rate.middleware);
  app.use((req, _res, next) => {
    if (req.method === 'POST' && req.path.startsWith('/api/yookassa/webhook/')) {
      const supplied = Buffer.from(req.path.slice('/api/yookassa/webhook/'.length));
      const expected = Buffer.from(config.yookassaWebhookSecret);
      if (config.sbpMode !== 'live' || !expected.length || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return next(new HttpError(403, 'INVALID_WEBHOOK', 'Webhook не авторизован.'));
    }
    if (req.method === 'POST' && req.path === '/api/telegram/webhook') {
      const supplied = Buffer.from(req.get('x-telegram-bot-api-secret-token') || '');
      const expected = Buffer.from(config.webhookSecret);
      if (!expected.length || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return next(new HttpError(403, 'INVALID_WEBHOOK', 'Webhook не авторизован.'));
    }
    next();
  });
  app.use(express.json({ limit: '32kb', inflate: false }));
  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.get('/api/config', (_req, res) => res.json(publicConfig()));
  app.post('/api/auth/demo', (req, res) => {
    if (!config.demoMode) reject(403, 'DEMO_DISABLED', 'Демо-вход отключён. Откройте приложение через Telegram.');
    const referralCode = typeof req.body?.referralCode === 'string' && codePattern.test(req.body.referralCode) ? req.body.referralCode : undefined;
    const account = store.createDemoUser({ ...(referralCode ? { referralCode } : {}) });
    res.json({ ...store.createSession(account.id, config.sessionTtlSeconds), user: publicUser(account) });
  });
  app.post('/api/auth/telegram', (req, res) => {
    let identity;
    try { identity = validateInitData(req.body?.initData, config.botToken); }
    catch { reject(401, 'INVALID_TELEGRAM_AUTH', 'Не удалось подтвердить вход. Откройте приложение заново у бота.'); }
    const referralCode = /^ref_([A-Za-z0-9_-]{6,64})$/.exec(identity.startParam || '')?.[1];
    // Even a Telegram-authenticated demo is isolated from real entitlements/provider users.
    const account = config.demoMode ? store.createDemoUser({ name: identity.name, ...(referralCode ? { referralCode } : {}) })
      : store.upsertTelegramUser({ telegramId: identity.telegramId, name: identity.name, ...(identity.username ? { username: identity.username } : {}), ...(referralCode ? { referralCode } : {}) });
    res.json({ ...store.createSession(account.id, config.sessionTtlSeconds), user: publicUser(account) });
  });
  app.get('/api/me', authenticate, (req, res) => res.json(me(user(req))));
  app.post('/api/logout', authenticate, (req, res) => { store.revokeSession(sessions.get(req)!.token); res.json({ ok: true }); });
  app.get('/api/history', authenticate, (req, res) => res.json({ orders: store.listOrders(user(req).id).map(publicOrder) }));
  app.post('/api/orders', authenticate, cashier, expensive(async (req, res) => {
    const account = user(req);
    if (!account.isDemo && !paymentsEnabled()) reject(503, 'PAYMENTS_NOT_CONFIGURED', 'Оплата пока недоступна: сервис готовится к запуску.');
    const plan = config.plans.find(item => item.id === req.body?.planId);
    if (!plan) reject(400, 'UNKNOWN_PLAN', 'Выберите доступный тариф.');
    if (typeof req.body?.requestId !== 'string') reject(400, 'INVALID_REQUEST_ID', 'Обновите страницу и повторите запрос.');
    const { rubKopecks: _rubKopecks, ...starsPlan } = plan;
    let order = store.createOrder(account.id, { ...starsPlan, planId: plan.id, requestId: req.body.requestId });
    if (account.isDemo || order.status === 'paid') return res.json({ order: publicOrder(order) });
    const invoiceUrl = await stars.createInvoice(account.id, order.id);
    order = store.getOrder(account.id, order.id);
    return res.json({ order: publicOrder(order), invoiceUrl });
  }));
  app.get('/api/orders/:id', authenticate, (req, res) => res.json({ order: publicOrder(store.getOrder(user(req).id, String(req.params.id))) }));
  app.post('/api/orders/:id/demo-confirm', authenticate, cashier, (req, res) => {
    if (!config.demoMode) reject(403, 'DEMO_DISABLED', 'Демо-операции отключены.');
    const result = store.confirmDemoOrder(user(req).id, String(req.params.id));
    res.json({ ...result, order: publicOrder(store.getOrder(user(req).id, String(req.params.id))) });
  });
  app.post('/api/orders/:id/refresh', authenticate, cashier, (req, res) => {
    // Telegram's invoice callback/return URL is never proof of successful payment.
    const order = store.getOrder(user(req).id, String(req.params.id));
    if (order.status === 'paid') kick();
    res.json({ order: publicOrder(order), ...me(user(req)) });
  });
  app.get('/api/connection', authenticate, (req, res) => res.json(connections.publicState(user(req))));
  app.post('/api/connection/refresh', authenticate, cashier, (req, res) => {
    const account = user(req);
    if (!account.isDemo && provider.enabled && rate.take(`sync:${account.id}`, 2, 1)) { store.queueProvisioning(account.id); kick(); }
    res.json(connections.publicState(account));
  });
  app.post('/api/telegram/webhook', expensive(async (req, res) => {
    const result = await stars.handleUpdate(req.body);
    kick(); res.json({ ok: true, credited: result.credited });
  }, { webhook: true }));
  // Independent web checkout. This capability cannot read VPN credentials or log in to the Mini App.
  app.get('/api/billing/config', (_req, res) => res.json({ mode: sbpEnabled() ? config.sbpMode : 'disabled',
    plans: config.plans.map(({ id, name, days, rubKopecks }) => ({ id, name, days, rubKopecks })),
    receiptEmailRequired: config.sbpMode === 'live' && config.yookassaTaxSystemCode !== null,
  }));
  app.post('/api/billing/demo', (req, res) => {
    if (!config.demoMode || config.sbpMode !== 'mock') reject(403, 'SBP_DEMO_DISABLED', 'Локальная симуляция отключена.');
    if (!rate.take(`billing-demo:${req.ip}`, 3, 2)) reject(429, 'RATE_LIMITED', 'Повторите немного позже.');
    const account = store.createDemoUser();
    res.json(store.createBillingAccess(account.id));
  });
  app.get('/api/billing/me', authenticateBilling, (req, res) => {
    const account = billingUser(req);
    res.json({ user: { name: account.name, isDemo: account.isDemo }, orders: store.listOrders(account.id).filter(order => order.paymentMethod === 'sbp').map(publicOrder) });
  });
  app.post('/api/billing/orders', authenticateBilling, expensive(async (req, res) => {
    if (!sbpEnabled()) reject(503, 'SBP_DISABLED', 'Оплата СБП пока недоступна.');
    const account = billingUser(req);
    const plan = config.plans.find(item => item.id === req.body?.planId);
    if (!plan) reject(400, 'UNKNOWN_PLAN', 'Выберите доступный тариф.');
    if (typeof req.body?.requestId !== 'string') reject(400, 'INVALID_REQUEST_ID', 'Обновите страницу и повторите запрос.');
    const order = store.createOrder(account.id, { ...plan, planId: plan.id, requestId: req.body.requestId,
      paymentMethod: 'sbp', sbpTest: config.sbpMode === 'mock',
    });
    if (order.status !== 'paid') await sbp.createPayment(account.id, order.id, req.body?.receiptEmail);
    res.json({ order: publicOrder(store.getOrder(account.id, order.id)), payment: publicSbpPayment(order.id) });
  }));
  app.post('/api/billing/orders/:id/refresh', authenticateBilling, expensive(async (req, res) => {
    const account = billingUser(req); const order = store.getOrder(account.id, String(req.params.id));
    if (order.paymentMethod !== 'sbp') reject(404, 'ORDER_NOT_FOUND', 'Заказ не найден.');
    await sbp.refreshPayment(account.id, order.id); kick();
    res.json({ order: publicOrder(store.getOrder(account.id, order.id)), payment: publicSbpPayment(order.id) });
  }));
  app.post('/api/billing/orders/:id/mock-confirm', authenticateBilling, (req, res) => {
    if (!config.demoMode || config.sbpMode !== 'mock' || !(sbp instanceof MockSbpPayments)) reject(403, 'SBP_DEMO_DISABLED', 'Локальная симуляция отключена.');
    const account = billingUser(req); const id = String(req.params.id);
    sbp.confirm(account.id, id);
    res.json({ order: publicOrder(store.getOrder(account.id, id)), payment: publicSbpPayment(id) });
  });
  app.post('/api/yookassa/webhook/:key', expensive(async (req, res) => {
    if (!(sbp instanceof SbpPayments) || config.sbpMode !== 'live') reject(403, 'SBP_DISABLED', 'Webhook недоступен.');
    await sbp.handleNotification(req.body); kick(); res.json({ ok: true });
  }, { webhook: true }));
  app.get('/s/:token', expensive(async (req, res) => {
    const access = connections.resolve(req.params.token);
    if (!access) reject(404, 'SUBSCRIPTION_NOT_FOUND', 'Подписка недоступна или срок доступа закончился.');
    if (!rate.take(`subscription:${access.user.id}`, 30, 6)) {
      res.setHeader('Retry-After', '10'); reject(429, 'RATE_LIMITED', 'Повторите обновление подписки немного позже.');
    }
    const clientHeaders: Record<string, string | undefined> = {};
    for (const name of ['user-agent', 'x-hwid', 'x-device-os', 'x-ver-os', 'x-device-model', 'x-ver-client']) clientHeaders[name] = req.get(name);
    const upstream = await safeFetchSubscription(access.providerUrl, { hosts: config.subscriptionHosts, requestHeaders: clientHeaders, ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}) });
    // A refund/expiry may have occurred while the upstream response was pending.
    if (!connections.resolve(req.params.token)) reject(404, 'SUBSCRIPTION_NOT_FOUND', 'Подписка недоступна.');
    for (const [name, value] of Object.entries(upstream.headers)) res.setHeader(name, value);
    const subscription = store.getSubscription(access.user.id);
    if (!upstream.headers['profile-title']) res.setHeader('profile-title', config.brand.replace(/[^\x20-\x7e]/g, '').slice(0, 25) || 'VPN');
    if (!upstream.headers['subscription-userinfo']) res.setHeader('subscription-userinfo', `upload=0; download=${subscription.usedTrafficBytes}; total=${subscription.totalTrafficBytes}; expire=${Math.floor(Date.parse(subscription.expiresAt!) / 1000)}`);
    res.setHeader('profile-update-interval', '1');
    res.setHeader('profile-web-page-url', config.appUrl);
    return res.send(upstream.body);
  }));
  const clientDirectory = options.clientDirectory ?? path.resolve('dist/client');
  if (existsSync(path.join(clientDirectory, 'index.html'))) {
    app.get('/billing', (_req, res) => res.sendFile(path.join(clientDirectory, 'index.html')));
    app.use(express.static(clientDirectory, { dotfiles: 'deny', index: 'index.html' }));
  }
  app.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'Страница не найдена.')));
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return res.end();
    if (error instanceof HttpError) return res.status(error.status).json({ error: { code: error.code, message: error.message } });
    if (error instanceof StoreError || error instanceof ProviderError || error instanceof SubscriptionError) {
      const message = error instanceof StoreError && error.code === 'ORDER_NOT_FOUND' ? 'Заказ не найден.' : error instanceof StoreError && error.code === 'ACCOUNT_REVIEW_REQUIRED' ? 'Доступ приостановлен до проверки платежа.' : 'Не удалось выполнить операцию. Обновите статус или повторите позже.';
      return res.status(error.status).json({ error: { code: error.code, message } });
    }
    if (error && typeof error === 'object' && 'status' in error && [400, 413, 415].includes(Number(error.status))) return res.status(Number(error.status)).json({ error: { code: 'INVALID_BODY', message: 'Некорректный запрос.' } });
    console.error('Request failed:', error instanceof Error ? error.name : 'Error');
    return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Не удалось выполнить операцию. Повторите позже.' } });
  });
  const timer = options.enableTimers === false ? null : setInterval(() => { kick(); void reconcileSbp(); }, 10000);
  timer?.unref();
  if (options.enableTimers !== false) { kick(); void reconcileSbp(); }
  async function close() {
    if (closed) return; closed = true;
    if (timer) clearInterval(timer);
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.allSettled([...pending]);
    await provisioner.close(); store.close();
  }
  return { app, server, store, config, provider, stars, sbp, provisioner, connections, reconcileSbp, close };
}
