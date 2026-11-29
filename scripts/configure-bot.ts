/** Configure only webhook and the chat-menu Mini App button. Sends no messages. */
export {};
const token = process.env.BOT_TOKEN?.trim();
const secret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
const rawAppUrl = process.env.APP_URL?.trim();

async function main(): Promise<void> {
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new Error('Configure BOT_TOKEN in the server environment.');
  if (!secret || !/^[A-Za-z0-9_-]{16,256}$/.test(secret)) throw new Error('TELEGRAM_WEBHOOK_SECRET must contain 16–256 URL-safe characters.');
  if (!rawAppUrl) throw new Error('Configure APP_URL.');
  const appUrl = new URL(rawAppUrl);
  if (appUrl.protocol !== 'https:' || appUrl.username || appUrl.password || appUrl.search || appUrl.hash || appUrl.pathname !== '/') {
    throw new Error('APP_URL must be a plain HTTPS origin without a path or credentials.');
  }

  async function telegram(method: string, body: object): Promise<void> {
    // Never print this URL, token, webhook secret, response body or exception cause.
    let response: Response;
    try {
      response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      const data: unknown = await response.json();
      if (!response.ok || !data || typeof data !== 'object' || !('ok' in data) || data.ok !== true) throw new Error();
    } catch {
      throw new Error(`Telegram ${method} failed. Check configuration and network access.`);
    }
  }

  await telegram('setWebhook', {
    url: `${appUrl.origin}/api/telegram/webhook`,
    secret_token: secret,
    allowed_updates: ['message', 'pre_checkout_query'],
    drop_pending_updates: false,
  });
  await telegram('setChatMenuButton', {
    menu_button: { type: 'web_app', text: 'Открыть VPN', web_app: { url: appUrl.origin } },
  });
  console.log('Webhook и кнопка Mini App настроены. Секреты не выводились.');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Bot configuration failed.');
  process.exitCode = 1;
});
