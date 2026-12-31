'use strict';

const crypto = require('node:crypto');

const LIMITS = Object.freeze({
  name: 24,
  chat: 500,
  title: 200,
  url: 2048,
  messages: 100, // odada saklanan son mesaj sayısı
  usersPerRoom: 50,
  maxSeconds: 7 * 24 * 3600,
  subtitleBytes: 900 * 1024, // 2-3 saatlik bir filmin altyazısı genelde 50-200 KB
  subtitleLabel: 100,
  password: 64,
});

/** İstemcinin bildirdiği oynatıcı durumu (izleyenler listesinde gösterilir). */
const STATUSES = new Set(['idle', 'loading', 'buffering', 'ready', 'needs-file', 'blocked', 'error']);

const REACTIONS = Object.freeze(['😂', '😱', '❤️', '👏', '🔥', '😢', '👀', '🍿']);

const ROOM_ID_RE = /^[a-z0-9]{4,32}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function randomCode(len = 6) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

function normalizeRoomId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim().toLowerCase();
  return ROOM_ID_RE.test(id) ? id : null;
}

function cleanClientId(value) {
  return typeof value === 'string' && CLIENT_ID_RE.test(value) ? value : null;
}

/** Kontrol karakterlerini atar, boşlukları sadeleştirir, uzunluğu sınırlar. */
function cleanText(value, max) {
  if (typeof value !== 'string') return null;
  const text = value
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
    .slice(0, max);
  return text || null;
}

function cleanName(value) {
  const name = cleanText(typeof value === 'string' ? value.replace(/\s+/g, ' ') : value, LIMITS.name);
  return name || 'Misafir';
}

function cleanTime(value) {
  const t = Number(value);
  if (!Number.isFinite(t) || t < 0) return null;
  return Math.min(t, LIMITS.maxSeconds);
}

