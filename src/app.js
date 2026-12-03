'use strict';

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
  allowRate,
} = require('./rooms');
const { OpenSubtitlesClient } = require('./opensubtitles');
const { createAudioFixer } = require('./audiofix');
const { LANGUAGES, normalizeLang, decodeSubtitle, toVtt, parseRelease, releaseHasEpisode, isUsefulQuery, rankResults } = require('./subtitles');
const { AniListClient } = require('./anilist');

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
 * @param {object[]} [options.iceServers]   Canlı paylaşım için STUN/TURN sunucuları (RTCIceServer listesi).
 * @param {number} [options.liveGraceMs]    Canlı paylaşımda yayıncı ayrılınca oda durdurulmadan önce beklenecek süre.
 */
function createApp(options = {}) {
  const opts = {
    hostGraceMs: 15_000,
    maxWaitMs: 20_000, // "yavaş olanı bekle": en fazla bu kadar beklenir, sonra onsuz devam edilir
    liveGraceMs: 8_000, // canlı paylaşımda yayıncı ayrılırsa bu kadar beklenip (sayfa yenileme) oda durdurulur
    emptyRoomTtlMs: 30 * 60_000,
    ...options,
  };
  const subOpts = opts.subtitles || {};
  // Canlı paylaşımda tarayıcıların birbirini bulması için (STUN; zorlu ağlar için TURN eklenebilir)
  const iceServers = Array.isArray(opts.iceServers)
    ? opts.iceServers
    : [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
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
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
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
      // Canlı paylaşım: kaç STUN adresi var, TURN tanımlı mı (adres ve şifre gösterilmez)
      liveShare: {
        stun: iceServers.flatMap((x) => [].concat(x.urls || [])).filter((u) => /^stuns?:/.test(u)).length,
        turn: iceServers.some((x) => [].concat(x.urls || []).some((u) => /^turns?:/.test(u))),
      },
    });
  });
  app.use(express.static(PUBLIC_DIR));
  // Parça parça yayın oynatıcısı (hls.js): dış bir siteye bağlı kalmamak için kendi sunucumuzdan
  app.get('/vendor/hls.min.js', (req, res) => res.sendFile(require.resolve('hls.js/dist/hls.min.js')));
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

  const noop = () => {};
  const fn = (ack) => (typeof ack === 'function' ? ack : noop);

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

  /** Biri yükleniyorsa odayı durdurur, herkes hazır olunca devam ettirir. */
  function evaluateWait(room) {
    if (!room.source) return clearAutoPause(room);
    const waiting = room.waitForAll ? waitingUsers(room) : [];
    if (!room.autoPause) {
      if (!room.playback.playing || !waiting.length) return;
      room.setPlayback(false, room.currentTime());
      room.autoPause = { since: Date.now() };
      room.autoPause.timer = setTimeout(() => {
        // Çok uzun sürdü: bekleneni bir süre yok sayıp devam et
        if (!room.autoPause) return;
        const slow = waitingUsers(room);
        for (const u of slow) u.waitIgnoredUntil = Date.now() + 60_000;
        resumeAfterWait(room, { gaveUp: namesOf(slow) });
      }, opts.maxWaitMs);
      room.autoPause.timer.unref?.();
      emitPlayback(room, 'autopause', { by: namesOf(waiting) });
      scheduleMeta(room);
      return;
    }
    if (!waiting.length) resumeAfterWait(room);
  }

  /** Canlı paylaşımda yayıncı ayrıldı: kısa süre içinde dönmezse (sayfa yenileme değilse) videoyu durdur. */
  function scheduleLivePause(room, name) {
    clearTimeout(room.liveGraceTimer);
    room.liveGraceTimer = setTimeout(() => {
      room.liveGraceTimer = null;
      if (!room.source || room.source.type !== 'live' || room.sharer || !room.playback.playing) return;
      clearAutoPause(room);
      room.setPlayback(false, room.currentTime());
      emitPlayback(room, 'livepause', { by: name });
      systemMessage(room, `📡 ${name} ayrıldığı için yayın durduruldu. Geri gelip dosyasını tekrar seçince devam edebilirsiniz.`);
    }, opts.liveGraceMs);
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

  /** Aramayı dener; sonuç çıkmazsa daha gevşek aramalarla tekrar dener. Sonuçlar uygunluğa göre sıralı döner. */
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

  async function downloadVtt(result, lang) {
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

  /** Link açılınca: ses tarayıcıda çalmayacak bir biçimdeyse (AC3/E-AC3/DTS…) sunucuda çevirmeye başla. */
  /** Teşhis için son ses kontrolünün sonucu (/healthz'te görünür; link içermez). */
  let lastAudioCheck = null;

  /** Hiçbir odanın açık videosuna ait olmayan yarım çevirileri durdur. */
  function releaseAudioJobs(extraKey) {
    if (!audioFixer) return;
    const keep = new Set(extraKey ? [extraKey] : []);
    for (const r of rooms.values()) if (r.source && r.source.audio && r.source.audio.key) keep.add(r.source.audio.key);
    audioFixer.release(keep);
  }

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

  function scheduleHostHandover(room) {
    clearTimeout(room.hostGraceTimer);
    room.hostGraceTimer = setTimeout(() => {
      room.hostGraceTimer = null;
      if (room.users.size === 0 || room.hasClient(room.hostClientId)) return;
      const next = room.users.values().next().value;
      room.hostClientId = next.clientId;
      broadcastMeta(room);
      systemMessage(room, `👑 ${next.name} artık oda sahibi.`);
    }, opts.hostGraceMs);
    room.hostGraceTimer.unref?.();
  }

  io.on('connection', (socket) => {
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
        clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = null;
        clearTimeout(room.cleanupTimer);
        room.cleanupTimer = setTimeout(() => {
          if (room.users.size === 0) {
            rooms.delete(room.id);
            releaseAudioJobs();
          }
        }, opts.emptyRoomTtlMs);
        room.cleanupTimer.unref?.();
        return;
      }

      if (room.isHost(user) && !room.hasClient(user.clientId)) scheduleHostHandover(room);
      if (room.source && room.source.type === 'live' && user.clientId === room.liveSharerClientId && !room.sharer) {
        scheduleLivePause(room, user.name);
      }
      broadcastMeta(room);
    }

    // Saat senkronizasyonu (istemci, sunucu saatiyle arasındaki farkı ölçer)
    socket.on('time', (ack) => fn(ack)(Date.now()));

    socket.on('join', (payload, ack) => {
      ack = fn(ack);
      const roomId = normalizeRoomId(payload && payload.roomId);
      if (!roomId) return ack({ error: 'Geçersiz oda kodu.' });
      if (socket.data.roomId) leave();

      let room = rooms.get(roomId);
      const created = !room;
      if (!room) {
        room = new Room(roomId, { subtitleLang: defaultLang });
        rooms.set(roomId, room);
      }
      const clientId = cleanClientId(payload.clientId) || randomCode(16);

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

      const user = { id: randomCode(10), clientId, name: cleanName(payload.name), rate: {} };
      room.users.set(socket.id, user);

      if (!room.hostClientId || (!room.hasClient(room.hostClientId) && !room.hostGraceTimer)) {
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
        created, // true ise oda bu katılımla oluştu (ör. sunucu yeniden başladı) -> istemci geri yükleyebilir
        you: { id: user.id, name: user.name },
        room: room.snapshot(),
        messages: room.messages,
        reactions: REACTIONS,
        features: { opensubtitles: Boolean(os), rtc: { iceServers } },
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
      if (!c) return;
      const { room, user } = c;
      if (!room.source || room.source.type !== 'live') return;
      if (!payload || typeof payload.to !== 'string' || !payload.data || typeof payload.data !== 'object') return;
      if (!allowRate(user, 'rtc', 600, 10_000)) return;
      let size = 0;
      try {
        size = JSON.stringify(payload.data).length;
      } catch {
        return;
      }
      if (size > 64_000) return;
      let targetSid = null;
      let target = null;
      for (const [sid, u] of room.users) {
        if (u.id === payload.to) {
          targetSid = sid;
          target = u;
          break;
        }
      }
      if (!target || target === user) return;
      const sharer = room.liveSharerClientId;
      if (user.clientId !== sharer && target.clientId !== sharer) return;
      io.to(targetSid).emit('rtc', { from: user.id, data: payload.data });
    });

    // Sayfayı yenileyen / sunucu yeniden başladıktan sonra dosyayı tekrar seçen yayıncı yayını sürdürür
    socket.on('live:claim', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      const s = room.source;
      if (!s || s.type !== 'live' || !payload || payload.sourceId !== s.id) return ack({ error: 'Odada canlı paylaşım yok.' });
      const current = room.sharer;
      if (current && current.clientId !== user.clientId) return ack({ error: `Bu yayını ${current.name} paylaşıyor.` });
      if (!current && !room.canControl(user)) return ack({ error: 'Yayını şu an sadece oda sahibi sürdürebilir.' });
      if (!current) {
        room.liveSharerClientId = user.clientId;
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

      clearAutoPause(room);
      room.source = source;
      room.hadSource = true;
      room.subtitle = null; // altyazı videoya özeldir
      room.setPlayback(false, 0);
      room.liveSharerClientId = source.type === 'live' ? user.clientId : null;
      broadcastMeta(room); // paylaşan (sharerId) kaynaktan önce bilinsin
      io.to(room.id).emit('source', {
        source,
        playback: room.playback,
        serverNow: Date.now(),
        by: user.name,
        byId: user.id,
      });
      systemMessage(
        room,
        source.type === 'live'
          ? `📡 ${user.name} canlı paylaşım başlattı: ${source.title} (video ${user.name}'in bilgisayarından herkese gidiyor)`
          : `🎬 ${user.name} yeni video açtı: ${source.title}`
      );
      ack({ ok: true, source });
      if (os && source.type !== 'youtube') autoFetchSubtitle(room, source);
      checkAudio(room, source);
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
      if (!allowRate(user, 'subtitle', 4, 10_000)) return ack({ error: 'Biraz yavaş 🙂' });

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
      if (!allowRate(user, 'subtitle:sync', 25, 10_000)) return ack({ error: 'Biraz yavaş 🙂' });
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
      if (!allowRate(user, 'subs:search', 10, 10_000)) return ack({ error: 'Biraz yavaş 🙂' });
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
      if (!allowRate(user, 'subs:pick', 6, 20_000)) return ack({ error: 'Biraz yavaş 🙂' });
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
      if (!allowRate(user, 'chat', 6, 4000)) return ack({ error: 'Biraz yavaş 🙂' });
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
      if (!allowRate(c.user, 'react', 10, 4000)) return ack({ error: 'Biraz yavaş 🙂' });
      io.to(c.room.id).emit('react', { emoji, by: c.user.name, byId: c.user.id });
      ack({ ok: true });
    });

    // İstemcinin oynatıcı durumu: hazır / yükleniyor / takılıyor / dosya seçmedi / ...
    socket.on('status', (payload) => {
      const c = ctx();
      if (!c || !payload || !STATUSES.has(payload.status)) return;
      const { room, user } = c;
      if (!allowRate(user, 'status', 30, 10_000)) return;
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
      if (room.hadSource || Date.now() - room.createdAt > 120_000 || !payload || !payload.source) {
        return ack({ error: 'Oda geri yüklenemez.', room: room.snapshot() });
      }
      const source = cleanSource(payload.source);
      if (!source) return ack({ error: 'Geçersiz video kaynağı.', room: room.snapshot() });
      const keepId = (v) => (typeof v === 'string' && /^[a-z0-9]{8}$/.test(v) ? v : null);
      source.id = keepId(payload.source.id) || source.id; // aynı kimlik: oynatıcılar yeniden yüklenmez
      const pb = payload.playback || {};
      room.liveSharerClientId = null; // canlı paylaşımda yayıncı, dosyası olan sekme "live:claim" ile kendini bildirir
      room.source = source;
      room.hadSource = true;
      room.setPlayback(pb.playing === true, cleanTime(pb.time) ?? 0);
      room.subtitleLang = normalizeLang(payload.subtitleLang, room.subtitleLang);
      const s = payload.subtitle;
      if (s && source.type !== 'youtube') {
        const sub = cleanSubtitle(s);
        if (!sub.error) {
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
      }
      const snapshot = room.snapshot();
      socket.to(room.id).emit('restored', snapshot);
      checkAudio(room, source);
      systemMessage(room, `♻️ Sunucu yeniden başlamıştı; oda ${user.name} sayesinde kaldığı yerden geri yüklendi.`);
      ack({ ok: true, room: snapshot });
    });

    socket.on('mode', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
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
      for (const r of rooms.values()) {
        clearTimeout(r.hostGraceTimer);
        clearTimeout(r.cleanupTimer);
        clearTimeout(r.metaTimer);
        if (r.autoPause) clearTimeout(r.autoPause.timer);
        clearTimeout(r.liveGraceTimer);
      }
      return new Promise((resolve) => io.close(() => resolve()));
    },
  };
}

module.exports = { createApp };
