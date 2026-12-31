'use strict';

/*
 * ffmpeg için yerel link geçidi.
 *
 * Hazır (statik derlenmiş) ffmpeg paketleri alan adı çözemez; Render gibi sunucularda "https://site.com/film.mkv"
 * açmaya çalışınca hiçbir şey yazmadan çöker (SIGSEGV). Bu yüzden ffmpeg linki kendisi açmaz: sadece
 * http://127.0.0.1:<port>/g/<anahtar> adresini okur, asıl indirmeyi Node yapar.
 *
 * Faydaları:
 *  - Alan adı çözme, https ve yönlendirmeler Node'da: her ffmpeg sürümüyle çalışır.
 *  - Güvenlik: her yönlendirmede ve her bağlantıda (DNS değişse bile) özel/iç ağ adresleri engellenir.
 *  - Net hata mesajı: sunucunun verdiği yanıt (403, 404, web sayfası...) kaydedilir.
 */

const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream');

const USER_AGENT = 'Mozilla/5.0 (compatible; WatchPartyimsi/1.0)';
const MAX_REDIRECTS = 5;
const CONNECT_TIMEOUT_MS = 20_000;
const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];

function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  const v = ip.toLowerCase();
  if (v === '::' || v === '::1') return true;
  if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v);
}

const fail = (code, message) => Object.assign(new Error(message || code), { code });

/** Bağlanırken çözülen adres özel ağdaysa reddet (DNS sonradan değişse bile). */
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return callback(err);
    const ok = addrs.filter((a) => !isPrivateAddress(a.address));
    if (!ok.length) return callback(fail('EPRIVATE'));
    if (options.all) return callback(null, ok);
    callback(null, ok[0].address, ok[0].family);
  });
}

/** Sunucunun cevabını / bağlantı hatasını kullanıcıya gösterilecek cümleye çevirir (yoksa null). */
function describeProblem(p) {
  if (!p) return null;
  if (p.error) {
    const c = p.error;
    if (c === 'EPRIVATE') return 'Bu link özel bir ağ adresine gidiyor; güvenlik nedeniyle sunucu açmıyor.';
    if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'Linkin sunucusu bulunamadı (alan adı çözülemedi).';
    if (c === 'ECONNREFUSED') return 'Video sunucusu bağlantıyı reddetti.';
    if (c === 'EREDIRECT') return 'Link çok fazla yönlendirme yapıyor.';
    if (c === 'ESCHEME') return 'Link http/https olmayan bir adrese yönlendiriyor.';
    if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO/i.test(c)) return 'Video sunucusunun güvenlik sertifikası geçersiz.';
    return `Video sunucusuna bağlanılamadı (${c}).`;
  }
  const s = p.status;
  if (s === 401) return 'Video sunucusu giriş istiyor (401). Link kişiye özel olabilir.';
  if (s === 403) return 'Video sunucusu erişimi reddetti (403). Link süreli/kişiye özel olabilir.';
  if (s === 404 || s === 410) return `Video bulunamadı (${s}). Linkin süresi dolmuş olabilir.`;
  if (s === 429) return 'Video sunucusu çok fazla istek yüzünden reddetti (429). Biraz sonra tekrar deneyin.';
  if (s >= 500) return `Video sunucusu hata verdi (${s}).`;
  if (s >= 400) return `Video sunucusu isteği reddetti (${s}).`;
  if (/text\/html/i.test(p.type || '')) {
    return 'Link videoya değil bir web sayfasına gidiyor (indirme/izleme sayfası olabilir). Videonun doğrudan linki gerekiyor.';
  }
  return null;
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.allowPrivate] Sadece geliştirme/test: yerel adreslere izin ver
 */
function createGateway(opts = {}) {
  const allowPrivate = Boolean(opts.allowPrivate);
  /** @type {Map<string, {url: string, last: object|null, problem: object|null, requests: number}>} */
  const entries = new Map();
  let server = null;
  let port = null;
  let starting = null;

  function requestOnce(urlStr, method, headers, signal) {
    return new Promise((resolve, reject) => {
      let u;
      try {
        u = new URL(urlStr);
      } catch {
        return reject(fail('ESCHEME'));
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(fail('ESCHEME'));
      const host = u.hostname.replace(/^\[|\]$/g, '');
      // IP ile yazılmış adreslerde lookup çağrılmaz; burada kontrol et
      if (!allowPrivate && net.isIP(host) && isPrivateAddress(host)) return reject(fail('EPRIVATE'));
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.request(u, { method, headers, signal, lookup: allowPrivate ? undefined : safeLookup, timeout: CONNECT_TIMEOUT_MS });
      req.on('response', (res) => {
        req.setTimeout(0);
        resolve(res);
      });
      req.on('timeout', () => req.destroy(fail('ETIMEDOUT')));
      req.on('error', reject);
      req.end();
    });
  }

  async function openUpstream(entry, method, headers, signal) {
    let current = entry.url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await requestOnce(current, method, headers, signal);
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        current = new URL(res.headers.location, current).href;
        continue;
      }
      return res;
    }
    throw fail('EREDIRECT');
  }

  function handle(req, res) {
    const m = req.url.match(/^\/g\/([0-9a-f]{32})$/);
    const entry = m && entries.get(m[1]);
    if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404);
      return res.end();
    }
    entry.requests++;
    const headers = { 'user-agent': USER_AGENT, accept: '*/*', 'accept-encoding': 'identity' };
    if (req.headers.range) headers.range = req.headers.range;
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    openUpstream(entry, req.method, headers, ac.signal).then(
      (up) => {
        entry.last = { status: up.statusCode, type: up.headers['content-type'] || '' };
        if (up.statusCode >= 400 || describeProblem(entry.last)) entry.problem = entry.last;
        const out = {};
        for (const h of PASS_HEADERS) if (up.headers[h]) out[h] = up.headers[h];
        res.writeHead(up.statusCode, out);
        // Bağlantı yarıda koparsa ffmpeg'e de kopmuş görünsün (temiz bitiş sanıp eksik okumasın, yeniden bağlansın)
        pipeline(up, res, (err) => err && res.destroy());
      },
      (err) => {
        if (ac.signal.aborted) return;
        entry.last = entry.problem = { error: err.code || err.name || 'EUNKNOWN' };
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('gateway error');
      },
    );
  }

  function start() {
    if (!starting) {
      starting = new Promise((resolve, reject) => {
        server = http.createServer(handle);
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
          port = server.address().port;
          resolve(port);
        });
      });
    }
    return starting;
  }

  /** Bir link için ffmpeg'in okuyacağı yerel adres. İş bitince close() çağrılmalı. */
  async function open(url) {
    await start();
    const token = crypto.randomBytes(16).toString('hex');
    const entry = { url, last: null, problem: null, requests: 0 };
    entries.set(token, entry);
    return {
      inputUrl: `http://127.0.0.1:${port}/g/${token}`,
      entry,
      /** Sunucudan gelen sorunlu cevabın açıklaması (yoksa null) */
      problem: () => describeProblem(entry.problem),
      close: () => entries.delete(token),
    };
  }

  function close() {
    entries.clear();
    if (server) {
      server.closeAllConnections();
      server.close();
    }
  }

  return {
    start,
    open,
    close,
    get size() {
      return entries.size;
    },
  };
}

module.exports = { createGateway, isPrivateAddress, describeProblem, USER_AGENT };
