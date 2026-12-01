'use strict';

/*
 * OpenSubtitles.com REST API (v1) istemcisi.
 *   - Her istekte Api-Key ve User-Agent başlıkları gönderilir.
 *   - Kullanıcı adı/şifre verilirse /login ile token alınır; indirmelerde "Authorization: Bearer" kullanılır
 *     (giriş yapılınca günlük indirme hakkı artar).
 *   - GET parametreleri küçük harfe çevrilip alfabetik sıralanır (API aksi halde yönlendirme yapar).
 *   - İndirilen dosyalar bellekte önbelleğe alınır; aynı altyazı iki kez indirme hakkı harcamaz.
 */

const DEFAULT_API_URL = 'https://api.opensubtitles.com/api/v1';
const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024;

class OpenSubtitlesError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'OpenSubtitlesError';
    this.status = status;
  }
}

function normalizeResult(item) {
  const a = (item && item.attributes) || {};
  const file = Array.isArray(a.files) ? a.files[0] : null;
  if (!file || !Number.isSafeInteger(file.file_id)) return null;
  const f = a.feature_details || {};
  return {
    fileId: file.file_id,
    fileName: String(file.file_name || ''),
    release: String(a.release || file.file_name || ''),
    language: String(a.language || ''),
    downloads: Number(a.download_count) || 0,
    hashMatch: a.moviehash_match === true,
    hearingImpaired: Boolean(a.hearing_impaired),
    machine: Boolean(a.machine_translated),
    ai: Boolean(a.ai_translated),
    trusted: Boolean(a.from_trusted),
    title: f.title || f.movie_name || '',
    year: Number.isFinite(f.year) ? f.year : null,
    season: Number.isFinite(f.season_number) ? f.season_number : null,
    episode: Number.isFinite(f.episode_number) ? f.episode_number : null,
  };
}

class OpenSubtitlesClient {
  constructor(options = {}) {
    this.apiKey = options.apiKey || '';
    this.username = options.username || '';
    this.password = options.password || '';
    this.apiUrl = (options.apiUrl || DEFAULT_API_URL).replace(/\/+$/, '');
    this.customApiUrl = Boolean(options.apiUrl);
    this.userAgent = options.userAgent || 'WatchPartyimsi v1.0.0';
    this.timeoutMs = options.timeoutMs || 15_000;
    this.fetch = options.fetch || globalThis.fetch;
    this.token = null;
    this.tokenExpires = 0;
    this.loginPromise = null;
    this.remaining = null; // son indirmeden sonra kalan günlük hak
    this.allowedDownloads = null; // girişte bildirilen günlük indirme hakkı
    this.lastError = null; // teşhis için: son başarısız isteğin mesajı
    this.resetTime = null;
    this.searchCache = new Map(); // anahtar -> { at, results }
    this.fileCache = new Map(); // fileId -> { bytes, fileName }
  }

  _fail(err) {
    this.lastError = { message: err.message, at: new Date().toISOString() };
    return err;
  }

  /**
   * Ayarları gerçek API'ye karşı dener (sunucu açılışında loga yazılır).
   * Kullanıcı bilgisi varsa giriş yapar, yoksa sadece API anahtarını dener.
   */
  async checkConnection() {
    if (this.username && this.password) {
      await this.login(true);
      const quota = this.allowedDownloads != null ? `, günlük indirme hakkı: ${this.allowedDownloads}` : '';
      return `API anahtarı geçerli, "${this.username}" hesabıyla giriş başarılı${quota}`;
    }
    await this._request('GET', '/infos/formats');
    return 'API anahtarı geçerli (hesap bilgisi yok: indirme için giriş gerekebilir)';
  }

  get enabled() {
    return Boolean(this.apiKey);
  }

