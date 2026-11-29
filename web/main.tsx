import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import BillingApp from './billing';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('Application mount is missing');
async function mount() {
  const billing = location.pathname === '/billing';
  // The independent checkout does not load third-party scripts that could read its capability.
  if (!billing && import.meta.env.VITE_PREVIEW_MODE !== 'true' && !window.Telegram?.WebApp) {
    await new Promise<void>(resolve => {
      const script = document.createElement('script');
      script.src = 'https://telegram.org/js/telegram-web-app.js';
      const timeout = window.setTimeout(resolve, 8000);
      script.onload = script.onerror = () => { clearTimeout(timeout); resolve(); };
      document.head.appendChild(script);
    });
  }
  createRoot(root!).render(<React.StrictMode>{billing ? <BillingApp /> : <App />}</React.StrictMode>);
}
void mount();
