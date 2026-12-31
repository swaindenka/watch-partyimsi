'use strict';

const { createApp } = require('./src/app');
const { findFfmpeg } = require('./src/audiofix');
const { iceOptionsFromEnv } = require('./src/ice');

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
  ice: iceOptionsFromEnv(),
  // Render (ve benzeri) vekil sunucu arkasında gerçek IP başlıkta gelir
  trustProxy: Boolean(process.env.RENDER) || process.env.TRUST_PROXY === '1',
  subtitles: {
    apiKey: process.env.OPENSUBTITLES_API_KEY,
    username: process.env.OPENSUBTITLES_USERNAME,
    password: process.env.OPENSUBTITLES_PASSWORD,
    apiUrl: process.env.OPENSUBTITLES_API_URL,
    userAgent: process.env.OPENSUBTITLES_USER_AGENT,
    defaultLang: process.env.SUBTITLE_LANGUAGE || 'tr',
    // Anime adlarını İngilizce ada / sezon-bölüme çevirmek için AniList (ANILIST=0 ile kapatılır)
    anilist: process.env.ANILIST !== '0',
    anilistUrl: process.env.ANILIST_API_URL,
  },
  // AC3/E-AC3/DTS sesli videolarda sesi AAC'ye çevirir (AUDIOFIX=0 ile kapatılır)
  audioFix:
    process.env.AUDIOFIX === '0'
      ? null
      : {
          ffmpegPath: findFfmpeg(),
          maxRunning: Number(process.env.AUDIOFIX_MAX_RUNNING) || 1,
          // Sadece geliştirme/test: yerel ağ adreslerine izin ver, yavaş sunucu taklidi
          allowPrivate: process.env.AUDIOFIX_ALLOW_PRIVATE === '1',
          readrate: Number(process.env.AUDIOFIX_READRATE) || 0,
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
  watchParty.ready.then((ok) => {
    if (ok) console.log(`🔊 Ses düzeltici açık (ffmpeg ${watchParty.audioFixer.version}): AC3/E-AC3/DTS sesli linkler çevrilecek`);
    else if (watchParty.audioFixer) console.log('🔇 Ses düzeltici kapalı: ffmpeg bulunamadı');
  });
});

function shutdown() {
  console.log('Kapatılıyor…');
  watchParty.close().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
