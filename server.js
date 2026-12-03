'use strict';

const { createApp } = require('./src/app');
const { findFfmpeg } = require('./src/audiofix');

// .env dosyası varsa yükle (Node 20.12+ yerleşik; ek paket gerekmez)
if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile();
  } catch {
    /* .env yok */
  }
}

/**
 * Canlı paylaşım için STUN/TURN sunucuları. Varsayılan: Google ve Cloudflare'in ücretsiz STUN sunucuları.
 * RTC_STUN=0 STUN'u kapatır (sadece yerel ağ), RTC_STUN=stun:a,stun:b değiştirir.
 * TURN_URL (+ TURN_USERNAME, TURN_CREDENTIAL): mobil veri / kurumsal ağ gibi doğrudan bağlanılamayan yerler için.
 */
function iceServersFromEnv(env = process.env) {
  if (env.RTC_STUN === undefined && !env.TURN_URL) return undefined;
  const split = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);
  const list = [];
  const stun = env.RTC_STUN === undefined ? 'stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478' : env.RTC_STUN;
  if (stun && stun !== '0') list.push({ urls: split(stun) });
  if (env.TURN_URL) list.push({ urls: split(env.TURN_URL), username: env.TURN_USERNAME || '', credential: env.TURN_CREDENTIAL || '' });
  return list;
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const watchParty = createApp({
  iceServers: iceServersFromEnv(),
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