function titleFromUrl(u) {
  const last = u.pathname.split('/').filter(Boolean).pop();
  if (!last) return u.hostname;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/**
 * İstemciden gelen video kaynağını doğrular.
 *  - youtube: { type, videoId }
 *  - url:     { type, url }      (http/https doğrudan video veya .m3u8)
 *  - file:    { type, title, size } (herkes kendi kopyasını seçer, sadece zaman senkronize edilir)
 */
function cleanSource(src) {
  if (!src || typeof src !== 'object') return null;
  const title = cleanText(src.title, LIMITS.title);
  const id = randomCode(8);

  switch (src.type) {
    case 'youtube': {
      if (typeof src.videoId !== 'string' || !YT_ID_RE.test(src.videoId)) return null;
      return { id, type: 'youtube', videoId: src.videoId, title: title || 'YouTube videosu' };
    }
    case 'url': {
      if (typeof src.url !== 'string' || src.url.length > LIMITS.url) return null;
      let u;
      try {
        u = new URL(src.url);
      } catch {
        return null;
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return { id, type: 'url', url: u.href, title: (title || titleFromUrl(u)).slice(0, LIMITS.title) };
    }
    case 'file': {
      if (!title) return null;
      const size = Number.isSafeInteger(src.size) && src.size >= 0 ? src.size : null;
      // OpenSubtitles dosya hash'i (16 hex): altyazıyı birebir aynı sürüm için bulmaya yarar
      const hash = typeof src.hash === 'string' && /^[0-9a-f]{16}$/.test(src.hash) ? src.hash : null;
      return { id, type: 'file', title, size, hash };
    }
    case 'live': {
      // Canlı paylaşım: video paylaşanın tarayıcısından izleyicilere doğrudan (WebRTC) gider; sunucudan geçmez
      if (!title) return null;
      const size = Number.isSafeInteger(src.size) && src.size >= 0 ? src.size : null;
      const hash = typeof src.hash === 'string' && /^[0-9a-f]{16}$/.test(src.hash) ? src.hash : null;
      const d = Number(src.duration);
      const duration = Number.isFinite(d) && d > 0 && d <= LIMITS.maxSeconds ? Math.round(d * 1000) / 1000 : null;
      return { id, type: 'live', title, size, hash, duration };
    }
    default:
      return null;
  }
}

/**
 * Paylaşılan altyazı. İstemci SRT'yi WebVTT'ye çevirip (karakter kodlamasını da çözerek) gönderir.
 * Tarayıcının WebVTT ayrıştırıcısı HTML/betik çalıştırmaz; burada sadece biçim ve boyut kontrol edilir.
 */
function cleanSubtitle(payload) {
  if (!payload || typeof payload !== 'object' || typeof payload.vtt !== 'string') return { error: 'Geçersiz altyazı.' };
  const vtt = payload.vtt.replace(/^\uFEFF/, '').replace(/\u0000/g, '');
  if (!/^WEBVTT/.test(vtt)) return { error: 'Altyazı WebVTT biçiminde değil.' };
  if (Buffer.byteLength(vtt, 'utf8') > LIMITS.subtitleBytes) return { error: 'Altyazı dosyası çok büyük.' };
  if (!/-->/.test(vtt)) return { error: 'Altyazı dosyasında hiç satır bulunamadı.' };
  return { vtt, label: cleanText(payload.label, LIMITS.subtitleLabel) || 'Altyazı' };
}

/**
 * Altyazı zamanlaması: video_zamanı = altyazı_zamanı * ratio + offset.
 * anchor: son "bu replik şu an söyleniyor" eşlemesi (FPS farkını iki noktadan bulmak için).
 */
function cleanSubtitleSync(p) {
  if (!p || typeof p !== 'object') return null;
  const offset = Number(p.offset);
  const ratio = p.ratio == null ? 1 : Number(p.ratio);
  if (!Number.isFinite(offset) || Math.abs(offset) > 3600) return null;
  if (!Number.isFinite(ratio) || ratio < 0.9 || ratio > 1.1) return null;
  let anchor = null;
  if (p.anchor && typeof p.anchor === 'object') {
    const video = Number(p.anchor.video);
    const cue = Number(p.anchor.cue);
    const ok = (n) => Number.isFinite(n) && n >= 0 && n <= LIMITS.maxSeconds;
    if (ok(video) && ok(cue)) anchor = { video: Math.round(video * 1000) / 1000, cue: Math.round(cue * 1000) / 1000 };
  }
  return { offset: Math.round(offset * 1000) / 1000, ratio: Math.round(ratio * 1e7) / 1e7, anchor };
}

/** Sekme kimliğinin odaya özel özeti: sahipliği, kimliği açıklamadan kanıtlamaya yarar. */
function clientHash(roomId, clientId) {
  return crypto.createHash('sha256').update(`${roomId}:${clientId}`).digest('hex').slice(0, 32);
}

function cleanHash(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value) ? value : null;
}

/** Geri yüklemede istemciden gelen sohbet geçmişi. */
function cleanMessages(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const m of list.slice(-LIMITS.messages)) {
    const text = m && cleanText(m.text, LIMITS.chat);
    const ts = Number(m && m.ts);
    if (!text || !Number.isFinite(ts)) continue;
    const msg = { id: randomCode(10), text, ts: Math.min(Math.max(0, ts), Date.now()) };
    if (m.system === true) out.push({ ...msg, system: true });
    else out.push({ ...msg, userId: cleanText(m.userId, 16) || '', name: cleanName(m.name) });
  }
  return out;
}

