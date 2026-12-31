'use strict';

const crypto = require('node:crypto');

const DEFAULT_STUN = ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'];
const CLOUDFLARE_API = 'https://rtc.live.cloudflare.com/v1/turn/keys';
const HOUR = 3600;

const split = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);
const urlsOf = (server) => [].concat((server && server.urls) || []).map(String);

/**
 * Canlı paylaşım ve sesli sohbet için STUN/TURN sunucuları.
 * Kalıcı TURN şifresi kimseye gönderilmez: mümkünse kısa ömürlü bilgi üretilir.
 *
 * @param {object} [o]
 * @param {object[]} [o.servers]     Sabit RTCIceServer listesi (verilmezse Google + Cloudflare STUN)
 * @param {{urls: string[], secret: string, ttlSec?: number}} [o.turnSecret]  coturn "use-auth-secret" (REST) yöntemi
 * @param {{keyId: string, apiToken: string, ttlSec?: number, apiUrl?: string}} [o.cloudflare]  Cloudflare Realtime TURN
 */
class IceProvider {
  constructor({ servers, turnSecret, cloudflare, fetch: fetchFn = fetch } = {}) {
    this.servers = Array.isArray(servers) ? servers : [{ urls: DEFAULT_STUN }];
    this.turnSecret = turnSecret || null;
    this.cloudflare = cloudflare || null;
    this.fetch = fetchFn;
    this.dynamic = [];
    this.lastError = null;
    this.timer = null;
    this.closed = false;
    this.ready = this.cloudflare ? this._refresh() : Promise.resolve();
  }

  /** Odaya katılan kişiye verilecek liste. */
  current(now = Date.now()) {
    const list = [...this.servers];
    if (this.turnSecret) {
      const { urls, secret, ttlSec = 12 * HOUR } = this.turnSecret;
      const username = `${Math.floor(now / 1000) + ttlSec}:watchparty`;
      list.push({ urls, username, credential: crypto.createHmac('sha1', secret).update(username).digest('base64') });
    }
    return [...list, ...this.dynamic];
  }

  async _refresh() {
    const { keyId, apiToken, ttlSec = 24 * HOUR, apiUrl = CLOUDFLARE_API } = this.cloudflare;
    let nextMs = (ttlSec * 1000) / 2; // süresi dolmadan çok önce yenile
    try {
      const res = await this.fetch(`${apiUrl}/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: ttlSec }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const servers = []
        .concat((data && data.iceServers) || [])
        // 53 numaralı port tarayıcılarda engellidir, bağlantıyı boşuna yavaşlatır
        .map((s) => ({ ...s, urls: urlsOf(s).filter((u) => !/:53(\?|$)/.test(u)) }))
        .filter((s) => s.urls.length);
      if (!servers.some((s) => s.urls.some((u) => /^turns?:/.test(u)))) throw new Error('yanıtta TURN adresi yok');
      this.dynamic = servers;
      this.lastError = null;
    } catch (err) {
      this.lastError = err.message;
      nextMs = 5 * 60_000;
      console.warn(`📡 TURN bilgisi alınamadı: ${err.message}`);
    }
    if (this.closed) return;
    this.timer = setTimeout(() => this._refresh(), nextMs);
    this.timer.unref?.();
  }

  /** Teşhis için özet (adres ve şifre göstermez). */
  status() {
    const urls = this.current().flatMap(urlsOf);
    return {
      stun: urls.filter((u) => /^stuns?:/.test(u)).length,
      turn: urls.some((u) => /^turns?:/.test(u)),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}

/**
 * Ortam değişkenlerinden ayarlar:
 *   RTC_STUN=0 STUN'u kapatır, RTC_STUN=stun:a,stun:b değiştirir.
 *   CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN: Cloudflare Realtime TURN (kısa ömürlü bilgi)
 *   TURN_URL + TURN_SECRET: kendi coturn sunucun (use-auth-secret; kısa ömürlü bilgi)
 *   TURN_URL + TURN_USERNAME + TURN_CREDENTIAL: sabit kullanıcı (odaya giren herkes görebilir)
 */
function iceOptionsFromEnv(env = process.env) {
  const stun = env.RTC_STUN === undefined ? DEFAULT_STUN : env.RTC_STUN === '0' ? [] : split(env.RTC_STUN);
  const servers = stun.length ? [{ urls: stun }] : [];
  const out = { servers };
  if (env.TURN_URL && env.TURN_SECRET) out.turnSecret = { urls: split(env.TURN_URL), secret: env.TURN_SECRET };
  else if (env.TURN_URL) servers.push({ urls: split(env.TURN_URL), username: env.TURN_USERNAME || '', credential: env.TURN_CREDENTIAL || '' });
  if (env.CLOUDFLARE_TURN_KEY_ID && env.CLOUDFLARE_TURN_API_TOKEN) {
    out.cloudflare = { keyId: env.CLOUDFLARE_TURN_KEY_ID, apiToken: env.CLOUDFLARE_TURN_API_TOKEN };
  }
  return out;
}

module.exports = { IceProvider, iceOptionsFromEnv };
