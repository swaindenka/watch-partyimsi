'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { Server } = require('socket.io');
const {
  STATUSES,
  LIMITS,
  REACTIONS,
  Room,
  randomCode,
  normalizeRoomId,
  cleanClientId,
  cleanText,
  cleanName,
  cleanTime,
  cleanSource,
  cleanSubtitle,
  cleanSubtitleSync,
  clientHash,
  cleanHash,
  cleanMessages,
} = require('./rooms');
const { OpenSubtitlesClient } = require('./opensubtitles');
const { createAudioFixer } = require('./audiofix');
const { LANGUAGES, normalizeLang, decodeSubtitle, toVtt, parseRelease, releaseHasEpisode, isUsefulQuery, rankResults } = require('./subtitles');
const { AniListClient } = require('./anilist');
const { RateLimiter, clientIp } = require('./limits');
const { IceProvider } = require('./ice');
const { securityHeaders, compress, vendorRoutes } = require('./web');
const { createQueue, cleanQueue } = require('./queue');
const { createVoice } = require('./voice');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

/**
 * @param {object} [options]
 * @param {number} [options.hostGraceMs]    Oda sahibi düştüğünde yetkinin devredilmeden önce beklenecek süre
 *                                          (sayfayı yenileyen sahip yetkisini kaybetmesin diye).
 * @param {number} [options.emptyRoomTtlMs] Boşalan odanın silinmeden önce bekleyeceği süre.
 * @param {object} [options.subtitles]      OpenSubtitles ayarları: { apiKey, username, password, apiUrl, userAgent, defaultLang }
 *                                          apiKey yoksa otomatik altyazı kapalıdır.
 * @param {object} [options.audioFix]       Ses düzeltici (AC3/E-AC3/DTS → AAC) ayarları: { ffmpegPath, allowPrivate, maxRunning, readrate }
 *                                          Verilmezse ya da ffmpeg bulunamazsa kapalıdır.
 * @param {object} [options.ice]            Canlı paylaşım ve sesli sohbet için STUN/TURN ayarları (bkz. src/ice.js).
 * @param {number} [options.liveGraceMs]    Canlı paylaşımda yayıncı ayrılınca oda durdurulmadan önce beklenecek süre.
 * @param {number} [options.upNextMs]       Video bitince sıradakine geçmeden önceki geri sayım.
 * @param {boolean} [options.trustProxy]    IP adresini vekil sunucu başlıklarından oku (Render gibi yerlerde).
 * @param {number} [options.maxRooms]       Aynı anda en fazla oda.
 * @param {number} [options.roomsPerIp]     Bir IP'nin 10 dakikada açabileceği oda sayısı.
 * @param {number} [options.socketsPerIp]   Bir IP'den aynı anda en fazla bağlantı.
 */