class Room {
  constructor(id, { subtitleLang = 'tr' } = {}) {
    this.id = id;
    this.subtitleLang = subtitleLang; // otomatik/aranan altyazı dili
    /** socketId -> { id, clientId, ip, name, status, voice, ... } */
    this.users = new Map();
    this.hostClientId = null;
    this.controlMode = 'everyone'; // 'everyone' | 'host'
    this.source = null;
    /** { id, sourceId, label, vtt, by } — sadece mevcut video için geçerli */
    this.subtitle = null;
    this.playback = { playing: false, time: 0, updatedAt: Date.now() };
    this.messages = [];
    this.hostGraceTimer = null;
    this.cleanupTimer = null;
    this.createdAt = Date.now();
    this.hadSource = false; // sunucu yeniden başladıktan sonra "geri yükleme" sadece hiç video açılmamış odaya yapılır
    this.waitForAll = true; // biri yüklenirken (buffering) odayı otomatik durdur
    this.autoPause = null; // { since, timer } — bekleme yüzünden durdurulduysa
    this.queue = []; // sıradaki videolar: { id, source, by, ownerHash }
    this.upNext = null; // { timer } — video bitti, sıradaki geri sayımda
    this.password = null; // odaya girmek için (sadece bellekte; odadakiler görür ki davet edebilsinler)
    /** Odadan çıkarılanlar (sekme kimliği ve IP) */
    this.banned = { clients: new Set(), ips: new Set() };
    this.restored = false; // sunucu yeniden başladıktan sonra geri yüklendi
    this.expectedHostHash = null; // geri yüklenen odanın sahibi: bu kişi dönünce yetki ona verilir
    this.expectedSharerHash = null; // geri yüklenen canlı paylaşımın yayıncısı
    this.liveSharerClientId = null; // canlı paylaşımda videoyu yayınlayan sekme (gizli; dışarıya sadece kullanıcı kimliği)
  }

  /** Canlı paylaşımı yayınlayan kullanıcı (odada değilse null). */
  get sharer() {
    if (!this.source || this.source.type !== 'live' || !this.liveSharerClientId) return null;
    for (const u of this.users.values()) if (u.clientId === this.liveSharerClientId) return u;
    return null;
  }

  /** Sunucu saatine göre videonun şu an olması gereken konumu (saniye). */
  currentTime(at = Date.now()) {
    const pb = this.playback;
    if (!pb.playing) return pb.time;
    return Math.min(pb.time + Math.max(0, at - pb.updatedAt) / 1000, LIMITS.maxSeconds);
  }

  setPlayback(playing, time) {
    this.playback = { playing: Boolean(playing), time, updatedAt: Date.now() };
  }

  hasClient(clientId) {
    for (const u of this.users.values()) if (u.clientId === clientId) return true;
    return false;
  }

  get host() {
    for (const u of this.users.values()) if (u.clientId === this.hostClientId) return u;
    return null;
  }

  isHost(user) {
    return user.clientId === this.hostClientId;
  }

  canControl(user) {
    return this.controlMode === 'everyone' || this.isHost(user);
  }

  findUserByPublicId(id) {
    for (const u of this.users.values()) if (u.id === id) return u;
    return null;
  }

  publicUsers() {
    const seen = new Set();
    const list = [];
    for (const u of this.users.values()) {
      if (seen.has(u.id)) continue;
      seen.add(u.id);
      list.push({
        id: u.id,
        name: u.name,
        isHost: this.isHost(u),
        status: u.status || 'idle',
        drift: u.drift ?? null,
        noAudio: Boolean(u.noAudio),
        voice: u.voice ? (u.voice.muted ? 'muted' : 'on') : null,
      });
    }
    return list;
  }

  meta() {
    return {
      id: this.id,
      controlMode: this.controlMode,
      subtitleLang: this.subtitleLang,
      waitForAll: this.waitForAll,
      autoPaused: Boolean(this.autoPause),
      hostId: this.host ? this.host.id : null,
      sharerId: this.sharer ? this.sharer.id : null,
      // Sunucu yeniden başlarsa istemciler bunları geri gönderir; gizli sekme kimliği bunlardan bulunamaz
      hostHash: this.expectedHostHash || (this.hostClientId ? clientHash(this.id, this.hostClientId) : null),
      sharerHash: this.liveSharerClientId ? clientHash(this.id, this.liveSharerClientId) : null,
      hasPassword: Boolean(this.password),
      users: this.publicUsers(),
    };
  }

  snapshot() {
    return {
      ...this.meta(),
      source: this.source,
      subtitle: this.subtitle,
      playback: this.playback,
      queue: this.queue,
      serverNow: Date.now(),
    };
  }

  addMessage(msg) {
    this.messages.push(msg);
    if (this.messages.length > LIMITS.messages) this.messages.splice(0, this.messages.length - LIMITS.messages);
    return msg;
  }
}

module.exports = {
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
};
