import type { EnsureVpnUser, VpnUser } from './vpn-provider.js';
import type { Store } from './store.js';

export interface VpnProvider {
  readonly enabled: boolean;
  ensureUser(input: EnsureVpnUser): Promise<VpnUser>;
  getUser(input: { username: string }): Promise<VpnUser | null>;
  suspendUser(input: { username: string }): Promise<void>;
}

/** All provider mutations are serialized. Jobs survive crashes in SQLite. */
export class Provisioner {
  private work: Promise<void> | null = null;
  private stopped = false;
  constructor(private store: Store, private provider: VpnProvider, private enabled: boolean) {}

  flush(limit = 5): Promise<void> {
    if (this.stopped || !this.enabled || !this.provider.enabled) return Promise.resolve();
    if (this.work) return this.work;
    this.work = this.process(limit).finally(() => { this.work = null; });
    return this.work;
  }

  private async process(limit: number): Promise<void> {
    // Review/refund suspensions take priority over granting access.
    for (const job of this.store.listPendingSuspensions(limit)) {
      try { await this.provider.suspendUser({ username: job.providerUsername }); this.store.markSuspended(job.userId); }
      catch (error) { this.store.markSuspensionFailed(job.userId, safeCode(error)); }
    }
    for (const job of this.store.listPendingProvisioning(limit)) {
      try {
        const current = this.store.getSubscription(job.userId);
        if (current.reviewRequired || current.version !== job.version) continue;
        const result = await this.provider.ensureUser({ username: job.providerUsername, expiresAt: job.expiresAt,
          deviceLimit: job.deviceLimit, trafficLimitBytes: job.trafficLimitBytes,
          ...(job.telegramId === null ? {} : { telegramId: job.telegramId }) });
        // A refund can arrive while the HTTP request is in flight.
        if (this.store.getSubscription(job.userId).reviewRequired) {
          await this.provider.suspendUser({ username: job.providerUsername });
          this.store.markSuspended(job.userId);
          continue;
        }
        this.store.markProvisioned(job, result);
      } catch (error) { this.store.markProvisionFailed(job, safeCode(error)); }
    }
  }

  async close(): Promise<void> { this.stopped = true; await this.work; }
}

function safeCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)) return error.code;
  return 'VPN_PROVIDER_UNAVAILABLE';
}
