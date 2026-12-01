'use strict';

const { createApp } = require('./src/app');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const watchParty = createApp();

watchParty.listen(PORT, HOST).then(() => {
  console.log(`🍿 Watch Party çalışıyor: http://localhost:${PORT}`);
});

function shutdown() {
  console.log('Kapatılıyor…');
  watchParty.close().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
