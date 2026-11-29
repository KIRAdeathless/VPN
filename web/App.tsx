import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check, CheckCircle2, ChevronRight, CircleHelp, Copy, CreditCard,
  Download, Gift, Globe2, History, Home, Info, Link2, Loader2,
  MessageCircle, MonitorSmartphone, Plus, QrCode, RefreshCw, Settings2,
  Share2, Shield, ShieldCheck, Smartphone, Sparkles, Star, Users, Wifi, X, Zap,
} from 'lucide-react';
import { api, isPreview } from './api';
import type { AppConfig, Connection, Me, Order, Tab } from './types';

const navigation: { id: Tab; label: string; icon: typeof Home }[] = [
  { id: 'overview', label: 'Главная', icon: Home },
  { id: 'connection', label: 'Подключение', icon: Shield },
  { id: 'referrals', label: 'Друзья', icon: Gift },
  { id: 'profile', label: 'Профиль', icon: Settings2 },
];

function date(value: string | null | undefined): string {
  if (!value || !Number.isFinite(Date.parse(value))) return '—';
  return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(value));
}
function days(value: string | null | undefined): number {
  return value ? Math.max(0, Math.ceil((Date.parse(value) - Date.now()) / 86400000)) || 0 : 0;
}
function bytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 ГБ';
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  const unit = Math.min(4, Math.floor(Math.log(value) / Math.log(1024)));
  return `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(value / 1024 ** unit)} ${units[unit]}`;
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Не удалось выполнить действие. Повторите позже.';
}
function isPaid(order: Order | null): boolean {
  return Boolean(order && ['paid', 'confirmed', 'demo_paid'].includes(order.status));
}
function openExternal(url: string): void {
  const tg = window.Telegram?.WebApp;
  if (tg?.openLink) tg.openLink(url);
  else window.open(url, '_blank', 'noopener,noreferrer');
}

function OrbitGlobe() {
  return <div className="hero-orb" aria-hidden="true">
    <div className="orb-glow" />
    <svg viewBox="0 0 300 300" fill="none">
      <defs>
        <radialGradient id="orb-fill"><stop stopColor="#b5a2ff" stopOpacity=".6" /><stop offset="1" stopColor="#6553dd" stopOpacity=".04" /></radialGradient>
        <linearGradient id="orb-line" x1="40" y1="50" x2="250" y2="260"><stop stopColor="#eee8ff" stopOpacity=".85" /><stop offset="1" stopColor="#c0b5ff" stopOpacity=".08" /></linearGradient>
      </defs>
      <circle cx="150" cy="150" r="102" fill="url(#orb-fill)" stroke="url(#orb-line)" />
      <g stroke="url(#orb-line)" strokeWidth="1.1">
        <ellipse cx="150" cy="150" rx="102" ry="36" transform="rotate(-28 150 150)" />
        <ellipse cx="150" cy="150" rx="102" ry="72" transform="rotate(-28 150 150)" />
        <ellipse cx="150" cy="150" rx="36" ry="102" transform="rotate(-28 150 150)" />
        <ellipse cx="150" cy="150" rx="72" ry="102" transform="rotate(-28 150 150)" />
        <path d="M60 198 240 102M102 60 198 240" />
      </g>
      <ellipse cx="150" cy="150" rx="143" ry="49" transform="rotate(-30 150 150)" stroke="#d5ccff" strokeOpacity=".35" strokeDasharray="3 6" />
      <circle cx="259" cy="88" r="6" fill="#e8e1ff" /><circle cx="55" cy="215" r="4" fill="#c8bcff" />
    </svg>
    <span className="orb-shield"><ShieldCheck size={30} strokeWidth={1.7} /></span>
  </div>;
}

