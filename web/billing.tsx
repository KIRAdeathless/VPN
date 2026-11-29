import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, Check, CreditCard, LoaderCircle, RefreshCw, ShieldCheck } from 'lucide-react';
import './billing.css';

type BillingPlan = { id: string; name: string; days: number; rubKopecks: number };
type BillingConfig = { mode: 'mock' | 'live' | 'disabled'; plans: BillingPlan[]; receiptEmailRequired: boolean };
type BillingOrder = { id: string; planId: string; paymentMethod: 'sbp'; rubKopecks: number; status: string; createdAt: string; paidAt: string | null; mode: string };
type BillingPayment = { paymentId: string; confirmationUrl: string | null; status: string; test: boolean };
type BillingMe = { user: { name: string; isDemo: boolean }; orders: BillingOrder[] };
type PaymentResult = { order: BillingOrder; payment?: BillingPayment };
const STORAGE_KEY = 'nova.billing.access';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const rubles = (amount: number) => new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: amount % 100 ? 2 : 0 }).format(amount / 100);

function loadAccess(): string {
  if (location.pathname !== '/billing') return '';
  const fragment = new URLSearchParams(location.hash.slice(1));
  const supplied = fragment.get('access');
  if (supplied !== null) {
    // A payment-only capability must not remain in history or become a referrer.
    history.replaceState(null, '', location.pathname + location.search);
    if (!tokenPattern.test(supplied)) return '';
    try { sessionStorage.setItem(STORAGE_KEY, supplied); } catch { /* Reopen the original link after leaving this page. */ }
    return supplied;
  }
  try {
    const saved = sessionStorage.getItem(STORAGE_KEY) || '';
    return tokenPattern.test(saved) ? saved : '';
  } catch { return ''; }
}

// Module initialization also preserves a fragment token across React StrictMode initialization.
const initialAccess = loadAccess();

async function request<T>(path: string, token = '', body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
    credentials: 'omit',
    redirect: 'error',
  });
  const data = await response.json().catch(() => null) as { error?: { message?: unknown } } | null;
  if (!response.ok) {
    if (response.status === 401) throw new Error('Ссылка на оплату истекла. Получите новую ссылку у администратора сервиса.');
    throw new Error(typeof data?.error?.message === 'string' ? data.error.message : 'Не удалось выполнить операцию. Попробуйте позже.');
  }
  return data as T;
}

function checkoutUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const trusted = ['yoomoney.ru', 'yookassa.ru'].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`));
    return url.protocol === 'https:' && trusted && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

const statusName = (status: string) => ({ pending: 'Ожидает оплаты', authorized: 'Ожидает подтверждения', paid: 'Оплачен', failed: 'Отменён', review: 'На проверке' }[status] || 'Проверяем статус');

export default function BillingApp() {
  const insideTelegram = Boolean(window.Telegram?.WebApp?.initData);
  const [config, setConfig] = useState<BillingConfig | null>(null);
  const [token, setToken] = useState(initialAccess);
  const [account, setAccount] = useState<BillingMe | null>(null);
  const [selectedPlan, setSelectedPlan] = useState('');
  const [email, setEmail] = useState('');
  const [active, setActive] = useState<PaymentResult | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const locked = useRef(false);
  const requestIds = useRef(new Map<string, string>());

  useEffect(() => {
    if (insideTelegram) return;
    let alive = true;
    request<BillingConfig>('/api/billing/config').then(value => {
      if (!alive) return;
      setConfig(value);
      setSelectedPlan(value.plans[0]?.id || '');
    }).catch(reason => { if (alive) setError(reason instanceof Error ? reason.message : 'Страница оплаты недоступна.'); });
    return () => { alive = false; };
  }, [insideTelegram]);

  useEffect(() => {
    if (!token || insideTelegram || config?.mode === 'disabled') return;
    let alive = true;
    request<BillingMe>('/api/billing/me', token).then(value => { if (alive) setAccount(value); })
      .catch(reason => { if (alive) setError(reason instanceof Error ? reason.message : 'Не удалось проверить ссылку.'); });
    return () => { alive = false; };
  }, [token, insideTelegram, config?.mode]);

  async function perform(label: string, action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(label); setError(''); setNotice('');
    try { await action(); }
    catch (reason) { setError(reason instanceof Error && reason.name !== 'TimeoutError' ? reason.message : 'Запрос занял слишком много времени. Проверьте статус заказа перед повторной оплатой.'); }
    finally { locked.current = false; setBusy(''); }
  }

  function updateOrder(result: PaymentResult) {
    setActive(previous => ({ order: result.order, payment: result.payment ?? (previous?.order.id === result.order.id ? previous.payment : undefined) }));
    setAccount(previous => previous ? { ...previous, orders: [result.order, ...previous.orders.filter(order => order.id !== result.order.id)].slice(0, 50) } : previous);
    if (result.order.status === 'paid') {
      for (const key of requestIds.current.keys()) if (key.startsWith(`${result.order.planId}:`)) requestIds.current.delete(key);
      setNotice('Оплата подтверждена сервером. Подписка зачислена в ваш аккаунт.');
    }
  }

  function enterDemo() {
    void perform('demo', async () => {
      const access = await request<{ token: string; expiresAt: number }>('/api/billing/demo', '', {});
      if (!tokenPattern.test(access.token)) throw new Error('Сервер вернул некорректную ссылку.');
      try { sessionStorage.setItem(STORAGE_KEY, access.token); } catch { /* The demo remains usable in the current tab. */ }
      setToken(access.token);
    });
  }

  function createPayment() {
    void perform('create', async () => {
      const key = `${selectedPlan}:${email.trim()}`;
      let requestId = requestIds.current.get(key);
      if (!requestId) { requestId = crypto.randomUUID(); requestIds.current.set(key, requestId); }
      const result = await request<PaymentResult>('/api/billing/orders', token, {
        planId: selectedPlan, requestId,
        ...(config?.receiptEmailRequired ? { receiptEmail: email.trim() } : {}),
      });
      if (result.payment?.confirmationUrl && !checkoutUrl(result.payment.confirmationUrl)) throw new Error('Ссылка платёжного провайдера не прошла проверку. Обратитесь в поддержку.');
      updateOrder(result);
    });
  }

  function refresh(orderId: string, confirmMock = false) {
    void perform(orderId, async () => {
      const result = await request<PaymentResult>(`/api/billing/orders/${encodeURIComponent(orderId)}/${confirmMock ? 'mock-confirm' : 'refresh'}`, token, {});
      updateOrder(result);
      if (result.order.status !== 'paid') setNotice('Статус проверен. Подписка зачисляется только после подтверждения оплаты.');
    });
  }

  const plan = config?.plans.find(item => item.id === selectedPlan);
  const pending = Boolean(active && ['pending', 'authorized'].includes(active.order.status));
  const confirmation = checkoutUrl(active?.payment?.confirmationUrl);
  const canBuy = Boolean(account && plan && config?.mode !== 'disabled');

  return <main className="billing-page">
    <div className="billing-shell">
      <header className="billing-header">
        <a className="billing-brand" href="/billing" aria-label="NOVA VPN — платёжная страница"><span className="billing-logo">N</span><span>NOVA<span className="billing-brand-light"> VPN</span></span></a>
        <span className="billing-header-label"><ShieldCheck size={14} /> Оплата подписки</span>
      </header>

      <section className="billing-intro">
        <span className="billing-eyebrow">Личный платёж</span>
        <h1>Быстрый платёж.<br /><span>Ваш привычный банк.</span></h1>
        <p>СБП на отдельной странице сервиса. Подписка появится в том же аккаунте после подтверждения платежа.</p>
      </section>

      {insideTelegram ? <section className="billing-state-card"><CreditCard /><h2>Оплата внутри Telegram</h2><p>Для покупки VPN в Mini App используются Telegram Stars. Эта страница предназначена для самостоятельной оплаты на сайте вне Telegram.</p></section> : <>
        {error && <div className="billing-message billing-message-error" role="alert">{error}</div>}
        {notice && <div className="billing-message billing-message-success" role="status"><Check size={17} />{notice}</div>}
        {!config && !error && <div className="billing-loading" role="status"><LoaderCircle className="billing-spin" /> Загружаем способы оплаты…</div>}

        {config?.mode === 'disabled' && <section className="billing-state-card"><CreditCard /><h2>СБП готовится к подключению</h2><p>Приём платежей появится после подключения магазина ЮKassa. Сейчас деньги не списываются.</p></section>}

        {config && config.mode !== 'disabled' && <>
          {config.mode === 'mock' && <div className="billing-demo-banner"><span className="billing-demo-dot" /><div><strong>Локальная симуляция СБП</strong><p>Деньги не списываются. Банковский платёж и QR-код не создаются. Это проверка логики приложения, а не тестовый магазин ЮKassa.</p></div></div>}

          {!account && <section className="billing-state-card">
            <ShieldCheck /><h2>{token ? 'Проверяем платёжную ссылку' : config.mode === 'mock' ? 'Попробуйте без вложений' : 'Нужна персональная ссылка'}</h2>
            <p>{token ? 'Если срок ссылки истёк, получите новую у администратора сервиса.' : config.mode === 'mock' ? 'Создайте отдельный демо-аккаунт и проверьте путь от выбора тарифа до подтверждения оплаты.' : 'Откройте персональную платёжную ссылку, полученную у администратора сервиса. Она привязывает заказ к вашему аккаунту и действует ограниченное время.'}</p>
            {!token && config.mode === 'mock' && <button className="billing-button billing-button-primary" disabled={Boolean(busy)} onClick={enterDemo}>{busy === 'demo' ? <LoaderCircle className="billing-spin" size={17} /> : null} Открыть демо-оплату</button>}
          </section>}

          {account && <div className="billing-content">
            <section className="billing-checkout-card">
              <div className="billing-section-heading"><div><span className="billing-eyebrow">Подписка NOVA VPN</span><h2>Выберите срок</h2></div><span className="billing-ruble-badge">₽</span></div>
              <div className="billing-plans" role="radiogroup" aria-label="Срок подписки">
                {config.plans.map(item => <label className={`billing-plan ${selectedPlan === item.id ? 'billing-plan-selected' : ''}`} key={item.id}>
                  <input type="radio" name="billing-plan" checked={selectedPlan === item.id} onChange={() => setSelectedPlan(item.id)} disabled={Boolean(busy)} />
                  <span className="billing-radio"><Check size={12} /></span><span className="billing-plan-description"><strong>{item.name}</strong><small>{item.days} дней доступа</small></span><strong className="billing-plan-price">{rubles(item.rubKopecks)}</strong>
                </label>)}
              </div>
              {config.receiptEmailRequired && <label className="billing-field">Почта для чека<input type="email" autoComplete="email" inputMode="email" maxLength={254} value={email} onChange={event => setEmail(event.target.value)} placeholder="you@example.com" disabled={Boolean(busy)} required /><small>Передаётся ЮKassa для отправки чека.</small></label>}
              <div className="billing-total"><span>К оплате</span><strong>{plan ? rubles(plan.rubKopecks) : '—'}</strong></div>
              <button className="billing-button billing-button-primary" disabled={!canBuy || Boolean(busy) || Boolean(config.receiptEmailRequired && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))} onClick={createPayment}>{busy === 'create' ? <LoaderCircle className="billing-spin" size={18} /> : <CreditCard size={18} />}{config.mode === 'mock' ? 'Создать демо-заказ' : 'Создать платёж СБП'}<ArrowUpRight size={17} /></button>
              <p className="billing-fine-print">Цена и срок проверяются сервером. Возврат со страницы банка сам по себе не подтверждает оплату.</p>
            </section>

            <aside className="billing-summary">
              <div className="billing-account"><span className="billing-avatar">{account.user.name.slice(0, 1).toLocaleUpperCase('ru-RU')}</span><div><small>Аккаунт подписки</small><strong>{account.user.name}</strong></div>{account.user.isDemo && <span className="billing-mini-badge">Демо</span>}</div>
              <section className="billing-status-card">
                <span className="billing-eyebrow">Подтверждение</span><h2>{active ? statusName(active.order.status) : 'Три простых шага'}</h2>
                {active ? <>
                  <p className="billing-order-id">Заказ {active.order.id}</p>
                  <div className="billing-status-amount">{rubles(active.order.rubKopecks)}</div>
                  {active.order.status === 'paid' ? <p>Доступ зачислен. Откройте свой аккаунт, чтобы проверить подписку.</p> : <p>Оплатите заказ и запросите проверку статуса. Повторное подтверждение не продлевает подписку второй раз.</p>}
                  {pending && config.mode === 'live' && confirmation && <a className="billing-button billing-button-primary" href={confirmation} target="_blank" rel="noopener noreferrer">Перейти к оплате <ArrowUpRight size={17} /></a>}
                  {pending && config.mode === 'mock' && <button className="billing-button billing-button-primary" disabled={Boolean(busy)} onClick={() => refresh(active.order.id, true)}>Сымитировать подтверждение</button>}
                  <button className="billing-button billing-button-secondary" disabled={Boolean(busy)} onClick={() => refresh(active.order.id)}><RefreshCw size={16} className={busy === active.order.id ? 'billing-spin' : ''} /> Проверить статус</button>
                </> : <ol className="billing-steps"><li><span>1</span><p>Выберите тариф и создайте заказ.</p></li><li><span>2</span><p>{config.mode === 'mock' ? 'Сымитируйте подтверждение платежа.' : 'На странице ЮKassa выберите банк или отсканируйте QR-код.'}</p></li><li><span>3</span><p>После подтверждения подписка зачислится автоматически.</p></li></ol>}
              </section>
              <p className="billing-storage-note">Если браузер не сохраняет данные вкладки, после оплаты повторно откройте исходную персональную ссылку и проверьте заказ.</p>
            </aside>

            {account.orders.length > 0 && <section className="billing-history"><div className="billing-section-heading"><h2>Заказы</h2><span>Последние операции</span></div><div className="billing-history-list">{account.orders.map(order => <article className="billing-history-item" key={order.id}><div className={`billing-history-icon ${order.status === 'paid' ? 'billing-history-paid' : ''}`}>{order.status === 'paid' ? <Check size={18} /> : <CreditCard size={18} />}</div><div className="billing-history-details"><strong>{config.plans.find(item => item.id === order.planId)?.name || 'Подписка VPN'}</strong><small>{new Date(order.createdAt).toLocaleString('ru-RU')} · {statusName(order.status)}</small><span>{order.id}</span></div><div className="billing-history-actions"><strong>{rubles(order.rubKopecks)}</strong><button disabled={Boolean(busy)} onClick={() => refresh(order.id)} aria-label={`Проверить заказ ${order.id}`}><RefreshCw size={14} /> Проверить</button></div></article>)}</div></section>}
          </div>}
        </>}
      </>}

      <footer className="billing-footer"><span><ShieldCheck size={14} /> Заказ привязан к вашему аккаунту</span><span>СБП · ЮKassa</span></footer>
      {account && <button className="billing-clear-access" disabled={Boolean(busy)} onClick={() => { try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* Storage is optional. */ } setToken(''); setAccount(null); setActive(null); requestIds.current.clear(); setNotice(''); }}><ArrowLeft size={14} /> Закрыть платёжную сессию в этой вкладке</button>}
    </div>
  </main>;
}
