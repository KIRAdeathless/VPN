export type Plan = { id: string; name: string; days: number; stars: number; rubKopecks: number; deviceLimit: number; trafficLimitBytes: number };
export type Config = {
  port: number; host: string; appUrl: string; dbPath: string; demoMode: boolean;
  brand: string; botToken: string; botUsername: string; webhookSecret: string;
  appSecret: string; paymentsEnabled: boolean; referralBonusDays: number; sessionTtlSeconds: number;
  supportUrl: string | null; remnawaveUrl: string; remnawaveToken: string;
  squadIds: string[]; subscriptionHosts: string[]; trustProxy: string; plans: Plan[];
  sbpMode: 'disabled' | 'mock' | 'live'; yookassaShopId: string; yookassaSecretKey: string;
  yookassaWebhookSecret: string; yookassaTaxSystemCode: number | null; yookassaVatCode: number | null;
  yookassaReceiptsManaged: boolean; yookassaPaymentMode: import('./yookassa.js').SbpReceipt['paymentMode'];
};

const flag = (value: string | undefined, fallback = false) => {
  if (value === undefined || value === '') return fallback;
  if (value !== 'true' && value !== 'false') throw new Error('Boolean settings must be true or false');
  return value === 'true';
};
function integer(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new Error('Invalid numeric configuration');
  return parsed;
}
const list = (value: string | undefined) => (value || '').split(',').map(item => item.trim()).filter(Boolean);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const demoMode = flag(env.DEMO_MODE, true);
  const appUrl = (env.APP_URL || 'http://localhost:5173').replace(/\/$/, '');
  const url = new URL(appUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('APP_URL must be a root HTTP(S) origin');
  const botUsername = (env.BOT_USERNAME || '').replace(/^@/, '');
  if (botUsername && !/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(botUsername)) throw new Error('Invalid BOT_USERNAME');
  const supportUrl = env.SUPPORT_URL || null;
  if (supportUrl) {
    const support = new URL(supportUrl);
    if (support.protocol !== 'https:' || support.username || support.password) throw new Error('SUPPORT_URL must use HTTPS');
  }
  const config: Config = {
    port: integer(env.PORT, 3001, 0, 65535), host: env.HOST || '127.0.0.1', appUrl,
    dbPath: env.DB_PATH || 'data/nova.sqlite', demoMode,
    brand: (env.BRAND_NAME || 'NOVA VPN').slice(0, 40), botToken: env.BOT_TOKEN || '', botUsername,
    webhookSecret: env.TELEGRAM_WEBHOOK_SECRET || '', appSecret: env.APP_SECRET || '',
    paymentsEnabled: flag(env.PAYMENTS_ENABLED), referralBonusDays: integer(env.REFERRAL_BONUS_DAYS, 7, 1, 90),
    sessionTtlSeconds: integer(env.SESSION_TTL_SECONDS, 3600, 60, 86400), supportUrl,
    remnawaveUrl: env.REMNAWAVE_URL || '', remnawaveToken: env.REMNAWAVE_TOKEN || '',
    squadIds: list(env.REMNAWAVE_SQUAD_IDS), subscriptionHosts: list(env.REMNAWAVE_SUBSCRIPTION_HOSTS).map(host => host.toLowerCase()),
    trustProxy: env.TRUST_PROXY || '',
    sbpMode: (env.SBP_MODE || (demoMode ? 'mock' : 'disabled')) as Config['sbpMode'],
    yookassaShopId: env.YOOKASSA_SHOP_ID || '', yookassaSecretKey: env.YOOKASSA_SECRET_KEY || '',
    yookassaWebhookSecret: env.YOOKASSA_WEBHOOK_SECRET || '',
    yookassaTaxSystemCode: env.YOOKASSA_TAX_SYSTEM_CODE ? integer(env.YOOKASSA_TAX_SYSTEM_CODE, 1, 1, 6) : null,
    yookassaVatCode: env.YOOKASSA_VAT_CODE ? integer(env.YOOKASSA_VAT_CODE, 1, 1, 12) : null,
    yookassaReceiptsManaged: flag(env.YOOKASSA_RECEIPTS_MANAGED),
    yookassaPaymentMode: (env.YOOKASSA_PAYMENT_MODE || '') as Config['yookassaPaymentMode'],
    plans: [
      { id: 'month', name: '1 месяц', days: 30, stars: integer(env.PLAN_MONTH_STARS, 100, 1, 100000), rubKopecks: integer(env.PLAN_MONTH_RUB_KOPECKS, 19900, 100, 70000000), deviceLimit: 3, trafficLimitBytes: 0 },
      { id: 'quarter', name: '3 месяца', days: 90, stars: integer(env.PLAN_QUARTER_STARS, 270, 1, 100000), rubKopecks: integer(env.PLAN_QUARTER_RUB_KOPECKS, 49900, 100, 70000000), deviceLimit: 3, trafficLimitBytes: 0 },
      { id: 'year', name: '12 месяцев', days: 365, stars: integer(env.PLAN_YEAR_STARS, 900, 1, 100000), rubKopecks: integer(env.PLAN_YEAR_RUB_KOPECKS, 149900, 100, 70000000), deviceLimit: 3, trafficLimitBytes: 0 },
    ],
  };
  if (!['disabled', 'mock', 'live'].includes(config.sbpMode)) throw new Error('SBP_MODE must be disabled, mock or live');
  if (config.sbpMode === 'mock' && !demoMode || config.sbpMode === 'live' && demoMode) throw new Error('Mock SBP requires DEMO_MODE; live SBP requires live mode');
  if ((config.yookassaTaxSystemCode === null) !== (config.yookassaVatCode === null)) throw new Error('Configure both YooKassa tax system and VAT code');
  if (config.yookassaTaxSystemCode !== null && !['full_prepayment', 'prepayment', 'advance', 'full_payment', 'partial_payment', 'credit', 'credit_payment'].includes(config.yookassaPaymentMode)) throw new Error('Configure the applicable fiscal payment mode');
  if (config.sbpMode === 'live') {
    if (!/^[1-9]\d{0,15}$/.test(config.yookassaShopId) || !/^live_[A-Za-z0-9_-]{10,}$/.test(config.yookassaSecretKey) || !/^[A-Za-z0-9_-]{32,128}$/.test(config.yookassaWebhookSecret)) throw new Error('Live SBP requires approved YooKassa merchant credentials and a separate webhook secret');
    if (config.yookassaTaxSystemCode === null && !config.yookassaReceiptsManaged) throw new Error('Configure fiscal receipts or explicitly confirm merchant-managed receipts');
  }
  if (config.trustProxy.split(',').some(item => ['true', '*', '0.0.0.0/0', '::/0', '1'].includes(item.trim()))) throw new Error('TRUST_PROXY must contain only trusted proxy addresses');
  if (!demoMode) {
    if (url.protocol !== 'https:') throw new Error('Live mode requires HTTPS APP_URL');
    if (!config.botToken || !config.botUsername || !/^[A-Za-z0-9_-]{16,256}$/.test(config.webhookSecret) || config.appSecret.length < 32) throw new Error('Live mode requires bot settings, a webhook secret and APP_SECRET of at least 32 characters');
  }
  if (config.paymentsEnabled && demoMode) throw new Error('Real payments cannot be enabled in DEMO_MODE');
  if ((config.paymentsEnabled || config.sbpMode === 'live') && (!config.remnawaveUrl || !config.remnawaveToken || !config.squadIds.length || !config.subscriptionHosts.length)) throw new Error('Configure VPN infrastructure before enabling payments');
  return config;
}