  _headers(auth) {
    const h = {
      'Api-Key': this.apiKey,
      'User-Agent': this.userAgent,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    if (auth && this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  async _request(method, path, { query, body, auth } = {}) {
    let url = this.apiUrl + path;
    if (query) {
      const params = Object.entries(query)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => [k.toLowerCase(), String(v).toLowerCase()])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      if (params.length) url += `?${params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`;
    }
    let res;
    try {
      res = await this.fetch(url, {
        method,
        headers: this._headers(auth),
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw this._fail(
        new OpenSubtitlesError(`OpenSubtitles'a ulaşılamadı (${err.name === 'TimeoutError' ? 'zaman aşımı' : err.message}).`)
      );
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* JSON olmayan cevap */
    }
    if (!res.ok) {
      const msg =
        (data && (data.message || (Array.isArray(data.errors) && data.errors.join(', ')))) || `HTTP ${res.status}`;
      throw this._fail(new OpenSubtitlesError(describeError(res.status, msg), res.status));
    }
    this.lastError = null;
    return data || {};
  }

  /** Kullanıcı adı/şifre tanımlıysa giriş yapar ve token'ı saklar. */
  async login(force = false) {
    if (!this.username || !this.password) return null;
    if (!force && this.token && Date.now() < this.tokenExpires) return this.token;
    if (!this.loginPromise) {
      this.loginPromise = this._request('POST', '/login', {
        body: { username: this.username, password: this.password },
      })
        .then((data) => {
          if (!data.token) throw new OpenSubtitlesError('OpenSubtitles girişi başarısız (token gelmedi).');
          this.token = data.token;
          if (data.user && Number.isFinite(data.user.allowed_downloads)) this.allowedDownloads = data.user.allowed_downloads;
          this.tokenExpires = Date.now() + 20 * 3600_000;
          // VIP hesaplar farklı bir sunucuya yönlendirilebilir
          if (!this.customApiUrl && typeof data.base_url === 'string' && /^[a-z0-9.-]+\.opensubtitles\.com$/i.test(data.base_url)) {
            this.apiUrl = `https://${data.base_url}/api/v1`;
          }
          return this.token;
        })
        .finally(() => {
          this.loginPromise = null;
        });
    }
    return this.loginPromise;
  }

  /**
   * Altyazı arar. Dönen sonuçlar sadeleştirilmiş nesnelerdir (normalizeResult).
   * @param {{query?: string, lang: string, hash?: string, year?: number, season?: number, episode?: number}} p
   */
  async search(p) {
    const query = {
      languages: p.lang,
      query: p.query || undefined,
      moviehash: p.hash || undefined,
      year: p.year || undefined,
      season_number: p.season ?? undefined,
      episode_number: p.episode ?? undefined,
    };
    const key = JSON.stringify(query);
    const cached = this.searchCache.get(key);
    if (cached && Date.now() - cached.at < 10 * 60_000) return cached.results;

    const data = await this._request('GET', '/subtitles', { query });
    const results = (Array.isArray(data.data) ? data.data : []).map(normalizeResult).filter(Boolean);
    this.searchCache.set(key, { at: Date.now(), results });
    if (this.searchCache.size > 200) this.searchCache.delete(this.searchCache.keys().next().value);
    return results;
  }

  /** Altyazı dosyasını indirir (ham bayt). Her yeni dosya bir indirme hakkı harcar. */
  async download(fileId) {
    const cached = this.fileCache.get(fileId);
    if (cached) return cached;

    await this.login();
    let data;
    try {
      data = await this._request('POST', '/download', { body: { file_id: fileId }, auth: true });
    } catch (err) {
      if (err.status !== 401 || !this.username) throw err;
      await this.login(true); // token süresi dolmuş olabilir
      data = await this._request('POST', '/download', { body: { file_id: fileId }, auth: true });
    }
    if (typeof data.remaining === 'number') this.remaining = data.remaining;
    if (data.reset_time) this.resetTime = data.reset_time;
    if (!data.link) throw new OpenSubtitlesError(data.message || 'OpenSubtitles indirme linki vermedi.');

    let link;
    try {
      link = new URL(data.link);
    } catch {
      throw new OpenSubtitlesError('OpenSubtitles geçersiz bir indirme linki döndü.');
    }
    if (link.protocol !== 'https:' && !this.customApiUrl) throw new OpenSubtitlesError('Güvensiz indirme linki.');

    let res;
    try {
      res = await this.fetch(link.href, {
        headers: { 'User-Agent': this.userAgent },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new OpenSubtitlesError(`Altyazı dosyası indirilemedi (${err.message}).`);
    }
    if (!res.ok) throw new OpenSubtitlesError(`Altyazı dosyası indirilemedi (HTTP ${res.status}).`, res.status);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > MAX_SUBTITLE_BYTES) throw new OpenSubtitlesError('Altyazı dosyası çok büyük.');

    const entry = { bytes, fileName: String(data.file_name || '') };
    this.fileCache.set(fileId, entry);
    if (this.fileCache.size > 100) this.fileCache.delete(this.fileCache.keys().next().value);
    return entry;
  }
}

function describeError(status, msg) {
  if (status === 401 || status === 403) return `OpenSubtitles yetkilendirme hatası: API anahtarını / kullanıcı bilgilerini kontrol edin (${msg}).`;
  if (status === 406 || status === 429) return `OpenSubtitles sınırı: ${msg}`;
  return `OpenSubtitles hatası: ${msg}`;
}

module.exports = { OpenSubtitlesClient, OpenSubtitlesError, normalizeResult, DEFAULT_API_URL };
