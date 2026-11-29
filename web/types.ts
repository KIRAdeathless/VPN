export type Tab = 'overview' | 'connection' | 'referrals' | 'profile';

export interface Plan {
  id: string;
  name: string;
  days: number;
  stars: number;
  deviceLimit: number;
}

export interface AppConfig {
  brand: string;
  mode: 'demo' | 'live';
  botUsername?: string;
  supportUsername?: string;
  supportUrl?: string | null;
  happInstallUrl: string;
  referralBonusDays: number;
  plans: Plan[];
  paymentsEnabled: boolean;
  providerConfigured: boolean;
}

export interface User {
  id: string;
  name: string;
  isDemo: boolean;
  isAdmin?: boolean;
}

export interface Subscription {
  status: 'none' | 'pending' | 'active' | 'expired' | 'demo' | 'review';
  expiresAt: string | null;
  planId: string | null;
  deviceLimit: number;
  usedTrafficBytes: number;
  totalTrafficBytes: number;
  configReady: boolean;
  lastSyncedAt: string | null;
}

export interface Referrals {
  code: string;
  url: string | null;
  invitedCount: number;
  qualifiedCount: number;
  bonusDays: number;
}

export interface Order {
  id: string;
  planId: string;
  stars: number;
  paymentMethod?: 'stars' | 'sbp';
  rubKopecks?: number | null;
  status: string;
  createdAt: string;
  invoiceUrl?: string;
}

export interface Me {
  user: User;
  subscription: Subscription;
  referrals: Referrals;
  orders: Order[];
}

export interface Connection {
  ready: boolean;
  subscriptionUrl?: string;
  happUrl?: string;
  reason?: string;
}

declare global {
  interface Window {
    Telegram?: {
      WebApp?: {
        initData: string;
        initDataUnsafe?: { start_param?: string };
        ready: () => void;
        expand: () => void;
        setHeaderColor?: (color: string) => void;
        setBackgroundColor?: (color: string) => void;
        openLink?: (url: string) => void;
        openTelegramLink?: (url: string) => void;
        openInvoice?: (url: string, callback?: (status: string) => void) => void;
        HapticFeedback?: { notificationOccurred: (type: 'success' | 'error' | 'warning') => void };
      };
    };
  }

  interface ImportMetaEnv {
    readonly VITE_PREVIEW_MODE?: string;
  }
  interface ImportMeta { readonly env: ImportMetaEnv }
}