function App() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [tab, setTab] = useState<Tab>('overview');
  const [loading, setLoading] = useState(true);
  const [initialError, setInitialError] = useState('');
  const [toast, setToast] = useState('');
  const [modal, setModal] = useState<'plans' | 'checkout' | 'help' | 'history' | 'qr' | null>(null);
  const [selectedPlan, setSelectedPlan] = useState('quarter');
  const [order, setOrder] = useState<Order | null>(null);
  const [busy, setBusy] = useState(false);
  const [connection, setConnection] = useState<Connection>({ ready: false });
  const [connectionLoading, setConnectionLoading] = useState(false);
  const [qrImage, setQrImage] = useState('');
  const [platform, setPlatform] = useState<'ios' | 'android' | 'desktop'>('ios');
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const modalRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const initialized = useRef(false);
  const orderAttempt = useRef<{ planId: string; requestId: string } | null>(null);

  async function refreshMe() {
    const next = await api.me();
    setMe({ ...next, orders: next.orders || [] });
    return next;
  }

  async function initialize() {
    setLoading(true); setInitialError('');
    try {
      const tg = window.Telegram?.WebApp;
      tg?.ready(); tg?.expand();
      tg?.setHeaderColor?.('#080b14'); tg?.setBackgroundColor?.('#080b14');
      const nextConfig = await api.config();
      setConfig(nextConfig);
      setSelectedPlan(nextConfig.plans.find(item => item.days >= 80 && item.days <= 100)?.id || nextConfig.plans[0]?.id || '');
      const initData = tg?.initData || '';
      if (!isPreview && !initData && nextConfig.mode !== 'demo') {
        setInitialError('Откройте приложение через Telegram-бота, чтобы безопасно войти в свой аккаунт.');
        return;
      }
      const referral = new URLSearchParams(location.search).get('ref') || undefined;
      await api.authenticate(initData, referral);
      await refreshMe();
    } catch (error) { setInitialError(errorMessage(error)); }
    finally { setLoading(false); }
  }

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    void initialize();
  }, []);
  useEffect(() => {
    if (!toast) return;
    const timeout = setTimeout(() => setToast(''), 5000);
    return () => clearTimeout(timeout);
  }, [toast]);
  useEffect(() => {
    if (tab === 'connection' && me) void loadConnection();
  }, [tab, me?.subscription.configReady, me?.subscription.status]);
  useEffect(() => {
    if (!modal) return;
    previousFocus.current = document.activeElement as HTMLElement | null;
    modalRef.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) setModal(null);
      if (event.key !== 'Tab') return;
      const items = modalRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input, select, textarea, [tabindex="0"]');
      if (!items?.length) return;
      const first = items[0]; const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', keydown);
    return () => {
      document.body.style.overflow = overflow;
      document.removeEventListener('keydown', keydown);
      previousFocus.current?.focus();
    };
  }, [modal, busy]);

  async function loadConnection(refresh = false) {
    setConnectionLoading(true);
    try { setConnection(refresh ? await api.refreshConnection() : await api.connection()); }
    catch (error) { setConnection({ ready: false, reason: errorMessage(error) }); }
    finally { setConnectionLoading(false); }
  }
  async function copy(value: string | null | undefined, label: string) {
    if (!value) { setToast('Ссылка пока недоступна.'); return; }
    try { await navigator.clipboard.writeText(value); setToast(`${label} скопирована`); }
    catch { setToast('Не удалось скопировать автоматически. Выделите ссылку и скопируйте вручную.'); }
  }
  function navigate(next: Tab) { setTab(next); window.scrollTo({ top: 0, behavior: 'smooth' }); }
  function launchHapp() {
    if (me?.subscription.status === 'review') { setToast('Подписка на проверке. Обратитесь в поддержку.'); return; }
    if (!connection.ready || !connection.subscriptionUrl) return;
    try {
      const url = new URL(connection.subscriptionUrl);
      if (url.protocol !== 'https:') throw new Error('Нужна защищённая ссылка подписки.');
      window.location.href = `happ://add/${url.toString()}`;
      setToast('Запрошено открытие Happ. Подтвердите импорт подписки в приложении.');
    } catch (error) { setToast(errorMessage(error)); }
  }
  async function showQr() {
    if (!connection.ready || !connection.subscriptionUrl) return;
    try {
      setQrImage(await QRCode.toDataURL(connection.subscriptionUrl, { width: 288, margin: 2, color: { dark: '#111522', light: '#ffffff' } }));
      setModal('qr');
    } catch { setToast('Не удалось создать QR-код. Можно скопировать ссылку.'); }
  }
  async function checkout() {
    if (!config || !selectedPlan) return;
    setBusy(true);
    try {
      if (orderAttempt.current?.planId !== selectedPlan) orderAttempt.current = { planId: selectedPlan, requestId: crypto.randomUUID() };
      const result = await api.createOrder(selectedPlan, orderAttempt.current.requestId);
      orderAttempt.current = null;
      setOrder(result.order); setModal('checkout');
      await refreshMe();
      const invoiceUrl = result.invoiceUrl || result.order.invoiceUrl;
      if (invoiceUrl && window.Telegram?.WebApp?.openInvoice) {
        window.Telegram.WebApp.openInvoice(invoiceUrl, () => {
          // The UI callback is not proof of payment. Only the server may credit.
          void api.refreshOrder(result.order.id).then(refreshMe).then(next => {
            const stored = next.orders.find(item => item.id === result.order.id);
            if (stored) setOrder(stored);
          }).catch(error => setToast(errorMessage(error)));
        });
      }
    } catch (error) { setToast(errorMessage(error)); }
    finally { setBusy(false); }
  }
  async function confirmDemo() {
    if (!order) return;
    setBusy(true);
    try {
      await api.confirmDemo(order.id);
      const next = await refreshMe();
      setOrder(next.orders.find(item => item.id === order.id) || order);
      setToast('Демо-подписка продлена. Stars не списывались.');
      window.Telegram?.WebApp?.HapticFeedback?.notificationOccurred('success');
    } catch (error) { setToast(errorMessage(error)); }
    finally { setBusy(false); }
  }
  async function refreshOrder() {
    if (!order) return;
    setBusy(true);
    try {
      await api.refreshOrder(order.id);
      const next = await refreshMe();
      const current = next.orders.find(item => item.id === order.id);
      if (current) setOrder(current);
      setToast(current && isPaid(current) ? 'Оплата подтверждена сервером.' : 'Подтверждение оплаты пока не получено.');
    } catch (error) { setToast(errorMessage(error)); }
    finally { setBusy(false); }
  }
  async function shareReferral() {
    const url = me?.referrals.url;
    if (!url) { setToast('Реферальная ссылка появится после настройки Telegram-бота.'); return; }
    if (isPreview || me?.user.isDemo) { await copy(url, 'Демонстрационная ссылка'); return; }
    const link = `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent('Подключайся к NOVA VPN. Приглашение от друга.')}`;
    const tg = window.Telegram?.WebApp;
    if (tg?.openTelegramLink) tg.openTelegramLink(link); else openExternal(link);
  }

  const demo = config?.mode === 'demo' || me?.user.isDemo === true || isPreview;
  const remaining = days(me?.subscription.expiresAt);
  const selected = config?.plans.find(item => item.id === selectedPlan);
  const totalTraffic = me?.subscription.totalTrafficBytes || 0;
  const usedTraffic = me?.subscription.usedTrafficBytes || 0;
  const trafficPercent = totalTraffic ? Math.min(100, Math.round(usedTraffic / totalTraffic * 100)) : 0;
  const deviceLimit = me?.subscription.deviceLimit || selected?.deviceLimit || 3;
  const firstName = me?.user.name.split(' ')[0] || 'друг';
  let supportUrl: string | null = null;
  if (config?.supportUrl) {
    try { if (new URL(config.supportUrl).protocol === 'https:') supportUrl = config.supportUrl; } catch { /* Invalid configuration is not opened. */ }
  }
  if (!supportUrl && config?.supportUsername) supportUrl = `https://t.me/${config.supportUsername.replace(/^@/, '')}`;

  const faqs = [
    ['Как подключиться к VPN?', 'Установите Happ с официального сайта, затем добавьте свою подписку кнопкой в разделе «Подключение». Разрешите создание VPN-профиля и включите соединение внутри Happ.'],
    ['Что даёт приглашение друга?', `После первой подтверждённой оплаты приглашённого пользователя вы получите ${config?.referralBonusDays || 7} дополнительных дней. Повторные платежи и бесплатные демонстрации не создают новые награды.`],
    ['Где выбирать страну подключения?', 'После добавления действующей подписки доступные серверы появляются в Happ. Выбор сервера и включение VPN выполняются в Happ.'],
    ['Почему подключение пока недоступно?', 'Для выдачи рабочей подписки сервису нужен настроенный VPN-сервер. В деморежиме можно проверить кабинет и оформление заказа, но VPN-конфигурация не создаётся.'],
    ['Как продлить подписку?', 'Выберите период в разделе тарифов и оплатите счёт Telegram Stars. Продление появится после подтверждения оплаты сервером. Для действующей подписки новые дни добавляются к оставшемуся сроку.'],
  ];

  function Brand() {
    return <div className="brand"><span className="brand-icon"><Zap size={21} fill="currentColor" /></span><span>NOVA<span className="brand-secondary">VPN</span></span></div>;
  }
  function Steps({ compact = false }: { compact?: boolean }) {
    return <div className={`steps-list${compact ? ' compact' : ''}`}>
      {[['Установите Happ', 'Бесплатный клиент для ваших устройств'], ['Добавьте подписку', 'Один импорт — все доступные серверы'], ['Включите VPN', 'Подключением управляет приложение Happ']].map(([title, text], index) => <div className="step" key={title}>
        <span className="step-number">{index + 1}</span><div><strong>{title}</strong><p>{text}</p></div>{index === 0 && !compact && <button className="button ghost small" onClick={() => openExternal('https://happ.info/')}><Download size={16} />Скачать</button>}
      </div>)}
    </div>;
  }
  function HistoryList() {
    if (!me?.orders.length) return <div className="empty-state"><History size={30} /><strong>Здесь будет история оплат</strong><p>После оформления подписки вы увидите сумму и статус каждого заказа.</p></div>;
    return <div className="history-list">{me.orders.map(item => <div className="history-row" key={item.id}>
      <span className="history-icon"><CreditCard size={19} /></span><div><strong>{config?.plans.find(plan => plan.id === item.planId)?.name || 'Подписка VPN'}</strong><small>{date(item.createdAt)}</small></div><div className="history-value"><strong>{item.paymentMethod === 'sbp' ? new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' }).format((item.rubKopecks ?? 0) / 100) : <><Star size={14} /> {item.stars}</>}</strong><span className={`status-pill ${isPaid(item) ? 'success' : ''}`}>{item.status === 'demo_paid' ? 'Демо' : isPaid(item) ? 'Оплачен' : ['failed', 'cancelled'].includes(item.status) ? 'Отменён' : 'Ожидает'}</span></div>
    </div>)}</div>;
  }

  if (loading || !config && !initialError) return <div className="loading-state"><span className="brand-icon"><Zap fill="currentColor" /></span><strong>NOVA VPN</strong><Loader2 className="spin" size={25} /><p>Готовим ваш кабинет</p></div>;
  if (initialError || !me || !config) return <div className="loading-state error-state"><span className="brand-icon"><Shield size={26} /></span><h1>NOVA VPN</h1><p>{initialError || 'Не удалось загрузить аккаунт.'}</p>{config?.botUsername && <button className="button primary" onClick={() => openExternal(`https://t.me/${config.botUsername}`)}><MessageCircle size={18} />Открыть бота</button>}<button className="button secondary" onClick={() => void initialize()}><RefreshCw size={18} />Повторить</button></div>;

  return <div className="app-shell">
    <aside className="sidebar"><Brand /><div className="sidebar-caption">ЛИЧНЫЙ КАБИНЕТ</div><nav aria-label="Навигация">{navigation.map(({ id, label, icon: Icon }) => <button key={id} className={`nav-item${tab === id ? ' active' : ''}`} onClick={() => navigate(id)}><Icon size={20} /><span>{label}</span>{id === 'referrals' && <span className="nav-bonus">+{config.referralBonusDays} дней</span>}</button>)}</nav><div className="sidebar-bottom"><div className="sidebar-help"><span><MessageCircle size={21} /></span><strong>Всегда рядом</strong><p>Поможем с настройкой и ответим на вопросы</p><button className="button secondary" onClick={() => setModal('help')}>Центр помощи</button></div><span className="sidebar-version"><ShieldCheck size={14} /> Сделано для вашего спокойствия</span></div></aside>

    <main className="main-content">
      <header className="topbar"><span className="mobile-brand"><Brand /></span><span className="breadcrumb">Личный кабинет <span>/</span> {navigation.find(item => item.id === tab)?.label}</span><div className="topbar-actions"><button className="icon-button" aria-label="Открыть помощь" onClick={() => setModal('help')}><CircleHelp size={21} /></button><button className="user-avatar" aria-label="Открыть профиль" onClick={() => navigate('profile')}>{firstName[0]?.toUpperCase() || 'N'}</button></div></header>
      <div className="page-heading"><div><p className="eyebrow">{tab === 'overview' ? `РАДЫ ВИДЕТЬ ВАС, ${firstName.toUpperCase()}` : 'NOVA VPN'}</p><h1>{tab === 'overview' ? 'Всё под вашим контролем' : tab === 'connection' ? 'Начнём подключение' : tab === 'referrals' ? 'Хорошим делятся' : 'Ваш профиль'}</h1><p>{tab === 'overview' ? 'Подписка, подключение и бонусы — в одном месте.' : tab === 'connection' ? 'Ваш VPN в Happ. Несколько простых шагов.' : tab === 'referrals' ? 'Приглашайте друзей и получайте дополнительные дни.' : 'Настройки аккаунта и история подписки.'}</p></div>{tab === 'overview' && <span className="workspace-tag"><Shield size={14} />Личный кабинет</span>}</div>
      {demo && <div className="demo-banner"><Info size={18} /><div><strong>Демонстрационный режим</strong><span>Можно изучить кабинет и пробную оплату без списаний. Настоящий VPN в деморежиме не создаётся.</span></div><span className="demo-label">DEMO</span></div>}

      {tab === 'overview' && <div className="dashboard-grid"><div className="main-column">
        <section className="hero-card" aria-labelledby="subscription-title"><div className="hero-copy"><div className="hero-status"><span><ShieldCheck size={15} /></span>{me.subscription.status === 'demo' ? 'Демо-подписка' : me.subscription.status === 'active' ? 'Подписка активна' : me.subscription.status === 'review' ? 'Подписка на проверке' : 'Ваша подписка'}</div><h2 id="subscription-title">{remaining ? <><span className="hero-days">{remaining}</span> <span className="hero-days-caption">дней<br />впереди</span></> : <>Ваш интернет.<br />Новые возможности.</>}</h2><p>{remaining ? `Действует до ${date(me.subscription.expiresAt)}` : 'Выберите удобный период и настройте VPN через Happ.'}</p><div className="hero-meta"><span><MonitorSmartphone size={15} />До {deviceLimit} устройств</span><span><Globe2 size={15} />Подключение через Happ</span></div><button className="button hero-button" onClick={() => navigate('connection')}><Zap size={18} />Настроить подключение</button></div><div className="hero-visual"><OrbitGlobe /></div></section>
        <div className="stat-grid"><section className="panel stat-card"><div className="stat-label"><span>Ваш трафик</span><span className="stat-icon"><Wifi size={19} /></span></div><strong className="stat-number">{config.providerConfigured && me.subscription.lastSyncedAt ? bytes(usedTraffic) : '—'}<span>{config.providerConfigured && totalTraffic ? ` / ${bytes(totalTraffic)}` : ''}</span></strong><div className="progress-track"><div className="progress-fill" style={{ width: `${trafficPercent}%` }} /></div><p>{config.providerConfigured && me.subscription.lastSyncedAt ? totalTraffic ? `Использовано ${trafficPercent}% лимита` : 'Без ограничения трафика по подписке' : 'Появится после подключения сервера'}</p></section><section className="panel stat-card"><div className="stat-label"><span>Все ваши устройства</span><span className="stat-icon"><MonitorSmartphone size={19} /></span></div><strong className="stat-number">{deviceLimit}<span> устройства в тарифе</span></strong><div className="device-summary"><span><Smartphone size={18} /></span><span><MonitorSmartphone size={18} /></span><span><Plus size={17} /></span></div><p>Одна подписка для телефона и компьютера</p></section></div>
        <section className="panel"><div className="section-heading"><div><h2>Быстрый старт</h2><p>Подключитесь к своему VPN через Happ</p></div><span className="section-icon"><Zap size={19} /></span></div><Steps compact /><button className="button secondary full" onClick={() => navigate('connection')}>Инструкция по подключению</button></section>
      </div><div className="aside-column">
        <section className="panel plan-preview-card"><div className="section-heading"><h2>Больше дней —<br />больше выгоды</h2><span className="section-icon violet"><Sparkles size={20} /></span></div><p>Продлите подписку заранее.<br />Оставшиеся дни сохранятся.</p><div className="plan-price"><span>от</span> <strong>{config.plans[0]?.stars || 100}</strong> <Star size={19} fill="currentColor" /><span>/ месяц</span></div><div className="plan-features"><span><Check size={16} />Happ на iOS, Android и ПК</span><span><Check size={16} />До {deviceLimit} устройств</span><span><Check size={16} />Понятная оплата в Telegram</span></div><button className="button primary full" onClick={() => setModal('plans')}><Plus size={18} />Продлить подписку</button><small>Выберите период от 1 до 12 месяцев</small></section>
        <section className="referral-card"><span className="referral-icon"><Gift size={26} /></span><span className="mini-label">ПРИГЛАШАЙТЕ ДРУЗЕЙ</span><h2>Дарите свободу.<br />Получайте дни.</h2><p>+{config.referralBonusDays} дней за первую оплату каждого приглашённого друга.</p><button className="button referral-button" onClick={() => navigate('referrals')}>Мои приглашения <Users size={17} /></button><div className="gift-decoration" aria-hidden="true"><Gift size={88} strokeWidth={1.1} /></div></section>
        <button className="support-shortcut panel" onClick={() => setModal('help')}><span className="section-icon"><MessageCircle size={20} /></span><span><strong>Нужна помощь?</strong><small>Ответы и поддержка</small></span><ChevronRight size={18} /></button>
      </div></div>}

      {tab === 'connection' && <div className="dashboard-grid"><div className="main-column"><section className="panel connection-hero"><span className={`connection-icon${connection.ready ? ' ready' : ''}`}><ShieldCheck size={34} /></span><h2>{connection.ready ? 'Ваша подписка готова' : 'Подготовим ваш VPN'}</h2><p>{connection.ready ? 'Импортируйте ссылку в Happ и включите VPN внутри приложения.' : config.providerConfigured ? connection.reason || 'Действующая подписка появится здесь после оплаты и подготовки конфигурации.' : 'VPN-сервер ещё не подключён к сервису. Пока можно установить Happ и изучить инструкцию.'}</p><button className="button primary full" disabled={!connection.ready || connectionLoading} onClick={launchHapp}><Zap size={18} />Добавить в Happ</button><button className="button ghost full" disabled={connectionLoading} onClick={() => void loadConnection(true)}>{connectionLoading ? <Loader2 size={17} className="spin" /> : <RefreshCw size={17} />}Обновить подписку</button>{connection.ready && <div className="callout"><Info size={17} /><p>Импорт добавляет настройки в Happ. Состояние VPN-соединения смотрите в самом Happ.</p></div>}</section><section className="panel"><div className="section-heading"><h2>Настройка на вашем устройстве</h2></div><div className="platform-grid">{([['ios', 'iPhone / iPad'], ['android', 'Android'], ['desktop', 'Компьютер']] as const).map(([value, label]) => <button className={`platform-button${platform === value ? ' active' : ''}`} onClick={() => setPlatform(value)} key={value}>{value === 'desktop' ? <MonitorSmartphone size={19} /> : <Smartphone size={19} />}{label}</button>)}</div><Steps /><div className="callout"><Shield size={17} /><p>{platform === 'desktop' ? 'Для Windows, macOS и Linux выберите версию Happ на официальном сайте. Для переноса с телефона можно использовать QR-код.' : platform === 'ios' ? 'При первом включении iPhone попросит разрешить добавление VPN-конфигурации. Подтвердите это в системном окне.' : 'При первом включении Android покажет системный запрос VPN-соединения. Подтвердите его, чтобы Happ мог подключиться.'}</p></div></section></div><div className="aside-column"><section className="panel connection-link"><div className="section-heading"><h2>Ваша ссылка</h2><Link2 size={20} /></div><p>Для ручного добавления подписки в Happ. Храните её как пароль и не публикуйте.</p><div className="code-box">{connection.ready ? connection.subscriptionUrl : 'Ссылка пока не создана'}</div><button className="button secondary full" disabled={!connection.ready} onClick={() => void copy(connection.subscriptionUrl, 'Ссылка подписки')}><Copy size={17} />Скопировать ссылку</button><button className="button ghost full" disabled={!connection.ready} onClick={() => void showQr()}><QrCode size={17} />Показать QR-код</button></section><section className="panel happ-card"><span className="happ-symbol">h</span><h2>Подключайтесь с Happ</h2><p>Бесплатный VPN-клиент для всех ваших устройств. Работает с подпиской NOVA VPN.</p><button className="button secondary full" onClick={() => openExternal('https://happ.info/')}><Download size={17} />Установить Happ</button></section></div></div>}

      {tab === 'referrals' && <div className="referral-page"><section className="referral-hero panel"><div><span className="eyebrow">ВАША РЕФЕРАЛЬНАЯ ПРОГРАММА</span><h2>Пригласите друга.<br /><span>Получите {config.referralBonusDays} дней.</span></h2><p>Друг оформляет свою первую платную подписку,<br className="desktop-break" /> а мы добавляем бонусные дни к вашей.</p><button className="button primary" disabled={!me.referrals.url} onClick={() => void shareReferral()}><Share2 size={18} />Пригласить друга</button></div><div className="referral-large-icon" aria-hidden="true"><Gift size={112} strokeWidth={1.2} /><Sparkles size={28} /></div></section><div className="referral-stats">{[[Users, me.referrals.invitedCount, 'Друзей приглашено'], [CheckCircle2, me.referrals.qualifiedCount, 'Подтверждённых оплат'], [Gift, me.referrals.bonusDays, 'Бонусных дней']] .map(([Icon, value, label], index) => { const StatIcon = Icon as typeof Users; return <section className="panel referral-stat" key={index}><span className="section-icon"><StatIcon size={21} /></span><strong>{String(value)}</strong><span>{String(label)}</span></section>; })}</div><div className="dashboard-grid"><section className="panel"><div className="section-heading"><h2>Ваша пригласительная ссылка</h2><Link2 size={20} /></div><p>Поделитесь ей с друзьями. Приглашение закрепится при первом входе нового пользователя.</p><div className="referral-link"><code>{me.referrals.url || 'Ссылка появится после настройки Telegram-бота'}</code><button className="icon-button" disabled={!me.referrals.url} aria-label="Скопировать приглашение" onClick={() => void copy(me.referrals.url, 'Пригласительная ссылка')}><Copy size={19} /></button></div>{demo && <p className="muted-note">Это демонстрация. Тестовая ссылка не начисляет настоящие бонусы.</p>}</section><section className="panel referral-how"><h2>Всё просто</h2>{[['Поделитесь ссылкой', 'Отправьте приглашение новому пользователю.'], ['Друг оплачивает подписку', 'Награда учитывается после подтверждения первой оплаты.'], ['Получите бонус', `${config.referralBonusDays} дней добавятся автоматически и только один раз за друга.`]].map(([title, description], index) => <div className="step" key={title}><span className="step-number">{index + 1}</span><div><strong>{title}</strong><p>{description}</p></div></div>)}</section></div></div>}

      {tab === 'profile' && <div className="dashboard-grid"><div className="main-column"><section className="panel profile-card"><span className="profile-avatar">{firstName[0]?.toUpperCase()}</span><h2>{me.user.name}</h2><p>{demo ? 'Демонстрационный аккаунт' : 'Аккаунт Telegram'}</p><div className="profile-row"><span>Ваш ID</span><code>{me.user.id}</code><button className="icon-button" aria-label="Скопировать ID" onClick={() => void copy(me.user.id, 'Идентификатор')}><Copy size={16} /></button></div><div className="profile-row"><span>Подписка до</span><strong>{date(me.subscription.expiresAt)}</strong></div><div className="profile-row"><span>Устройств в тарифе</span><strong>До {deviceLimit}</strong></div><div className="profile-row"><span>Язык</span><strong>Русский</strong></div><button className="button secondary full" onClick={() => setModal('plans')}><Plus size={17} />Управление подпиской</button></section><section className="panel"><div className="section-heading"><h2>История оплат</h2><History size={19} /></div><HistoryList /></section></div><div className="aside-column"><section className="panel"><div className="section-heading"><h2>Поможем разобраться</h2><CircleHelp size={21} /></div><p>Подключение, подписка или приглашение друзей — собрали ответы в одном месте.</p><button className="button secondary full" onClick={() => setModal('help')}>Открыть помощь</button></section><div className="callout"><Shield size={18} /><p>Вход подтверждается через Telegram. Чтобы вернуться к своей подписке, открывайте приложение из того же бота. Деморежим предназначен для знакомства с кабинетом.</p></div></div></div>}

      <footer className="app-footer"><span><ShieldCheck size={15} />NOVA VPN · ваш личный кабинет</span><button onClick={() => setModal('help')}>Помощь и поддержка</button></footer>
    </main>
    <nav className="bottom-nav" aria-label="Основные разделы">{navigation.map(({ id, label, icon: Icon }) => <button key={id} className={tab === id ? 'active' : ''} onClick={() => navigate(id)} aria-current={tab === id ? 'page' : undefined}><Icon size={21} /><span>{label}</span></button>)}</nav>

    {modal && <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) setModal(null); }}><div className={`modal ${modal === 'plans' ? 'plans-modal' : ''}`} role="dialog" aria-modal="true" aria-labelledby="modal-title" tabIndex={-1} ref={modalRef}>
      <button className="modal-close icon-button" aria-label="Закрыть окно" disabled={busy} onClick={() => setModal(null)}><X size={22} /></button>
      {modal === 'plans' && <><div className="modal-head"><span className="section-icon violet"><Sparkles size={24} /></span><span className="eyebrow">ВАШ ПЛАН СВОБОДЫ</span><h2 id="modal-title">Выберите свой период</h2><p>Одна подписка для всех ваших устройств.<br />При продлении оставшиеся дни сохраняются.</p></div><div className="plan-grid">{config.plans.map(plan => <button className={`plan-card${selectedPlan === plan.id ? ' selected' : ''}`} key={plan.id} onClick={() => setSelectedPlan(plan.id)} aria-pressed={selectedPlan === plan.id}>{plan.days >= 80 && plan.days <= 100 && <span className="recommended">Оптимальный выбор</span>}<span className="plan-radio">{selectedPlan === plan.id && <Check size={12} />}</span><strong>{plan.name}</strong><span className="price">{plan.stars}<Star size={20} fill="currentColor" /></span><span>Stars за весь период</span><small>До {plan.deviceLimit} устройств</small></button>)}</div><div className="plan-modal-features"><span><CheckCircle2 size={16} />Happ для iOS, Android и ПК</span><span><CheckCircle2 size={16} />Бонусы за друзей</span></div>{demo && <div className="callout"><Info size={17} /><p>В деморежиме платёж только имитируется. Stars не списываются, настоящая VPN-конфигурация не создаётся.</p></div>}<button className="button primary full" disabled={busy || !selected || !demo && !config.paymentsEnabled} onClick={() => void checkout()}>{busy ? <Loader2 size={18} className="spin" /> : <CreditCard size={18} />}{demo ? 'Попробовать демооплату' : selected ? `Продолжить за ${selected.stars} Stars` : 'Выберите тариф'}</button>{!demo && !config.paymentsEnabled && <p className="muted-note">Оплата временно недоступна. Обратитесь в поддержку.</p>}</>}
      {modal === 'checkout' && <><div className="modal-head"><span className={`section-icon ${isPaid(order) ? 'green' : 'violet'}`}>{isPaid(order) ? <CheckCircle2 size={26} /> : <CreditCard size={25} />}</span><h2 id="modal-title">{isPaid(order) ? demo ? 'Демо-подписка продлена' : 'Оплата подтверждена' : demo ? 'Проверим оформление?' : 'Ожидаем подтверждение'}</h2><p>{isPaid(order) ? demo ? 'Вы проверили путь покупки без настоящих списаний.' : 'Срок подписки обновлён. Подготовка конфигурации выполняется на сервере.' : demo ? 'Это тестовый заказ. Кошелёк и Telegram Stars не используются.' : 'Завершите оплату в Telegram. Подписка изменится после подтверждения сервером.'}</p></div><div className="checkout-summary"><div><span>Период</span><strong>{config.plans.find(plan => plan.id === order?.planId)?.name || 'Подписка'}</strong></div><div><span>{demo ? 'Тестовая сумма' : 'К оплате'}</span><strong><Star size={17} />{order?.stars} Stars</strong></div><div><span>Статус</span><strong>{isPaid(order) ? demo ? 'Демонстрация завершена' : 'Подтверждено' : 'Ожидание'}</strong></div></div>{!isPaid(order) && <button className="button primary full" disabled={busy} onClick={() => void (demo ? confirmDemo() : refreshOrder())}>{busy ? <Loader2 size={18} className="spin" /> : demo ? <CheckCircle2 size={18} /> : <RefreshCw size={18} />}{demo ? 'Подтвердить демооплату' : 'Проверить статус оплаты'}</button>}{isPaid(order) && <button className="button primary full" onClick={() => { setModal(null); navigate('connection'); }}>К подключению</button>}</>}
      {modal === 'help' && <><div className="modal-head"><span className="section-icon violet"><CircleHelp size={25} /></span><h2 id="modal-title">Мы рядом</h2><p>Ответы на частые вопросы о NOVA VPN.</p></div><div className="faq-list">{faqs.map(([question, answer], index) => <div className={`faq-item${openFaq === index ? ' open' : ''}`} key={question}><button onClick={() => setOpenFaq(openFaq === index ? null : index)} aria-expanded={openFaq === index}>{question}<Plus size={18} /></button>{openFaq === index && <p>{answer}</p>}</div>)}</div>{supportUrl && <button className="button secondary full" onClick={() => openExternal(supportUrl)}><MessageCircle size={18} />Написать в поддержку</button>}</>}
      {modal === 'history' && <><div className="modal-head"><h2 id="modal-title">История оплат</h2></div><HistoryList /></>}
      {modal === 'qr' && <><div className="modal-head"><h2 id="modal-title">Подписка на другом устройстве</h2><p>Отсканируйте QR-код в Happ. Код даёт доступ к вашей подписке — не публикуйте его.</p></div><img className="qr-code" src={qrImage} width={288} height={288} alt="QR-код вашей VPN-подписки для Happ" /><button className="button secondary full" onClick={() => void copy(connection.subscriptionUrl, 'Ссылка подписки')}><Copy size={17} />Скопировать ссылку</button></>}
    </div></div>}
    {toast && <div className="toast" role="status"><Info size={18} /><span>{toast}</span><button aria-label="Закрыть уведомление" onClick={() => setToast('')}><X size={17} /></button></div>}
  </div>;
}

export default App;