function createApp(options = {}) {
  const opts = {
    hostGraceMs: 15_000,
    maxWaitMs: 20_000, // "yavaş olanı bekle": en fazla bu kadar beklenir, sonra onsuz devam edilir
    liveGraceMs: 8_000, // canlı paylaşımda yayıncı ayrılırsa bu kadar beklenip (sayfa yenileme) oda durdurulur
    emptyRoomTtlMs: 30 * 60_000,
    unusedRoomTtlMs: 2 * 60_000, // hiç video açılmamış boş oda (aynı kodla girilince zaten yeniden oluşur)
    upNextMs: 6_000,
    trustProxy: false,
    maxRooms: 2000,
    roomsPerIp: 40,
    socketsPerIp: 100,
    ...options,
  };
  const subOpts = opts.subtitles || {};
  const ice = new IceProvider(opts.ice);
  const limiter = new RateLimiter();
  const bootId = randomCode(12); // istemci sunucunun yeniden başladığını bundan anlar
  const defaultLang = normalizeLang(subOpts.defaultLang, 'tr');
  const os = subOpts.apiKey ? new OpenSubtitlesClient(subOpts) : null;
  // Anime adları için (OpenSubtitles açıksa; ANILIST=0 ile kapatılabilir)
  const anilist = os && subOpts.anilist !== false ? new AniListClient({ apiUrl: subOpts.anilistUrl }) : null;

  // ------------------------------------------------------------ ses düzeltici
  let audioFixReady = false;
  const audioFixer = opts.audioFix
    ? createAudioFixer({
        ...opts.audioFix,
        onUpdate: (job, info) => {
          for (const room of rooms.values()) {
            if (!room.source || !room.source.audio || room.source.audio.key !== job.key) continue;
            const prev = room.source.audio.state;
            room.source.audio = info;
            io.to(room.id).emit('audiofix', { sourceId: room.source.id, audio: info });
            if (prev !== 'ready' && info.state === 'ready') systemMessage(room, '✅ Ses tamamen hazır; filmin her yerine sesli atlanabilir.');
            if (prev !== 'failed' && info.state === 'failed') systemMessage(room, `⚠️ Ses çevrilemedi: ${info.error}`);
          }
          if (info.state === 'failed') {
            console.warn(`🔊 Ses çevirme başarısız: ${info.error}${job.detail ? ` [${job.detail}]` : ''}`);
          }
        },
      })
    : null;
  const audioFixCheck = audioFixer ? audioFixer.check().then((v) => (audioFixReady = Boolean(v))) : Promise.resolve(false);

  const app = express();
  const server = http.createServer(app);
  // Mesaj boyutu sınırı: en büyük mesaj paylaşılan altyazı (LIMITS.subtitleBytes) + biraz pay
  const io = new Server(server, { maxHttpBufferSize: LIMITS.subtitleBytes + 64 * 1024 });
  /** @type {Map<string, Room>} */
  const rooms = new Map();

  app.disable('x-powered-by');
  app.use(securityHeaders);
  app.use(compress());
  app.get('/healthz', (req, res) => {
    let users = 0;
    for (const r of rooms.values()) users += r.users.size;
    res.json({
      ok: true,
      version: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || require('../package.json').version,
      rooms: rooms.size,
      users,
      // Teşhis: otomatik altyazı açık mı, hesapla mı, son hata ne? (gizli bilgi içermez)
      audioFix: audioFixer
        ? { enabled: audioFixReady, ffmpeg: audioFixer.version, jobs: audioFixer.jobs.size, lastCheck: lastAudioCheck }
        : { enabled: false },
      opensubtitles: os
        ? {
            enabled: true,
            account: Boolean(subOpts.username && subOpts.password),
            language: defaultLang,
            remainingDownloads: os.remaining ?? os.allowedDownloads,
            lastError: os.lastError,
            anilist: anilist ? { enabled: true, lastError: anilist.lastError } : { enabled: false },
          }
        : { enabled: false, reason: 'OPENSUBTITLES_API_KEY tanımlı değil' },
      // Canlı paylaşım ve sesli sohbet: kaç STUN adresi var, TURN hazır mı (adres ve şifre gösterilmez)
      liveShare: ice.status(),
      localAudioFix: vendor.localAudioFix,
    });
  });
  app.use(express.static(PUBLIC_DIR));
  const vendor = vendorRoutes(app);
  // Sunucuda çevrilen sesler (oynatma listesi sürekli güncellendiği için önbelleğe alınmaz)
  if (audioFixer) {
    app.use(
      '/ses',
      express.static(audioFixer.baseDir, {
        setHeaders: (res, file) => {
          if (file.endsWith('.m3u8')) res.setHeader('Cache-Control', 'no-cache');
          else res.setHeader('Cache-Control', 'public, max-age=3600');
        },
      })
    );
  }
  // Davet linkleri: /r/<oda-kodu> -> aynı tek sayfalık uygulama
  app.get('/r/:roomId', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

  const samePassword = (a, b) =>
    crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());
  const noop = () => {};
  const fn = (ack) => (typeof ack === 'function' ? ack : noop);

  /** Kişi başına sınır. Anahtar bağlantıya aittir: odaya yeniden katılmak sayaçları sıfırlamaz. */
  const limit = (user, bucket, max, windowMs) => limiter.allow(`${bucket}:${user.rateKey}`, max, windowMs);
  const hashOf = (room, clientId) => clientHash(room.id, clientId);

  function broadcastMeta(room) {
    clearTimeout(room.metaTimer);
    room.metaTimer = null;
    io.to(room.id).emit('room', room.meta());
  }

  /** Sık değişen bilgiler (izleyen durumu) için: kısa süre içindeki değişiklikleri tek yayında birleştir. */
  function scheduleMeta(room) {
    if (room.metaTimer) return;
    room.metaTimer = setTimeout(() => broadcastMeta(room), 250);
    room.metaTimer.unref?.();
  }

  function emitPlayback(room, action, extra = {}) {
    io.to(room.id).emit('playback', { playback: room.playback, serverNow: Date.now(), action, ...extra });
  }

  // ------------------------------------------------------------ yavaş olanı bekle

  function waitingUsers(room) {
    const now = Date.now();
    return [...room.users.values()].filter(
      (u) => (u.status === 'buffering' || (room.autoPause && u.status === 'loading')) && !(u.waitIgnoredUntil > now)
    );
  }
  const namesOf = (users) => [...new Set(users.map((u) => u.name))].join(', ');

  function clearAutoPause(room) {
    if (!room.autoPause) return;
    clearTimeout(room.autoPause.timer);
    room.autoPause = null;
    scheduleMeta(room);
  }

  function resumeAfterWait(room, extra = {}) {
    clearAutoPause(room);
    room.setPlayback(true, room.playback.time);
    emitPlayback(room, 'autoresume', extra);
  }

  function beginWait(room, extra = {}) {
    room.autoPause = { since: Date.now(), ...extra };
    room.autoPause.timer = setTimeout(() => {
      // Çok uzun sürdü: bekleneni bir süre yok sayıp devam et
      if (!room.autoPause) return;
      const slow = waitingUsers(room);
      for (const u of slow) u.waitIgnoredUntil = Date.now() + 60_000;
      resumeAfterWait(room, { gaveUp: namesOf(slow) });
    }, opts.maxWaitMs);
    room.autoPause.timer.unref?.();
  }

  /** Biri yükleniyorsa odayı durdurur, herkes hazır olunca devam ettirir. */
  function evaluateWait(room) {
    if (!room.source) return clearAutoPause(room);
    const forced = Boolean(room.autoPause && room.autoPause.forced); // yeni video açılıyor: ayar kapalı olsa da bekle
    const waiting = room.waitForAll || forced ? waitingUsers(room) : [];
    if (!room.autoPause) {
      if (!room.playback.playing || !waiting.length) return;
      room.setPlayback(false, room.currentTime());
      beginWait(room);
      emitPlayback(room, 'autopause', { by: namesOf(waiting) });
      scheduleMeta(room);
      return;
    }
    if (!waiting.length) resumeAfterWait(room);
  }

  /** Canlı paylaşımda yayıncı ayrıldı: kısa süre içinde dönmezse (sayfa yenileme değilse) videoyu durdur. */
  function scheduleLivePause(room, name, ms = opts.liveGraceMs) {
    clearTimeout(room.liveGraceTimer);
    room.liveGraceTimer = setTimeout(() => {
      room.liveGraceTimer = null;
      if (!room.source || room.source.type !== 'live' || room.sharer || !room.playback.playing) return;
      clearAutoPause(room);
      room.setPlayback(false, room.currentTime());
      emitPlayback(room, 'livepause', { by: name });
      systemMessage(room, `📡 ${name} ayrıldığı için yayın durduruldu. Geri gelip dosyasını tekrar seçince devam edebilirsiniz.`);
    }, ms);
    room.liveGraceTimer.unref?.();
  }

  function systemMessage(room, text) {
    const msg = room.addMessage({ id: randomCode(10), system: true, text, ts: Date.now() });
    io.to(room.id).emit('chat', msg);
  }

  // ------------------------------------------------------------ altyazı yardımcıları

  function setRoomSubtitle(room, sub, { by, byId = null, auto = false, note = '' }) {
    room.subtitle = {
      id: randomCode(8),
      sourceId: room.source.id,
      label: sub.label,
      vtt: sub.vtt,
      by,
      auto,
      sync: { offset: 0, ratio: 1, anchor: null },
    };
    io.to(room.id).emit('subtitle', { subtitle: room.subtitle, by, byId, auto });
    systemMessage(
      room,
      auto ? `💬 ${LANGUAGES[room.subtitleLang]} altyazı otomatik eklendi: ${sub.label}${note}` : `💬 ${by} altyazı ekledi: ${sub.label}${note}`
    );
  }

  /**
   * Kademeli arama. Önce dosya adındaki bilgiyle; bulamazsa sezonsuz bölüm, kısaltılmış ad, (anime için)
   * AniList'teki İngilizce ad / sezon karşılığı ve son çare sürüm adında bölüm numarası geçenler denenir.
   * @returns {Promise<{results: object[], ambiguous: number[]|null, mapped: {season, episode}|null}>}
   */
  async function searchSubtitles(p, fileName, { maxAttempts = 9 } = {}) {
    const ep = p.episode;
    const tried = new Set();
    let budget = maxAttempts;
    // Dosyayla birebir eşleşen her zaman kabul; bölüm bilgisi girilmemişse sürüm adında bölüm geçmeli
    const sameEpisode = (want) => (r) =>
      r.hashMatch ||
      ((r.episode == null ? releaseHasEpisode(r.release, want.episode) : r.episode === want.episode) &&
        (want.season == null || r.season == null || r.season === want.season));

    async function attempt(params, accept = () => true) {
      const a = { lang: p.lang, ...params };
      const key = JSON.stringify(a);
      if (tried.has(key) || budget <= 0) return null;
      tried.add(key);
      budget--;
      const results = (await os.search(a)).filter(accept);
      if (!results.length) return null;
      const ranked = rankResults(results, fileName, { season: a.season ?? null, episode: a.episode ?? ep });
      // Sezon bilinmeden bulunan bölüm birden fazla sezonda varsa hangisi olduğu belli değil
      const seasons = [...new Set(ranked.filter((r) => r.season != null).map((r) => r.season))].sort((x, y) => x - y);
      const ambiguous = a.season == null && ep != null && seasons.length > 1 && !ranked[0].hashMatch ? seasons : null;
      return { results: ranked, ambiguous, mapped: null };
    }

    const queries = [p.query, ...(p.altQueries || [])].filter(Boolean);
    const plan = [];
    if (ep == null) {
      for (const q of queries) {
        plan.push([{ query: q, hash: p.hash, year: p.year, season: p.season }]);
        if (p.year) plan.push([{ query: q, hash: p.hash, season: p.season }]);
      }
    } else if (p.season != null) {
      for (const q of queries) plan.push([{ query: q, hash: p.hash, season: p.season, episode: ep }]);
    } else {
      // Anime: sezon yazmıyor (çoğunlukla tek sezon ya da baştan sona numaralı)
      queries.forEach((q, i) => {
        plan.push([{ query: q, hash: p.hash, episode: ep }, sameEpisode({ episode: ep })]);
        if (i === 0) plan.push([{ query: q, season: 1, episode: ep }, sameEpisode({ season: 1, episode: ep })]);
      });
    }
    if (p.hash) plan.push([{ hash: p.hash }]);
    for (const [params, accept] of plan) {
      const found = await attempt(params, accept);
      if (found) return found;
    }

    // Japonca ad → İngilizce ad, baştan sona bölüm numarası → sezon/bölüm
    if (anilist && p.query) {
      const info = await anilist.lookup(p.query, p.season == null ? ep : null);
      if (info) {
        const names = info.season != null ? [p.query, ...info.titles] : info.titles;
        for (const q of names) {
          let found;
          if (info.season != null) {
            const want = { season: info.season, episode: info.episode };
            found = await attempt({ query: q, ...want }, sameEpisode(want));
            if (found) found.mapped = want;
          } else if (ep == null) {
            found = await attempt({ query: q, year: p.year }) || (p.year ? await attempt({ query: q }) : null);
          } else if (p.season != null) {
            found = await attempt({ query: q, season: p.season, episode: ep }, sameEpisode({ season: p.season, episode: ep }));
          } else {
            found = await attempt({ query: q, episode: ep }, sameEpisode({ episode: ep }));
          }
          if (found) return found;
        }
      }
    }

    // Son çare: sadece adla ara, sürüm adında bu bölüm geçenleri al ("[Grup] Ad - 05 (1080p)")
    if (ep != null) {
      for (const q of queries) {
        const found = await attempt({ query: q }, (r) => releaseHasEpisode(r.release, ep) && (p.season == null || r.season == null || r.season === p.season));
        if (found) {
          found.ambiguous = null;
          return found;
        }
      }
    }
    return { results: [], ambiguous: null, mapped: null };
  }

  /** Son indirilen altyazılar: aynı bölüm tekrar açılınca günlük indirme hakkı harcanmasın. */
  const vttCache = new Map();
  async function downloadVtt(result, lang) {
    const key = `${result.fileId}:${lang}`;
    if (vttCache.has(key)) return { vtt: vttCache.get(key), label: cleanText(result.release || result.fileName, 100) || 'Altyazı' };
    const sub = await fetchVtt(result, lang);
    vttCache.set(key, sub.vtt);
    if (vttCache.size > 20) vttCache.delete(vttCache.keys().next().value);
    return sub;
  }
  async function fetchVtt(result, lang) {
    const { bytes } = await os.download(result.fileId);
    const sub = cleanSubtitle({ vtt: toVtt(decodeSubtitle(bytes, lang)), label: result.release || result.fileName });
    if (sub.error) throw new Error(`İndirilen altyazı kullanılamadı (${sub.error})`);
    return sub;
  }

  function searchParamsFor(source, lang) {
    const parsed = parseRelease(source.title);
    // "index.m3u8", "film.mp4" gibi anlamsız adlarla arama yapma (varsa sadece dosya hash'iyle aranır)
    if (!isUsefulQuery(parsed.query)) parsed.query = null;
    return { ...parsed, lang, hash: source.hash || null };
  }

  const pad2 = (n) => String(n).padStart(2, '0');
  /** Arama kutusunda gösterilecek metin: "Sousou no Frieren - 05", "Jujutsu Kaisen S02E01" */
  function displayQuery(p) {
    if (!p.query) return '';
    if (p.episode == null) return p.query;
    return p.season != null ? `${p.query} S${pad2(p.season)}E${pad2(p.episode)}` : `${p.query} - ${pad2(p.episode)}`;
  }
  const seasonList = (seasons) => seasons.map((x) => `${x}.`).join(', ').replace(/, ([^,]*)$/, ' ve $1');

  /** Yeni video açılınca odanın dilinde en uygun altyazıyı bulup herkese yükler. */
  async function autoFetchSubtitle(room, source) {
    const lang = room.subtitleLang;
    const params = searchParamsFor(source, lang);
    if (!params.hash && !params.query) return;
    if (!limiter.allow(`auto-altyazi:${room.id}`, 20, 10 * 60_000) || !limiter.allow('auto-altyazi', 200, 10 * 60_000)) {
      return systemMessage(room, '💬 Kısa sürede çok video açıldığı için otomatik altyazı aranmadı; "🔎 Altyazı bul" ile arayabilirsiniz.');
    }
    const stillValid = () => room.source === source && !room.subtitle && rooms.get(room.id) === room;
    const what = params.episode == null ? '' : params.season != null ? ` (${params.season}. sezon ${params.episode}. bölüm)` : ` (${params.episode}. bölüm)`;
    systemMessage(room, `🔎 OpenSubtitles'ta ${LANGUAGES[lang]} altyazı aranıyor: "${params.query || source.title}"${what}…`);
    try {
      const { results, ambiguous, mapped } = await searchSubtitles(params, source.title);
      if (!stillValid()) return;
      const best = results[0];
      if (!best) {
        let hint = '"🔎 Altyazı bul" ile farklı bir arama deneyebilirsiniz.';
        if (lang !== 'en') {
          // Animelerde Türkçe altyazı az: en azından İngilizcesi var mı söyle
          const en = await searchSubtitles({ ...params, lang: 'en' }, source.title, { maxAttempts: 4 }).catch(() => null);
          if (!stillValid()) return;
          if (en && en.results.length) hint = 'İngilizce altyazı var: "🔎 Altyazı bul"da dili İngilizce seçip ekleyebilirsiniz.';
        }
        systemMessage(room, `💬 ${LANGUAGES[lang]} altyazı bulunamadı. ${hint}`);
        return;
      }
      if (ambiguous) {
        systemMessage(
          room,
          `💬 ${params.episode}. bölüm için ${seasonList(ambiguous)} sezonlarda ${LANGUAGES[lang]} altyazı var; dosya adından hangi sezon ` +
            'olduğu anlaşılmadı. "🔎 Altyazı bul" ile doğrusunu seçin.'
        );
        return;
      }
      const sub = await downloadVtt(best, lang);
      if (!stillValid()) return;
      setRoomSubtitle(room, sub, {
        by: 'OpenSubtitles',
        auto: true,
        note: best.hashMatch
          ? ' (dosyanızla birebir uyumlu ✓)'
          : mapped
            ? ` (${params.episode}. bölüm = ${mapped.season}. sezon ${mapped.episode}. bölüm olarak bulundu)`
            : '',
      });
    } catch (err) {
      if (room.source === source) systemMessage(room, `⚠️ Otomatik altyazı alınamadı: ${err.message}`);
    }
  }

  /** Teşhis için son ses kontrolünün sonucu (/healthz'te görünür; link içermez). */
  let lastAudioCheck = null;

  /** Hiçbir odanın açık videosuna ait olmayan yarım çevirileri durdur. */
  function releaseAudioJobs(extraKey) {
    if (!audioFixer) return;
    const keep = new Set(extraKey ? [extraKey] : []);
    for (const r of rooms.values()) if (r.source && r.source.audio && r.source.audio.key) keep.add(r.source.audio.key);
    audioFixer.release(keep);
  }

  /** Link açılınca: ses tarayıcıda çalmayacak bir biçimdeyse (AC3/E-AC3/DTS…) sunucuda çevirmeye başla. */
  async function checkAudio(room, source) {
    if (!audioFixer) return;
    if (!audioFixReady || source.type !== 'url') return releaseAudioJobs();
    const stillHere = () => room.source === source && rooms.get(room.id) === room;
    source.audio = { state: 'probing' };
    io.to(room.id).emit('audiofix', { sourceId: source.id, audio: source.audio });
    try {
      const info = await audioFixer.probe(source.url);
      if (!stillHere()) return;
      lastAudioCheck = {
        at: new Date().toISOString(),
        result: info.hls ? 'parça parça yayın (HLS), çevrilmez' : info.needsFix ? 'çevriliyor' : 'çevirmeye gerek yok',
        codec: info.stream ? info.stream.codec : null,
        audioTracks: info.audio.map((a) => a.codec),
        video: info.videoCodec,
      };
      if (!info.needsFix) {
        source.audio = { state: 'ok', codec: info.stream ? info.stream.codec : null };
      } else {
        // Önce eski (artık izlenmeyen) çeviriyi durdur ki bu video sırada beklemesin
        releaseAudioJobs(audioFixer.keyFor(source.url, info.stream));
        const job = audioFixer.ensureJob(source.url, info);
        source.audio = audioFixer.publicInfo(job);
        if (job.state !== 'ready') {
          systemMessage(
            room,
            `🔊 Bu videonun sesi (${info.stream.codec.toUpperCase()}) tarayıcılarda çalmıyor; sunucu sesi çeviriyor. ` +
              'Film hemen başlayabilir.'
          );
        }
      }
    } catch (err) {
      lastAudioCheck = { at: new Date().toISOString(), result: 'kontrol edilemedi', error: err.message, detail: err.detail || null };
      // Sunucu günlüğüne (Render → Logs) ayrıntı; link yazılmaz
      console.warn(`🔊 Ses kontrolü başarısız: ${err.message}${err.detail ? ` [${err.detail}]` : ''}`);
      if (!stillHere()) return;
      source.audio = { state: 'failed', error: err.message };
      systemMessage(room, `⚠️ Sunucu bu videonun sesini kontrol edemedi: ${err.message} Ses çıkmazsa sebebi bu olabilir.`);
    }
    if (source.audio.state === 'ok' || source.audio.state === 'failed') releaseAudioJobs();
    io.to(room.id).emit('audiofix', { sourceId: source.id, audio: source.audio });
  }

  function subtitleGuard(c) {
    if (!c) return 'Odada değilsin.';
    if (!os) return 'Otomatik altyazı kapalı: sunucuda OPENSUBTITLES_API_KEY tanımlı değil.';
    if (!c.room.canControl(c.user)) return 'Altyazıyı şu an sadece oda sahibi değiştirebilir.';
    if (!c.room.source) return 'Önce bir video seçin.';
    if (c.room.source.type === 'youtube') return 'YouTube videoları için oynatıcının kendi altyazısını (CC) kullanın.';
    return null;
  }

  function scheduleHostHandover(room, ms = opts.hostGraceMs) {
    clearTimeout(room.hostGraceTimer);
    room.hostGraceTimer = setTimeout(() => {
      room.hostGraceTimer = null;
      room.expectedHostHash = null;
      if (room.users.size === 0 || room.hasClient(room.hostClientId)) return;
      const next = room.users.values().next().value;
      room.hostClientId = next.clientId;
      broadcastMeta(room);
      systemMessage(room, `👑 ${next.name} artık oda sahibi.`);
    }, ms);
    room.hostGraceTimer.unref?.();
  }

  /** Odada yeni bir video açar. autoplay: herkes yüklenince kendiliğinden başlasın (oynatma listesi). */
  function playSource(room, source, { by, byId = null, clientId = null, autoplay = false, message }) {
    clearAutoPause(room);
    queue.cancelUpNext(room, false);
    room.source = source;
    room.hadSource = true;
    room.subtitle = null; // altyazı videoya özeldir
    room.setPlayback(false, 0);
    room.liveSharerClientId = source.type === 'live' ? clientId : null;
    room.expectedSharerHash = null;
    if (autoplay) {
      for (const u of room.users.values()) {
        u.status = 'loading';
        u.waitIgnoredUntil = 0;
      }
      beginWait(room, { forced: true });
    }
    broadcastMeta(room); // paylaşan (sharerId) kaynaktan önce bilinsin
    io.to(room.id).emit('source', { source, playback: room.playback, serverNow: Date.now(), by, byId });
    systemMessage(room, message);
    if (os && source.type !== 'youtube') autoFetchSubtitle(room, source);
    checkAudio(room, source);
  }

  /** WebRTC bağlantı mesajını odadaki bir kişiye aktar. */
  function relay(room, user, payload, event, allowed) {
    if (!payload || typeof payload.to !== 'string' || !payload.data || typeof payload.data !== 'object') return;
    if (!limit(user, event, 600, 10_000)) return;
    let size = 0;
    try {
      size = JSON.stringify(payload.data).length;
    } catch {
      return;
    }
    if (size > 64_000) return;
    for (const [sid, target] of room.users) {
      if (target.id !== payload.to) continue;
      if (target !== user && allowed(user, target)) io.to(sid).emit(event, { from: user.id, data: payload.data });
      return;
    }
  }

  /** Bir kişiyi odadan çıkar; soketi bağlı kalır, istemci giriş ekranına döner. */
  function removeUser(sid, reason) {
    const target = io.sockets.sockets.get(sid);
    if (!target) return;
    target.emit('kicked', reason);
    if (target.data.leave) target.data.leave();
  }

  /** Geri yüklenen odanın sahibini tanı; henüz dönmediyse bir süre bekle, sonra yetkiyi devret. */
  function restoreHost(room, hostHash) {
    if (!hostHash) return;
    const host = [...room.users.values()].find((u) => hashOf(room, u.clientId) === hostHash);
    if (host) {
      room.hostClientId = host.clientId;
      return;
    }
    room.hostClientId = null;
    room.expectedHostHash = hostHash;
    scheduleHostHandover(room, opts.hostGraceMs * 2);
  }

  const queue = createQueue({ io, opts, limit, playSource, systemMessage, hashOf });
  const voice = createVoice({ limit, broadcastMeta, relay });

  /** Yeni oda için yer aç: doluysa önce boş odalar silinir. */
  function canCreateRoom(ip) {
    if (!limiter.allow(`oda-ac:${ip}`, opts.roomsPerIp, 10 * 60_000)) return 'Kısa sürede çok fazla oda açıldı. Birkaç dakika sonra tekrar deneyin.';
    if (rooms.size < opts.maxRooms) return null;
    for (const r of rooms.values()) if (!r.users.size) deleteRoom(r);
    return rooms.size < opts.maxRooms ? null : 'Sunucu şu an dolu. Biraz sonra tekrar deneyin.';
  }

  function deleteRoom(room) {
    for (const t of [room.cleanupTimer, room.hostGraceTimer, room.metaTimer, room.liveGraceTimer]) clearTimeout(t);
    clearAutoPause(room);
    clearTimeout(room.metaTimer);
    queue.cancelUpNext(room, false);
    rooms.delete(room.id);
    releaseAudioJobs();
  }

  const socketsByIp = new Map();
  io.use((socket, next) => {
    const ip = clientIp(socket.handshake, opts.trustProxy);
    if ((socketsByIp.get(ip) || 0) >= opts.socketsPerIp) return next(new Error('Bu ağdan çok fazla bağlantı var.'));
    socket.data.ip = ip;
    return next();
  });

  io.on('connection', (socket) => {
    const ip = socket.data.ip;
    socketsByIp.set(ip, (socketsByIp.get(ip) || 0) + 1);
    socket.on('disconnect', () => {
      const n = (socketsByIp.get(ip) || 1) - 1;
      if (n) socketsByIp.set(ip, n);
      else socketsByIp.delete(ip);
    });

    /** Bu soketin bulunduğu oda ve kullanıcı (yoksa null). */
    function ctx() {
      const room = socket.data.roomId ? rooms.get(socket.data.roomId) : null;
      const user = room ? room.users.get(socket.id) : null;
      return user ? { room, user } : null;
    }

    function leave() {
      const c = ctx();
      socket.data.roomId = null;
      if (!c) return;
      const { room, user } = c;
      room.users.delete(socket.id);
      socket.leave(room.id);
      systemMessage(room, `${user.name} ayrıldı.`);
      evaluateWait(room);

      if (room.users.size === 0) {
        // Kimse kalmadıysa videoyu durdur; oda bir süre daha yaşasın (geri dönenler için).
        clearAutoPause(room);
        room.setPlayback(false, room.currentTime());
        queue.cancelUpNext(room, false);
        clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = null;
        clearTimeout(room.cleanupTimer);
        const worthKeeping = room.hadSource || room.queue.length || room.password;
        room.cleanupTimer = setTimeout(
          () => room.users.size === 0 && deleteRoom(room),
          worthKeeping ? opts.emptyRoomTtlMs : Math.min(opts.emptyRoomTtlMs, opts.unusedRoomTtlMs)
        );
        room.cleanupTimer.unref?.();
        return;
      }

      if (room.isHost(user) && !room.hasClient(user.clientId)) scheduleHostHandover(room);
      if (room.source && room.source.type === 'live' && user.clientId === room.liveSharerClientId && !room.sharer) {
        scheduleLivePause(room, user.name);
      }
      broadcastMeta(room);
    }

    socket.data.leave = leave;

    /** Odada ve kontrol yetkisi varsa { room, user }; yoksa cevabı verip null döner. */
    function guard(ack, denied) {
      const c = ctx();
      if (!c) ack({ error: 'Odada değilsin.' });
      else if (!c.room.canControl(c.user)) ack({ error: denied });
      else return c;
      return null;
    }

    // Saat senkronizasyonu (istemci, sunucu saatiyle arasındaki farkı ölçer)
    socket.on('time', (ack) => fn(ack)(Date.now()));

    /** Odadan çıkarılmış ya da şifreyi bilmeyen kişi giremez. */
    function refuseEntry(room, clientId, password) {
      const isHost = clientId === room.hostClientId;
      if (!isHost && (room.banned.clients.has(clientId) || room.banned.ips.has(ip))) {
        return { error: 'Oda sahibi seni bu odadan çıkardı.' };
      }
      if (!room.password || isHost || room.hasClient(clientId)) return null;
      if (!password) return { error: 'Bu oda şifreli.', needPassword: true };
      // Şifre denemesi: hem bu ağdan hem odanın toplamında sınırlı
      if (!limiter.allow(`sifre:${ip}`, 10, 60_000) || !limiter.allow(`sifre-oda:${room.id}`, 100, 60_000)) {
        return { error: 'Çok fazla şifre denendi. Bir dakika sonra tekrar deneyin.', needPassword: true };
      }
      return samePassword(password, room.password) ? null : { error: 'Şifre yanlış.', needPassword: true };
    }

    socket.on('join', (payload, ack) => {
      ack = fn(ack);
      const roomId = normalizeRoomId(payload && payload.roomId);
      if (!roomId) return ack({ error: 'Geçersiz oda kodu.' });
      if (!limiter.allow(`katil:${socket.id}`, 20, 60_000) || !limiter.allow(`katil-ip:${ip}`, 300, 60_000)) {
        return ack({ error: 'Çok sık denendi. Biraz bekleyip tekrar deneyin.' });
      }
      if (socket.data.roomId) leave();
      const clientId = cleanClientId(payload.clientId) || randomCode(16);
      const password = cleanText(payload.password, LIMITS.password);

      let room = rooms.get(roomId);
      const created = !room;
      if (room) {
        const refused = refuseEntry(room, clientId, password);
        if (refused) return ack(refused);
      } else {
        const error = canCreateRoom(ip);
        if (error) return ack({ error });
        room = new Room(roomId, { subtitleLang: defaultLang });
        rooms.set(roomId, room);
      }

      // Aynı tarayıcı sekmesinden eski bağlantı kaldıysa (yeniden bağlanma / sekme kopyası) onu çıkar.
      for (const [sid, u] of room.users) {
        if (u.clientId !== clientId) continue;
        room.users.delete(sid);
        const old = io.sockets.sockets.get(sid);
        if (old) {
          old.data.roomId = null;
          old.leave(roomId);
          old.emit('replaced');
        }
      }

      if (room.users.size >= LIMITS.usersPerRoom) return ack({ error: 'Oda dolu.' });

      clearTimeout(room.cleanupTimer);
      room.cleanupTimer = null;

      const user = { id: randomCode(10), clientId, ip, name: cleanName(payload.name), password, rateKey: socket.id, voice: null };
      room.users.set(socket.id, user);

      if (room.expectedHostHash && (hashOf(room, clientId) === room.expectedHostHash || !room.hostGraceTimer)) {
        // Geri yüklenen odanın gerçek sahibi döndü (ya da kimse kalmadığı için beklemenin anlamı yok)
        room.hostClientId = clientId;
        room.expectedHostHash = null;
      } else if (!room.expectedHostHash && (!room.hostClientId || (!room.hasClient(room.hostClientId) && !room.hostGraceTimer))) {
        room.hostClientId = clientId;
      }
      if (room.isHost(user) && room.hostGraceTimer) {
        clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = null;
      }

      socket.data.roomId = roomId;
      socket.join(roomId);
      ack({
        ok: true,
        bootId,
        restorable: !room.hadSource && !room.restored && Date.now() - room.createdAt < 120_000,
        created, // true ise oda bu katılımla oluştu (ör. sunucu yeniden başladı) -> istemci geri yükleyebilir
        you: { id: user.id, name: user.name },
        room: room.snapshot(),
        messages: room.messages,
        reactions: REACTIONS,
        password: room.password, // odadakiler görür: arkadaş davet ederken gerekir
        features: { opensubtitles: Boolean(os), rtc: { iceServers: ice.current() }, localAudioFix: vendor.localAudioFix },
        languages: LANGUAGES,
      });
      systemMessage(room, `${user.name} odaya katıldı.`);
      broadcastMeta(room);
    });

    socket.on('leave', (ack) => {
      leave();
      fn(ack)({ ok: true });
    });

    // ---- canlı paylaşım: WebRTC bağlantı mesajları (teklif/cevap/ICE) sadece yayıncı ile izleyiciler arasında aktarılır.
    // Video sunucudan geçmez.
    socket.on('rtc', (payload) => {
      const c = ctx();
      if (!c || !c.room.source || c.room.source.type !== 'live') return;
      const sharer = c.room.liveSharerClientId;
      relay(c.room, c.user, payload, 'rtc', (from, to) => from.clientId === sharer || to.clientId === sharer);
    });

    // Sayfayı yenileyen / sunucu yeniden başladıktan sonra dosyayı tekrar seçen yayıncı yayını sürdürür
    socket.on('live:claim', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!limit(user, 'ayar', 20, 10_000)) return ack({ error: 'Biraz yavaş 🙂' });
      const s = room.source;
      if (!s || s.type !== 'live' || !payload || payload.sourceId !== s.id) return ack({ error: 'Odada canlı paylaşım yok.' });
      const current = room.sharer;
      if (current && current.clientId !== user.clientId) return ack({ error: `Bu yayını ${current.name} paylaşıyor.` });
      const wasSharer = room.expectedSharerHash && hashOf(room, user.clientId) === room.expectedSharerHash;
      if (!current && !wasSharer && !room.canControl(user)) return ack({ error: 'Yayını şu an sadece oda sahibi sürdürebilir.' });
      if (!current) {
        room.liveSharerClientId = user.clientId;
        room.expectedSharerHash = null;
        systemMessage(room, `📡 ${user.name} canlı paylaşımı sürdürüyor.`);
        broadcastMeta(room);
      }
      ack({ ok: true });
    });

    socket.on('source', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!room.canControl(user)) return ack({ error: 'Videoyu sadece oda sahibi değiştirebilir.' });
      const source = cleanSource(payload);
      if (!source) return ack({ error: 'Geçersiz video kaynağı.' });

      if (!limit(user, 'source', 8, 30_000) || !limiter.allow(`video:${room.id}`, 20, 60_000)) {
        return ack({ error: 'Çok sık video değiştirildi. Birkaç saniye bekleyin.' });
      }

      playSource(room, source, {
        by: user.name,
        byId: user.id,
        clientId: user.clientId,
        message:
          source.type === 'live'
            ? `📡 ${user.name} canlı paylaşım başlattı: ${source.title} (video doğrudan paylaşan kişinin bilgisayarından geliyor)`
            : `🎬 ${user.name} yeni video açtı: ${source.title}`,
      });
      ack({ ok: true, source });
    });

    for (const action of ['play', 'pause', 'seek']) {
      socket.on(action, (payload, ack) => {
        ack = fn(ack);
        const c = ctx();
        if (!c) return ack({ error: 'Odada değilsin.' });
        const { room, user } = c;
        if (!room.source) return ack({ error: 'Önce bir video seçin.' });
        if (!room.canControl(user)) {
          // Yetkisiz kullanıcının oynatıcısını odanın durumuna geri döndür.
          socket.emit('playback', { playback: room.playback, serverNow: Date.now() });
          return ack({ error: 'Kontrol şu an sadece oda sahibinde.' });
        }
        const time = cleanTime(payload && payload.time);
        if (time === null) return ack({ error: 'Geçersiz zaman.' });
        if (!limit(user, 'oynatma', 60, 10_000)) {
          socket.emit('playback', { playback: room.playback, serverNow: Date.now() });
          return ack({ error: 'Biraz yavaş 🙂' });
        }
        if (action !== 'pause') queue.cancelUpNext(room); // geri sarıldı / tekrar oynatıldı: sıradakine geçme

        if (room.autoPause && action !== 'seek') {
          // Biri elle oynat/durdur dedi: beklemeyi bırak. "Oynat" dendiyse yavaş olanlar bir süre beklenmez.
          if (action === 'play') for (const u of waitingUsers(room)) u.waitIgnoredUntil = Date.now() + 60_000;
          clearAutoPause(room);
        }
        const playing = action === 'play' ? true : action === 'pause' ? false : room.playback.playing;
        room.setPlayback(playing, time);
        io.to(room.id).emit('playback', {
          playback: room.playback,
          serverNow: Date.now(),
          action,
          by: user.name,
          byId: user.id,
        });
        ack({ ok: true });
      });
    }

    socket.on('subtitle', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!room.canControl(user)) return ack({ error: 'Altyazıyı şu an sadece oda sahibi ekleyebilir.' });
      if (!room.source) return ack({ error: 'Önce bir video seçin.' });
      if (room.source.type === 'youtube') {
        return ack({ error: 'YouTube videolarına altyazı eklenemez; YouTube oynatıcısının kendi altyazısını (CC) kullanın.' });
      }
      const sub = cleanSubtitle(payload);
      if (sub.error) return ack({ error: sub.error });
      if (!limit(user, 'subtitle', 4, 10_000)) return ack({ error: 'Biraz yavaş 🙂' });

      setRoomSubtitle(room, sub, { by: user.name, byId: user.id });
      ack({ ok: true });
    });

    // Altyazı zamanlaması (kaydırma / FPS oranı): herkese uygulanır
    socket.on('subtitle:sync', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!room.canControl(user)) return ack({ error: 'Altyazı zamanlamasını şu an sadece oda sahibi ayarlayabilir.' });
      if (!room.subtitle || !payload || payload.subtitleId !== room.subtitle.id) {
        return ack({ error: 'Bu altyazı artık geçerli değil.' });
      }
      const sync = cleanSubtitleSync(payload);
      if (!sync) return ack({ error: 'Geçersiz zamanlama.' });
      if (!limit(user, 'subtitle:sync', 25, 10_000)) return ack({ error: 'Biraz yavaş 🙂' });
      room.subtitle.sync = sync;
      io.to(room.id).emit('subtitleSync', { subtitleId: room.subtitle.id, sync, by: user.name, byId: user.id });
      ack({ ok: true });
    });

    // OpenSubtitles'ta ara. query verilmezse çalan videonun adından (ve dosya hash'inden) aranır.
    socket.on('subs:search', async (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      const denied = subtitleGuard(c);
      if (denied) return ack({ error: denied });
      const { room, user } = c;
      if (!limit(user, 'subs:search', 10, 10_000)) return ack({ error: 'Biraz yavaş 🙂' });
      const source = room.source;
      const lang = normalizeLang(payload && payload.lang, room.subtitleLang);
      const custom = cleanText(payload && payload.query, 200);
      const params = custom ? { ...parseRelease(custom), lang } : searchParamsFor(source, lang);
      if (!params.query && !params.hash) {
        return ack({ error: "Videonun adından arama yapılamadı; film adını yazıp Ara'ya basın." });
      }
      try {
        const { results, ambiguous, mapped } = await searchSubtitles(params, source.title);
        let note = '';
        if (ambiguous) note = `Bu bölüm birden fazla sezonda var (${ambiguous.map((x) => `S${x}`).join(', ')}): doğru sezonu seçin.`;
        else if (mapped) note = `${params.episode}. bölüm, ${mapped.season}. sezonun ${mapped.episode}. bölümü olarak arandı.`;
        const shown = displayQuery(mapped ? { ...params, ...mapped } : params);
        ack({ ok: true, query: shown, lang, results: results.slice(0, 30), remaining: os.remaining, note });
      } catch (err) {
        ack({ error: err.message });
      }
    });

    // Arama sonucundan birini seçip herkese yükle
    socket.on('subs:pick', async (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      const denied = subtitleGuard(c);
      if (denied) return ack({ error: denied });
      const { room, user } = c;
      const fileId = Number(payload && payload.fileId);
      if (!Number.isSafeInteger(fileId) || fileId <= 0) return ack({ error: 'Geçersiz altyazı.' });
      if (!limit(user, 'subs:pick', 6, 20_000)) return ack({ error: 'Biraz yavaş 🙂' });
      const source = room.source;
      const lang = normalizeLang(payload.lang, room.subtitleLang);
      try {
        const sub = await downloadVtt({ fileId, release: cleanText(payload.label, 100) || `OpenSubtitles #${fileId}` }, lang);
        if (room.source !== source) return ack({ error: 'Bu sırada video değişti.' });
        setRoomSubtitle(room, sub, { by: user.name, byId: user.id, note: ' (OpenSubtitles)' });
        ack({ ok: true, remaining: os.remaining });
      } catch (err) {
        ack({ error: err.message });
      }
    });

    socket.on('subs:lang', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!limit(user, 'ayar', 20, 10_000)) return ack({ error: 'Biraz yavaş 🙂' });
      if (!room.canControl(user)) return ack({ error: 'Altyazı dilini şu an sadece oda sahibi değiştirebilir.' });
      const lang = normalizeLang(payload && payload.lang, null);
      if (!lang) return ack({ error: 'Desteklenmeyen dil.' });
      if (room.subtitleLang !== lang) {
        room.subtitleLang = lang;
        broadcastMeta(room);
        systemMessage(room, `🌐 ${user.name} altyazı dilini ${LANGUAGES[lang]} yaptı.`);
      }
      ack({ ok: true });
    });

    socket.on('chat', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      const text = cleanText(payload && payload.text, LIMITS.chat);
      if (!text) return ack({ error: 'Boş mesaj gönderilemez.' });
      if (!limit(user, 'chat', 6, 4000)) return ack({ error: 'Biraz yavaş 🙂' });
      const msg = room.addMessage({ id: randomCode(10), userId: user.id, name: user.name, text, ts: Date.now() });
      io.to(room.id).emit('chat', msg);
      ack({ ok: true });
    });

    socket.on('react', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const emoji = payload && payload.emoji;
      if (!REACTIONS.includes(emoji)) return ack({ error: 'Geçersiz tepki.' });
      if (!limit(c.user, 'react', 10, 4000)) return ack({ error: 'Biraz yavaş 🙂' });
      io.to(c.room.id).emit('react', { emoji, by: c.user.name, byId: c.user.id });
      ack({ ok: true });
    });

    // İstemcinin oynatıcı durumu: hazır / yükleniyor / takılıyor / dosya seçmedi / ...
    socket.on('status', (payload) => {
      const c = ctx();
      if (!c || !payload || !STATUSES.has(payload.status)) return;
      const { room, user } = c;
      if (payload.sourceId && (!room.source || payload.sourceId !== room.source.id)) return; // önceki videoya ait
      if (!limit(user, 'status', 30, 10_000)) return;
      const drift = Number.isFinite(payload.drift) ? Math.max(-3600, Math.min(3600, Math.round(payload.drift * 10) / 10)) : null;
      const noAudio = payload.noAudio === true;
      const changed = user.status !== payload.status || user.drift !== drift || user.noAudio !== noAudio;
      user.status = payload.status;
      user.drift = drift;
      user.noAudio = noAudio;
      if (changed) scheduleMeta(room);
      evaluateWait(room);
    });

    socket.on('waitmode', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!limit(user, 'ayar', 20, 10_000)) return ack({ error: 'Biraz yavaş 🙂' });
      if (!room.isHost(user)) return ack({ error: 'Bunu sadece oda sahibi değiştirebilir.' });
      const on = Boolean(payload && payload.on);
      if (room.waitForAll !== on) {
        room.waitForAll = on;
        if (!on && room.autoPause) resumeAfterWait(room);
        broadcastMeta(room);
        systemMessage(room, on ? '⏳ Biri yüklenirken oda otomatik bekleyecek.' : '⏩ Yüklenen beklenmeyecek.');
      }
      ack({ ok: true });
    });

    // Sunucu yeniden başladıysa (Render uyandı / yeni sürüm) odayı istemcideki son durumla geri kur
    socket.on('restore', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (room.hadSource || room.restored || Date.now() - room.createdAt > 120_000 || !payload || typeof payload !== 'object') {
        return ack({ error: 'Oda geri yüklenemez.', room: room.snapshot() });
      }
      if (!limiter.allow(`geri-yukle:${ip}`, 20, 60_000)) return ack({ error: 'Biraz yavaş 🙂', room: room.snapshot() });
      const source = payload.source ? cleanSource(payload.source) : null;
      if (payload.source && !source) return ack({ error: 'Geçersiz video kaynağı.', room: room.snapshot() });
      const keepId = (v) => (typeof v === 'string' && /^[a-z0-9]{8}$/.test(v) ? v : null);
      room.restored = true;
      room.controlMode = payload.controlMode === 'host' ? 'host' : 'everyone';
      room.waitForAll = payload.waitForAll !== false;
      room.password = cleanText(payload.password, LIMITS.password);
      room.queue = cleanQueue(payload.queue, cleanName);
      room.messages = [...cleanMessages(payload.messages), ...room.messages].slice(-LIMITS.messages);
      room.subtitleLang = normalizeLang(payload.subtitleLang, room.subtitleLang);
      restoreHost(room, cleanHash(payload.hostHash));
      if (source) {
        source.id = keepId(payload.source.id) || source.id; // aynı kimlik: oynatıcılar yeniden yüklenmez
        const pb = payload.playback || {};
        room.source = source;
        room.hadSource = true;
        room.setPlayback(pb.playing === true, cleanTime(pb.time) ?? 0);
        const s = payload.subtitle;
        const sub = s && source.type !== 'youtube' ? cleanSubtitle(s) : null;
        if (sub && !sub.error) {
          room.subtitle = {
            id: keepId(s.id) || randomCode(8),
            sourceId: source.id,
            label: sub.label,
            vtt: sub.vtt,
            by: cleanText(s.by, 40) || user.name,
            auto: s.auto === true,
            sync: cleanSubtitleSync(s.sync) || { offset: 0, ratio: 1, anchor: null },
          };
        }
        if (source.type === 'live') {
          // Yayıncı, dosyası olan sekme "live:claim" ile kendini bildirir; dönmezse oda boşa akmasın
          room.liveSharerClientId = null;
          room.expectedSharerHash = cleanHash(payload.sharerHash);
          scheduleLivePause(room, 'Yayıncı', opts.liveGraceMs * 3);
        }
        checkAudio(room, source);
      }
      systemMessage(room, `♻️ Sunucu yeniden başlamıştı; oda ${user.name} sayesinde kaldığı yerden geri yüklendi.`);
      const restored = { ...room.snapshot(), messages: room.messages, password: room.password };
      // Şifre geri gelmeden önce girmiş ve şifreyi bilmeyenler çıkarılır
      for (const [sid, u] of room.users) {
        if (u === user || !room.password || room.isHost(u) || (u.password && samePassword(u.password, room.password))) continue;
        removeUser(sid, { error: 'Bu oda şifreli.', needPassword: true });
      }
      socket.to(room.id).emit('restored', restored);
      broadcastMeta(room);
      ack({ ok: true, room: room.snapshot(), messages: room.messages, password: room.password });
    });

    // Oda sahibi birini odadan çıkarır (aynı sekmeyle ve ağla geri giremez)
    socket.on('kick', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!room.isHost(user)) return ack({ error: 'Bunu sadece oda sahibi yapabilir.' });
      const target = room.findUserByPublicId(payload && payload.userId);
      if (!target || target === user) return ack({ error: 'Kullanıcı bulunamadı.' });
      room.banned.clients.add(target.clientId);
      // Aynı evden bağlanan başka biri varsa ağı engelleme (o da giremez olurdu)
      if (![...room.users.values()].some((u) => u !== target && u.ip === target.ip)) room.banned.ips.add(target.ip);
      for (const [sid, u] of room.users) if (u === target) removeUser(sid, { error: 'Oda sahibi seni bu odadan çıkardı.' });
      systemMessage(room, `🚪 ${target.name} oda sahibi tarafından çıkarıldı.`);
      ack({ ok: true });
    });

    socket.on('password', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!room.isHost(user)) return ack({ error: 'Bunu sadece oda sahibi yapabilir.' });
      if (!limit(user, 'password', 10, 60_000)) return ack({ error: 'Biraz yavaş 🙂' });
      const next = cleanText(payload && payload.password, LIMITS.password);
      if (next !== room.password) {
        room.password = next;
        io.to(room.id).emit('password', { password: next }); // odadakiler bilsin ki davet edebilsin
        systemMessage(room, next ? `🔐 ${user.name} odaya şifre koydu. Yeni girenlere sorulur.` : `🔓 ${user.name} oda şifresini kaldırdı.`);
        broadcastMeta(room);
      }
      ack({ ok: true });
    });

    queue.register(socket, guard, fn);
    voice.register(socket, ctx, fn);

    socket.on('mode', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!limit(user, 'ayar', 20, 10_000)) return ack({ error: 'Biraz yavaş 🙂' });
      if (!room.isHost(user)) return ack({ error: 'Bunu sadece oda sahibi değiştirebilir.' });
      const mode = payload && payload.mode;
      if (mode !== 'everyone' && mode !== 'host') return ack({ error: 'Geçersiz mod.' });
      if (room.controlMode !== mode) {
        room.controlMode = mode;
        broadcastMeta(room);
        systemMessage(
          room,
          mode === 'host' ? `🔒 Kontrol artık sadece ${user.name} (oda sahibi) üzerinde.` : '🔓 Artık herkes kontrol edebilir.'
        );
      }
      ack({ ok: true });
    });

    socket.on('transfer', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!limit(user, 'ayar', 20, 10_000)) return ack({ error: 'Biraz yavaş 🙂' });
      if (!room.isHost(user)) return ack({ error: 'Bunu sadece oda sahibi yapabilir.' });
      const target = room.findUserByPublicId(payload && payload.userId);
      if (!target) return ack({ error: 'Kullanıcı bulunamadı.' });
      room.hostClientId = target.clientId;
      broadcastMeta(room);
      systemMessage(room, `👑 ${target.name} artık oda sahibi.`);
      ack({ ok: true });
    });

    socket.on('disconnect', leave);
  });

  return {
    app,
    server,
    io,
    rooms,
    opensubtitles: os,
    audioFixer,
    ready: audioFixCheck, // ffmpeg kontrolü bitince çözülür
    listen(port, host) {
      return new Promise((resolve) => server.listen(port, host, () => resolve(server.address())));
    },
    close() {
      if (audioFixer) audioFixer.shutdown();
      ice.close();
      limiter.close();
      vendor.close();
      for (const r of [...rooms.values()]) deleteRoom(r);
      return new Promise((resolve) => io.close(() => resolve()));
    },
  };
}

module.exports = { createApp };
