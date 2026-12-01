'use strict';

const { createApp } = require('./src/app');

// .env dosyası varsa yükle (Node 20.12+ yerleşik; ek paket gerekmez)
if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile();
  } catch {
    /* .env yok */
  }
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const watchParty = createApp({
  subtitles: {
    apiKey: process.env.OPENSUBTITLES_API_KEY,
    username: process.env.OPENSUBTITLES_USERNAME,
    password: process.env.OPENSUBTITLES_PASSWORD,
    apiUrl: process.env.OPENSUBTITLES_API_URL,
    userAgent: process.env.OPENSUBTITLES_USER_AGENT,
    defaultLang: process.env.SUBTITLE_LANGUAGE || 'tr',
  },
});

watchParty.listen(PORT, HOST).then(() => {
  console.log(`🍿 Watch Party çalışıyor: http://localhost:${PORT}`);
  if (watchParty.opensubtitles) {
    const login = process.env.OPENSUBTITLES_USERNAME ? 'hesapla' : 'hesapsız (indirme hakkı düşük olabilir)';
    console.log(`💬 OpenSubtitles otomatik altyazı açık — varsayılan dil: ${process.env.SUBTITLE_LANGUAGE || 'tr'}, ${login}`);
    // Ayarlar gerçekten çalışıyor mu? Sonucu loga yaz (Render > Logs'ta görünür).
    watchParty.opensubtitles
      .checkConnection()
      .then((msg) => console.log(`✅ OpenSubtitles bağlantı testi: ${msg}`))
      .catch((err) => console.log(`❌ OpenSubtitles bağlantı testi başarısız: ${err.message}`));
  } else {
    console.log('💬 OpenSubtitles kapalı (OPENSUBTITLES_API_KEY tanımlı değil). Elle altyazı yükleme çalışır.');
  }
});

function shutdown() {
  console.log('Kapatılıyor…');
  watchParty.close().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
