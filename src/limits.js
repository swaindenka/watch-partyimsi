'use strict';

/**
 * Kötüye kullanım sınırları. Sayaçlar anahtara göre tutulur (ör. "oda-ac:<ip>"), odaya yeniden katılmak sıfırlamaz.
 */
class RateLimiter {
  constructor({ sweepMs = 60_000 } = {}) {
    /** anahtar -> { times: number[], windowMs } */
    this.hits = new Map();
    this.timer = setInterval(() => this.sweep(), sweepMs);
    this.timer.unref?.();
  }

  /** windowMs içinde en fazla max olaya izin verir (kayan pencere). */
  allow(key, max, windowMs, now = Date.now()) {
    const times = (this.hits.get(key)?.times || []).filter((t) => now - t < windowMs);
    const ok = times.length < max;
    if (ok) times.push(now);
    this.hits.set(key, { times, windowMs });
    return ok;
  }

  sweep(now = Date.now()) {
    for (const [key, h] of this.hits) if (!h.times.some((t) => now - t < h.windowMs)) this.hits.delete(key);
  }

  close() {
    clearInterval(this.timer);
  }
}

/**
 * İstemcinin IP adresi. Vekil sunucu (Render/Cloudflare) arkasındaysa başlıktan okunur; değilse başlıklara güvenilmez.
 * X-Forwarded-For'un ilk değeri istemci tarafından uydurulabilir: bu yüzden sınırlar sadece IP'ye dayanmaz
 * (oda başına ve sunucu genelinde de sınır var).
 */
function clientIp(handshake, trustProxy) {
  const h = handshake.headers || {};
  if (trustProxy) {
    const ip = h['cf-connecting-ip'] || String(h['x-forwarded-for'] || '').split(',')[0].trim();
    if (ip) return String(ip).slice(0, 64);
  }
  return handshake.address || 'bilinmiyor';
}

module.exports = { RateLimiter, clientIp };
