import { createApplication } from './app.js';
const application = createApplication();
application.server.listen(application.config.port, application.config.host, () => {
  console.log(`NOVA VPN API listening on port ${application.config.port}; mode=${application.config.demoMode ? 'demo' : 'live'}`);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void application.close().then(() => process.exit(0)); });
