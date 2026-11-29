import { loadConfig } from '../server/config.js';
import { Store } from '../server/store.js';

/** Issue a scoped payment capability locally. Does not send messages. */
function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--telegram-id' || !/^[1-9]\d{0,15}$/.test(args[1] || '')) throw new Error('Usage: npm run sbp:link -- --telegram-id YOUR_NUMERIC_ID');
  const config = loadConfig();
  if (config.sbpMode !== 'live' || config.demoMode) throw new Error('Payment links require configured live SBP and an existing Telegram account. Use /billing for local simulation.');
  const store = new Store(config.dbPath, { referralBonusDays: config.referralBonusDays });
  try {
    const user = store.getUserByTelegramId(args[1]!);
    if (!user || user.isDemo) throw new Error('This user must first register through the Telegram Mini App.');
    const access = store.createBillingAccess(user.id);
    console.log(`${config.appUrl}/billing#access=${access.token}`);
    console.log('Expires:', new Date(access.expiresAt).toISOString());
    console.log('Private payment-only link. Distribute outside Telegram; do not publish or add it to the Mini App.');
  } finally { store.close(); }
}
try { main(); } catch (error) { console.error(error instanceof Error ? error.message : 'Could not create billing link.'); process.exitCode = 1; }
