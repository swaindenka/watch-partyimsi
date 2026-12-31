'use strict';

/*
 * Oynatıcı adaptörleri. Hepsi aynı arayüzü sunar:
 *   load(src) -> Promise, play() -> Promise|void, pause(), seek(t),
 *   getTime(), getDuration(), isPaused(), isBuffering(), setRate(r), destroy()
 *   ready (bool), kind ('html5' | 'youtube'), supportsRate (bool)
 * Kullanıcının kendi yaptığı işlemler callback'lerle bildirilir:
 *   onReady, onPlay, onPause, onSeek, onEnded, onError
 * Programatik seek'ler (senkronizasyon için yapılanlar) onSeek tetiklemez.
 */
(function (global) {
  // ---------------------------------------------------------------- yardımcılar

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(`Betik yüklenemedi: ${src}`));
      document.head.appendChild(s);
    });
  }

  let hlsPromise = null;
  function loadHls() {
    if (global.Hls) return Promise.resolve(global.Hls);
    if (!hlsPromise) {
      hlsPromise = loadScript('/vendor/hls.min.js') // kendi sunucumuzdan (dış siteye bağlı değil)
        .then(() => global.Hls)
        .catch((err) => {
          hlsPromise = null;
          throw err;
        });
    }
    return hlsPromise;
  }

  let ytPromise = null;
  function loadYouTubeApi() {
    if (global.YT && global.YT.Player) return Promise.resolve(global.YT);
    if (!ytPromise) {
      ytPromise = new Promise((resolve, reject) => {
        const prev = global.onYouTubeIframeAPIReady;
        global.onYouTubeIframeAPIReady = () => {
          if (typeof prev === 'function') prev();
          resolve(global.YT);
        };
        loadScript('https://www.youtube.com/iframe_api').catch((err) => {
          ytPromise = null;
          reject(err);
        });
      });
    }
    return ytPromise;
  }

  /** Sayfanın bir bölümü (oynatıcı + sohbet balonları) tam ekran yapılabiliyor mu? iPhone Safari'de hayır. */
  function canElementFullscreen() {
    return Boolean(document.fullscreenEnabled || document.webkitFullscreenEnabled);
  }

  function isHlsUrl(url) {
    try {
      return /\.m3u8$/i.test(new URL(url).pathname);
    } catch {
      return false;
    }
  }

  function mediaErrorText(err) {
    if (!err) return 'Video oynatılamadı.';
    switch (err.code) {
      case 1:
        return 'Video yüklemesi iptal edildi.';
      case 2:
        return 'Ağ hatası: video indirilemedi.';
      case 3:
        return 'Video çözümlenemedi (codec desteklenmiyor olabilir).';
      case 4:
        return 'Bu video formatı/linki tarayıcıda oynatılamıyor. Doğrudan .mp4/.webm/.m3u8 linki gerekli.';
      default:
        return 'Video oynatılamadı.';
    }
  }

  function ytErrorText(code) {
    switch (code) {
      case 2:
        return 'Geçersiz YouTube video kimliği.';
      case 5:
        return 'Bu video HTML5 oynatıcıda açılamıyor.';
      case 100:
        return 'Video bulunamadı ya da gizli.';
      case 101:
      case 150:
        return 'Video sahibi, başka sitelerde gömülerek oynatılmasına izin vermiyor.';
      default:
        return 'YouTube oynatıcı hatası.';
    }
  }

  /** SRT -> WebVTT. VTT ise olduğu gibi döner. */
  function toVtt(text) {
    const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (/^WEBVTT/.test(clean)) return clean;
    const body = clean.replace(/(\d{1,2}:\d{2}:\d{2}),(\d{1,3})/g, (_, hms, ms) => {
      const parts = hms.split(':');
      parts[0] = parts[0].padStart(2, '0');
      return `${parts.join(':')}.${ms.padEnd(3, '0')}`;
    });
    return `WEBVTT\n\n${body}`;
  }

  /** Türkçe altyazılar çoğunlukla Windows-1254 kodlamalı olur; UTF-8 değilse onu dene. */
  async function readSubtitleFile(file) {
    const buf = await file.arrayBuffer();
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return new TextDecoder('windows-1254').decode(buf);
    }
  }

  /**
   * OpenSubtitles dosya hash'i: dosya boyutu + ilk ve son 64 KB'ın 64-bit (little-endian) toplamı.
   * Dosyanın tamamı okunmaz; birkaç milisaniye sürer. Altyazıyı birebir aynı sürüm için bulmaya yarar.
   */
  async function openSubtitlesHash(file) {
    const CHUNK = 65536;
    if (!file || file.size < CHUNK * 2 || typeof BigInt !== 'function') return null;
    const [head, tail] = await Promise.all([
      file.slice(0, CHUNK).arrayBuffer(),
      file.slice(file.size - CHUNK).arrayBuffer(),
    ]);
    let hash = BigInt(file.size);
    for (const buf of [head, tail]) {
      const view = new DataView(buf);
      for (let i = 0; i < CHUNK; i += 8) hash += view.getBigUint64(i, true);
    }
    return (hash & 0xffffffffffffffffn).toString(16).padStart(16, '0');
  }

  /** WebVTT metnini satırlara ayırır: [{ start, end, text }] (saniye). */
  function parseVtt(text) {
    const toSec = (ts) => {
      const p = ts.replace(',', '.').split(':').map(Number);
      return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
    };
    const cues = [];
    const blocks = String(text || '')
      .replace(/\r\n?/g, '\n')
      .replace(/\n[ \t]+(?=\n)/g, '\n')
      .split(/\n{2,}/);
    for (const block of blocks) {
      const lines = block.split('\n');
      const i = lines.findIndex((l) => l.includes('-->'));
      if (i < 0) continue;
      const m = lines[i].match(/((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})/);
      if (!m) continue;
      const body = lines.slice(i + 1).join('\n').trim();
      const start = toSec(m[1]);
      const end = toSec(m[2]);
      if (body && end > start) cues.push({ start, end, text: body });
    }
    return cues.sort((a, b) => a.start - b.start);
  }

  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', lrm: '\u200e', rlm: '\u200f' };
  function decodeEntities(s) {
    return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') {
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
  }

  /**
   * Bir altyazı satırını güvenli DOM'a çevirir: sadece <i>, <b>, <u> korunur, diğer etiketler
   * (<font>, <c.renk>, <v Ad>, {\an8} vb.) atılır. Metin her zaman textContent olarak eklenir.
   */
  function renderCueText(text) {
    const line = document.createElement('div');
    line.className = 'sub-cue';
    const box = document.createElement('span');
    line.append(box);
    const stack = [box];
    const clean = String(text).replace(/\{\\[^}]*\}/g, '');
    const re = /<\s*(\/)?\s*([a-zA-Z]+)[^>]*>|([^<]+)|(<)/g;
    let m;
    while ((m = re.exec(clean))) {
      const parent = stack[stack.length - 1];
      if (m[3] !== undefined || m[4] !== undefined) {
        decodeEntities(m[3] ?? m[4])
          .split('\n')
          .forEach((part, i) => {
            if (i) parent.append(document.createElement('br'));
            if (part) parent.append(document.createTextNode(part));
          });
        continue;
      }
      const tag = m[2].toLowerCase();
      if (tag !== 'i' && tag !== 'b' && tag !== 'u') continue;
      if (m[1]) {
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName.toLowerCase() === tag) {
            stack.length = i;
            break;
          }
        }
      } else {
        const el = document.createElement(tag);
        parent.append(el);
        stack.push(el);
      }
    }
    return line;
  }

  // Altyazı başka kare hızı (FPS) için yapılmışsa görülen oranlar: video_zamanı = altyazı_zamanı * oran
  const NTSC = 24000 / 1001; // 23.976
  const FPS_RATIOS = [
    [NTSC / 25, '23.976 → 25 fps'],
    [24 / 25, '24 → 25 fps'],
    [25 / NTSC, '25 → 23.976 fps'],
    [25 / 24, '25 → 24 fps'],
    [NTSC / 24, '23.976 → 24 fps'],
    [24 / NTSC, '24 → 23.976 fps'],
  ];

  function ratioLabel(ratio) {
    if (!ratio || Math.abs(ratio - 1) < 1e-6) return null;
    const known = FPS_RATIOS.find(([r]) => Math.abs(r - ratio) < 1e-4);
    return known ? known[1] : `×${ratio.toFixed(4)}`;
  }

  /**
   * "Şu an duyduğum replik bu" eşlemesinden yeni zamanlamayı hesaplar.
   * Önceki eşleme en az 5 dk uzaktaysa iki nokta arasındaki orandan FPS farkını da bulur;
   * oran bilinen bir FPS dönüşümüne yakın değilse (ör. farklı kurgu) sadece kaydırma uygulanır.
   */
  function computeSync(prev, videoTime, cueStart) {
    let ratio = (prev && prev.ratio) || 1;
    const a = prev && prev.anchor;
    if (a && Math.abs(videoTime - a.video) >= 300 && Math.abs(cueStart - a.cue) >= 300) {
      const measured = (videoTime - a.video) / (cueStart - a.cue);
      let best = null;
      for (const k of [1, ...FPS_RATIOS.map((x) => x[0])]) {
        if (Math.abs(measured - k) <= 0.0025 && (best === null || Math.abs(measured - k) < Math.abs(measured - best))) best = k;
      }
      if (best !== null) ratio = best;
    }
    return { offset: videoTime - cueStart * ratio, ratio, anchor: { video: videoTime, cue: cueStart } };
  }

  // ---------------------------------------------------------------- HTML5 <video>

  class Html5Player {
    constructor(container, cb) {
      this.kind = 'html5';
      this.supportsRate = true;
      this.ready = false;
      this.cb = cb || {};
      // Kendi (senkron) sarmamızın hedefi. Bayrak yerine hedef tutulur: senkron sarması bitmeden kullanıcı da sararsa
      // tarayıcı tek bir "seeked" verir; o an video hedefte değilse sarma kullanıcınındır ve kaybolmamalı.
      this.internalSeekTarget = null;
      this.buffering = false;

      const v = document.createElement('video');
      v.controls = false; // kontrolleri kendimiz çiziyoruz (her tarayıcıda aynı, tam ekranda sohbet görünür)
      v.playsInline = true;
      v.preload = 'auto';
      container.appendChild(v);
      this.video = v;
      // Altyazıyı da kendimiz çiziyoruz: kontrol çubuğunun üstünde durur, boyutu her tarayıcıda aynı çalışır
      this.subEl = document.createElement('div');
      this.subEl.className = 'sub-overlay';
      container.appendChild(this.subEl);
      this.subTimer = setInterval(() => this._renderSubtitle(), 100);
      // Kişisel ses seviyesi (her yeni videoda sıfırlanmasın). Harici ses (sunucuda çevrilen) varken bu ayar
      // o ses kaynağına uygulanır, videonun kendi sesi kapatılır.
      const vol = Number(localStorage.getItem('wp:volume'));
      this.userVolume = localStorage.getItem('wp:volume') !== null && Number.isFinite(vol) && vol >= 0 && vol <= 1 ? vol : 1;
      this.userMuted = localStorage.getItem('wp:muted') === '1';
      this.container = container;
      this._applyVolume();

      this._listeners = [];
      const on = (ev, fn) => {
        v.addEventListener(ev, fn);
        this._listeners.push([ev, fn]);
      };
      on('loadedmetadata', () => {
        if (this.ready) return;
        this.ready = true;
        this.cb.onReady && this.cb.onReady();
      });
      on('play', () => this.cb.onPlay && this.cb.onPlay());
      on('pause', () => this.cb.onPause && this.cb.onPause());
      on('ended', () => this.cb.onEnded && this.cb.onEnded());
      on('seeked', () => {
        const internal = this._isInternalPosition();
        this.internalSeekTarget = null;
        if (internal) return;
        this.cb.onSeek && this.cb.onSeek();
      });
      on('seeked', () => this._renderSubtitle());
      on('waiting', () => (this.buffering = true));
      on('playing', () => (this.buffering = false));
      on('canplay', () => (this.buffering = false));
      on('error', () => this.cb.onError && this.cb.onError(mediaErrorText(v.error)));
      on('volumechange', () => {
        // Ses tarayıcının kendi arayüzünden değiştiyse (ör. iPhone tam ekranı) tercihe yansıt
        if (this.extAudio || this.monitorAudio) return;
        if (v.volume !== this.userVolume || v.muted !== this.userMuted) {
          this.userVolume = v.volume;
          this.userMuted = v.muted;
          this._persistVolume();
        }
      });
      // Harici ses videoyu anında takip etsin
      for (const ev of ['play', 'pause', 'seeking', 'seeked', 'ratechange']) on(ev, () => this._syncExternalAudio());

      // iPhone'un kendi tam ekranı ve resim-içinde-resim: bizim altyazı katmanımız orada görünmez,
      // o sırada altyazıyı tarayıcının kendi altyazı sistemiyle gösteririz.
      this.nativeShown = false;
      const native = (shown) => () => {
        this.nativeShown = shown;
        this._syncNativeTrackMode();
      };
      on('webkitbeginfullscreen', native(true));
      on('webkitendfullscreen', native(false));
      on('enterpictureinpicture', native(true));
      on('leavepictureinpicture', native(false));
      on('webkitpresentationmodechanged', () => {
        this.nativeShown = Boolean(v.webkitPresentationMode) && v.webkitPresentationMode !== 'inline';
        this._syncNativeTrackMode();
      });
    }

    /**
     * Tarayıcı videonun sesini çözebiliyor mu? (MKV'lerdeki AC3/DTS ses Chrome/Firefox'ta çalmaz, video sessiz oynar.)
     * true: ses yok/çözülemiyor, false: ses var, null: bu tarayıcıda anlaşılamıyor.
     */
    audioMissing() {
      if (this.extAudio) return false; // ses (sunucuda ya da bu bilgisayarda) çevrilip ayrıca çalınıyor
      const v = this.video;
      if (typeof v.mozHasAudio === 'boolean') return !v.mozHasAudio;
      if (typeof v.webkitAudioDecodedByteCount === 'number') return v.webkitAudioDecodedByteCount === 0;
      return null;
    }

    /** Video şu an bizim senkron sarmamızın hedefinde mi? (sarma sürerken currentTime hedefi gösterir) */
    _isInternalPosition() {
      return this.internalSeekTarget != null && Math.abs(this.video.currentTime - this.internalSeekTarget) < 0.3;
    }

    /**
     * Kullanıcının (ya da tarayıcının kendi kontrollerinin: iPhone tam ekranı, resim-içinde-resim) başlattığı bir sarma
     * sürüyor mu? Sürerken senkron döngüsü araya girmemeli; yoksa yavaş bağlantıda sarmayı yarıda geri alır.
     */
    userSeekInProgress() {
      return this.video.seeking && !this._isInternalPosition();
    }

    /** Kullanıcının kendi sarması gibi davranır (herkese yayılır). */
    userSeek(t) {
      this.video.currentTime = Math.max(0, t);
    }
    getVolume() {
      return this.userVolume;
    }
    isMuted() {
      return this.userMuted || this.userVolume === 0;
    }
    setVolume(vol) {
      this.userVolume = Math.min(1, Math.max(0, Number(vol) || 0));
      this._persistVolume();
      this._applyVolume();
    }
    setMuted(muted) {
      this.userMuted = Boolean(muted);
      this._persistVolume();
      this._applyVolume();
    }
    toggleMute() {
      this.setMuted(!this.userMuted);
      return this.userMuted;
    }
    _persistVolume() {
      localStorage.setItem('wp:volume', String(this.userVolume));
      localStorage.setItem('wp:muted', this.userMuted ? '1' : '0');
    }
    _applyVolume() {
      const target = this.extAudio || this.monitorAudio || this.video;
      if (this.extGain) {
        // Canlı paylaşan: düzeltilen ses izleyicilere de gidiyor; kişisel ayar sadece hoparlöre uygulanır
        target.volume = 1;
        target.muted = false;
        this.extGain.gain.value = this.userMuted ? 0 : this.userVolume;
      } else {
        target.volume = this.userVolume;
        target.muted = this.userMuted;
      }
      if (this.extAudio) this.video.muted = true; // videonun kendi sesi (tarayıcı çalamıyordu) kapalı
      else if (this.monitorAudio) {
        // Firefox'ta canlı paylaşırken videonun sesi yakalanıp ayrı çalınıyor: yakalanan ses (izleyicilere giden) tam kalsın
        this.video.volume = 1;
        this.video.muted = false;
      }
    }

    /** Canlı paylaşımda (Firefox) sesi çalan ayrı öğe: kişisel ses ayarı ona uygulanır, izleyicilerin sesi etkilenmez. */
    setMonitorAudio(el) {
      this.monitorAudio = el || null;
      this._applyVolume();
    }

    // ------------------------------------------------------------ sunucuda çevrilen ses

    /**
     * Sunucuda AAC'ye çevrilen sesi (parça parça HLS) videoya kilitli çalar.
     * @param {{state: string, url: string, readySec: number}|null} info
     */
    setExternalAudio(info) {
      const usable = info && info.url && (info.state === 'ready' || (info.state === 'working' && info.readySec > 0));
      this.extInfo = usable ? info : null;
      if (!usable) return this._detachExternalAudio();
      if (this.extAudio && this.extUrl === info.url) return; // aynı ses: sadece ilerleme güncellendi
      this._detachExternalAudio();
      const a = document.createElement('audio');
      a.preload = 'auto';
      this.extAudio = a;
      this.extUrl = info.url;
      this._applyVolume();
      const start = this.video.currentTime || 0;
      const native = () => {
        if (this.extAudio === a && a.canPlayType('application/vnd.apple.mpegurl')) a.src = info.url;
      };
      // Önce hls.js: Chrome'un yeni yerleşik HLS desteği büyüyen (event) listeyi canlı yayın gibi ele alıp sondan
      // başlıyor ve sarmayı takip etmiyor. Tarayıcının kendi oynatıcısı sadece hls.js çalışmazsa (eski iPhone).
      loadHls()
        .then((Hls) => {
          if (this.extAudio !== a) return;
          if (!Hls.isSupported()) return native();
          const hls = new Hls({ startPosition: start, maxBufferLength: 30, enableWorker: true });
          hls.on(Hls.Events.ERROR, (_, data) => {
            if (!data || !data.fatal) return;
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
            else setTimeout(() => this.extHls === hls && hls.startLoad(), 2000); // ağ hatası: tekrar dene
          });
          hls.loadSource(info.url);
          hls.attachMedia(a);
          this.extHls = hls;
        })
        .catch(native);
      this.extTimer = setInterval(() => this._syncExternalAudio(), 200);
    }

    /**
     * Bu bilgisayarda çevrilen sesi (yerel dosya) videoya kilitli çalar.
     * @param {{audio: HTMLAudioElement, covers: (t: number) => boolean, close: () => void}} local
     */
    setLocalAudio(local) {
      this._detachExternalAudio();
      this.extLocal = local;
      this.extAudio = local.audio;
      this.extInfo = { state: 'local', covers: (t) => local.covers(t) };
      this._applyVolume();
      this.extTimer = setInterval(() => this._syncExternalAudio(), 200);
      this._syncExternalAudio();
    }

    /** Canlı paylaşan: düzeltilen sesi yayına da ver. Yayına eklenecek ses parçasını döndürür. */
    broadcastLocalAudio() {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const src = ctx.createMediaElementSource(this.extAudio);
      const out = ctx.createMediaStreamDestination();
      this.extGain = ctx.createGain();
      this.extCtx = ctx;
      src.connect(out);
      src.connect(this.extGain).connect(ctx.destination);
      this._applyVolume();
      return out.stream.getAudioTracks()[0];
    }

    hasExternalAudio() {
      return Boolean(this.extAudio);
    }
    /** Video, sesi henüz çevrilmemiş bir yerde mi? (o kısım sessiz oynar) */
    externalAudioAhead() {
      return Boolean(this.extAudio && this.extAhead);
    }

    _syncExternalAudio() {
      const a = this.extAudio;
      const v = this.video;
      if (!a || !this.extInfo) return;
      const t = v.currentTime;
      // Çeviri sürerken son ~8 sn'yi hazır sayma: tarayıcı yayın listesini ~6 sn'de bir yeniliyor, sınırda ses takılır.
      // Küçük tampon payı (2 sn) sınırda sesin açılıp kapanmasını önler.
      if (this.extInfo.covers) {
        this.extAhead = !this.extInfo.covers(t);
        if (this.extCtx && this.extCtx.state === 'suspended' && !v.paused) this.extCtx.resume().catch(() => {});
      } else {
        const ready = this.extInfo.state === 'ready' ? Infinity : (this.extInfo.readySec || 0) - 8;
        this.extAhead = this.extAhead ? t > ready - 2 : t > ready;
      }
      if (v.paused || v.seeking || this.extAhead) {
        if (!a.paused) a.pause();
        if (!this.extAhead && a.readyState >= 1 && Math.abs(a.currentTime - t) > 0.05) a.currentTime = t; // hazır beklesin
        this.extSeekAt = 0;
        return;
      }
      if (a.readyState < 1) return; // henüz yüklenmedi
      const d = a.currentTime - t; // + : ses önde
      // Bazı ses çıkışları (Bluetooth) her atlamadan sonra geç başlar. Atlayınca sonucu bekle; ikinci atlamadan sonra da
      // gerideyse geride kalınan süreyi öğren ve o kadar ileriden başlat. Yoksa ses sürekli atlayıp kesilir.
      const sinceSeek = this.extSeekAt ? performance.now() - this.extSeekAt : Infinity;
      if (Math.abs(d) > 0.25 && sinceSeek < 1200) {
        if (a.playbackRate !== v.playbackRate) a.playbackRate = v.playbackRate;
      } else if (Math.abs(d) > 0.25) {
        this.extTries = sinceSeek < 4000 ? this.extTries + 1 : 0;
        if (this.extTries >= 2) this.extLead = Math.min(2, Math.max(0, this.extLead - d));
        this.extSeekAt = performance.now();
        a.currentTime = t + this.extLead;
        a.playbackRate = v.playbackRate;
      } else if (Math.abs(d) > 0.02) {
        // küçük farkı hızla kapat (perde korunur, duyulmaz)
        a.playbackRate = v.playbackRate * Math.min(1.08, Math.max(0.92, 1 - d * 1.5));
      } else if (a.playbackRate !== v.playbackRate) {
        a.playbackRate = v.playbackRate;
      }
      if (a.paused) a.play().catch(() => {});
    }

    _detachExternalAudio() {
      clearInterval(this.extTimer);
      this.extTimer = null;
      this.extSeekAt = 0; // son düzeltme atlamasının zamanı (0: yok)
      this.extTries = 0; // art arda kaçıncı düzeltme
      this.extLead = 0; // ses çıkışının başlama gecikmesi (sn)
      if (this.extHls) this.extHls.destroy();
      this.extHls = null;
      if (this.extLocal) this.extLocal.close();
      this.extLocal = null;
      if (this.extCtx) this.extCtx.close().catch(() => {});
      this.extCtx = null;
      this.extGain = null;
      const a = this.extAudio;
      this.extAudio = null;
      this.extUrl = null;
      this.extAhead = false;
      if (a) {
        a.pause();
        a.removeAttribute('src');
        a.load();
      }
      if (this.video) this._applyVolume();
    }

    /** Oynatma konumundan sonra ne kadarının indirildiği (saniye) — zaman çubuğunda gösterilir. */
    bufferedEnd() {
      const v = this.video;
      const t = v.currentTime;
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= t + 0.5 && v.buffered.end(i) >= t) return v.buffered.end(i);
      }
      return t;
    }

    async load(src) {
      const v = this.video;
      if (src.file) {
        this.objectUrl = URL.createObjectURL(src.file);
        v.src = this.objectUrl;
        return;
      }
      if (isHlsUrl(src.url)) {
        // Önce hls.js (her tarayıcıda aynı davranış); desteklenmiyorsa tarayıcının kendi HLS desteği (iPhone)
        let Hls = null;
        try {
          Hls = await loadHls();
        } catch {
          /* yüklenemedi */
        }
        if (this.destroyed) return;
        if (!Hls || !Hls.isSupported()) {
          if (v.canPlayType('application/vnd.apple.mpegurl')) {
            v.src = src.url;
            return;
          }
          throw new Error('Bu tarayıcı HLS (.m3u8) oynatmayı desteklemiyor.');
        }
        this.hls = new Hls({ enableWorker: true });
        this.hls.on(Hls.Events.ERROR, (_, data) => {
          if (data && data.fatal) this.cb.onError && this.cb.onError('HLS yayını yüklenemedi.');
        });
        this.hls.loadSource(src.url);
        this.hls.attachMedia(v);
        return;
      }
      v.src = src.url;
    }

    play() {
      return this.video.play();
    }
    pause() {
      this.video.pause();
    }
    seek(t) {
      this.internalSeekTarget = t;
      this.video.currentTime = t;
    }
    getTime() {
      return this.video.currentTime || 0;
    }
    getDuration() {
      const d = this.video.duration;
      return Number.isFinite(d) ? d : 0;
    }
    isPaused() {
      return this.video.paused;
    }
    isBuffering() {
      const v = this.video;
      if (this.buffering || v.seeking || v.readyState < 3) return true;
      // Harici sesin hazır olması gereken kısımda ses henüz yüklenmediyse (ör. ağ yavaş) o da bekleme sayılır
      const a = this.extAudio;
      return Boolean(a && !this.extLocal && !this.extAhead && !v.paused && a.readyState < 3);
    }
    setRate(r) {
      if (Math.abs(this.video.playbackRate - r) > 0.001) this.video.playbackRate = r;
    }

    /**
     * Altyazıyı yükler. Zamanlama (kaydırma / FPS oranı) dosyayı yeniden yüklemeden anında değiştirilebilir.
     * @param {{offset:number, ratio:number}} [sync] video_zamanı = altyazı_zamanı * ratio + offset
     */
    setSubtitles(vttText, label, visible = true, sync) {
      this.subCues = parseVtt(vttText);
      this.subSync = sync || { offset: 0, ratio: 1 };
      this.setSubtitlesVisible(visible);
      this._subKey = null;
      this._renderSubtitle();
      this._renderNativeCues();
    }

    setSubtitleSync(sync) {
      this.subSync = sync || { offset: 0, ratio: 1 };
      this._subKey = null;
      this._renderSubtitle();
      this._renderNativeCues();
    }

    setSubtitlesVisible(visible) {
      this.subVisible = visible;
      this.subEl.hidden = !visible;
      this._syncNativeTrackMode();
    }

    clearSubtitles() {
      this.subCues = null;
      this._subKey = null;
      this.subEl.replaceChildren();
      this._renderNativeCues();
    }

    /**
     * Altyazının tarayıcının kendi altyazı sistemindeki kopyası. Normalde gizli ("hidden": tarayıcı çizmez,
     * ekranda bizim katmanımız var); sadece iPhone tam ekranı / resim-içinde-resim sırasında gösterilir.
     */
    _renderNativeCues() {
      if (!this.nativeTrack) {
        if (!this.subCues) return;
        this.nativeTrack = this.video.addTextTrack('subtitles', 'Altyazı', 'tr');
      }
      const t = this.nativeTrack;
      t.mode = 'hidden'; // "disabled" iken cues listesine erişilemez
      for (const c of Array.from(t.cues || [])) t.removeCue(c);
      for (const c of this.scheduledCues()) {
        if (c.end <= 0) continue;
        try {
          // Kendi katmanımızla aynı: {\an8} gibi ASS etiketlerini ve <i>/<b>/<u> dışındaki etiketleri at
          const text = c.text.replace(/\{\\[^}]*\}/g, '').replace(/<(?!\/?[ibu]>)[^>]*>/gi, '');
          t.addCue(new VTTCue(Math.max(0, c.start), c.end, text));
        } catch {
          /* bozuk satır */
        }
      }
      this._syncNativeTrackMode();
    }

    _syncNativeTrackMode() {
      const t = this.nativeTrack;
      if (!t) return;
      t.mode = this.subCues && this.subVisible && this.nativeShown ? 'showing' : 'hidden';
    }

    /** Videonun t anında ekranda olması gereken altyazı satırları (zamanlama uygulanmış). */
    cuesAt(t) {
      const cues = this.subCues;
      if (!cues || !cues.length) return [];
      const offset = Number(this.subSync && this.subSync.offset) || 0;
      const ratio = Number(this.subSync && this.subSync.ratio) || 1;
      const orig = (t - offset) / ratio;
      // Başlangıcı orig'den önce olan son satırı ikili aramayla bul, geriye doğru hâlâ süren satırları topla
      let lo = 0;
      let hi = cues.length - 1;
      let idx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (cues[mid].start <= orig) {
          idx = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      const out = [];
      for (let i = idx; i >= 0 && i > idx - 30; i--) if (cues[i].end > orig) out.push(cues[i]);
      return out.reverse();
    }

    /** Zamanlaması uygulanmış tüm satırlar (zamanlama penceresi ve testler için). */
    scheduledCues() {
      const offset = Number(this.subSync && this.subSync.offset) || 0;
      const ratio = Number(this.subSync && this.subSync.ratio) || 1;
      return (this.subCues || []).map((c) => ({ start: c.start * ratio + offset, end: c.end * ratio + offset, text: c.text }));
    }

    /** Ekranda görünen görüntünün videodaki saniyesi (altyazı buna göre çizilir). */
    _subtitleTime() {
      return this.video.currentTime || 0;
    }

    _renderSubtitle() {
      if (!this.subCues) return;
      const active = this.cuesAt(this._subtitleTime());
      const key = active.map((c) => `${c.start}:${c.text}`).join('|');
      if (key === this._subKey) return;
      this._subKey = key;
      this.subEl.replaceChildren(...active.map((c) => renderCueText(c.text)));
    }

    enterNativeFullscreen() {
      if (this.video.webkitEnterFullscreen) this.video.webkitEnterFullscreen();
    }

    destroy() {
      this.destroyed = true;
      this._detachExternalAudio();
      clearInterval(this.subTimer);
      this.subEl.remove();
      for (const [ev, fn] of this._listeners) this.video.removeEventListener(ev, fn);
      if (this.hls) this.hls.destroy();
      this.video.pause();
      this.video.removeAttribute('src');
      this.video.load();
      this.video.remove();
      if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    }
  }

  // ---------------------------------------------------------------- canlı paylaşım (izleyici)

  /**
   * Başka birinin tarayıcısından canlı gelen video (WebRTC). Videonun kendisi sarılamaz/durdurulamaz: oynat, durdur ve
   * sarma isteği odaya gider, paylaşanın oynatıcısı uygular, görüntü buraya öyle gelir. Zaman, süre ve oynuyor/durdu
   * bilgisi odanın durumundan okunur; altyazı yayın gecikmesi kadar geriden çizilir.
   */
  class LivePlayer extends Html5Player {
    constructor(container, cb) {
      // Video öğesinin kendi oynat/durdur/sarma olayları kullanıcı işlemi değildir (canlı akış hep oynar)
      super(container, { ...cb, onPlay: null, onPause: null, onSeek: null, onEnded: null });
      this.kind = 'live';
      this.supportsRate = false;
      this.stream = null;
      this.linked = false; // yayıncıya bağlı mı
      this.latency = 0.3; // görüntünün yayıncının gerisinde kalma süresi (sn), ölçüldükçe güncellenir
      this.video.preload = 'none';
    }

    async load() {
      /* akış bağlantı kurulunca attachStream ile gelir */
    }

    attachStream(stream) {
      if (this.stream === stream) return;
      this.stream = stream;
      this.video.srcObject = stream;
    }

    /**
     * Yayıncıya bağlanınca oynatıcı hazır sayılır: video durmuşken bazı tarayıcılar (Firefox) hiç kare göndermez,
     * ilk kareyi beklersek izleyici oynat düğmesine basamaz.
     */
    setLinked(on) {
      this.linked = on;
      if (on && !this.ready) {
        this.ready = true;
        if (this.cb.onReady) this.cb.onReady();
      }
    }

    /** Canlı akışı oynat (oda durmuşken de: o zaman paylaşanın durdurduğu kare görünür). */
    playStream() {
      return this.video.play();
    }

    getTime() {
      return (this.cb.roomTime && this.cb.roomTime()) || 0;
    }
    getDuration() {
      return (this.cb.sourceDuration && this.cb.sourceDuration()) || 0;
    }
    isPaused() {
      return !(this.cb.roomPlaying && this.cb.roomPlaying());
    }
    isBuffering() {
      return !this.linked || this.video.readyState < 2;
    }
    play() {
      if (this.cb.request) this.cb.request('play');
      return Promise.resolve();
    }
    pause() {
      if (this.cb.request) this.cb.request('pause');
    }
    userSeek(t) {
      if (this.cb.request) this.cb.request('seek', Math.max(0, t));
    }
    seek() {}
    setRate() {}
    userSeekInProgress() {
      return false;
    }
    bufferedEnd() {
      return this.getTime();
    }
    audioMissing() {
      if (!this.stream || !this.linked) return null;
      return this.stream.getAudioTracks().length === 0;
    }
    _subtitleTime() {
      const t = this.getTime();
      return this.isPaused() ? t : Math.max(0, t - this.latency);
    }
    _renderNativeCues() {
      /* iPhone'un kendi tam ekranı canlı akışın zamanını bilmez */
    }
    destroy() {
      this.video.srcObject = null;
      super.destroy();
    }
  }

  // ---------------------------------------------------------------- YouTube

  // YT.PlayerState değerleri
  const YT_ENDED = 0;
  const YT_PLAYING = 1;
  const YT_PAUSED = 2;
  const YT_BUFFERING = 3;

  class YouTubePlayer {
    constructor(container, cb) {
      this.kind = 'youtube';
      this.supportsRate = false; // YouTube sadece 0.25'lik adımlarla hız değiştirir; sert seek kullanılır
      this.ready = false;
      this.cb = cb || {};
      this.state = -1;
      this.wantPlaying = false;
      this.internalUntil = 0;
      this.el = document.createElement('div');
      this.wrap = document.createElement('div');
      this.wrap.className = 'yt-wrap';
      this.wrap.appendChild(this.el);
      container.appendChild(this.wrap);
    }

    async load({ videoId }) {
      const YT = await loadYouTubeApi();
      if (this.destroyed) return;
      await new Promise((resolve) => {
        this.player = new YT.Player(this.el, {
          videoId,
          width: '100%',
          height: '100%',
          // fs: Kendi tam ekran düğmemiz (sohbet balonları görünsün diye) bölüm tam ekranı gerektirir. iPhone'da bu
          // yok; orada YouTube'un kendi tam ekran düğmesini açık bırakırız, yoksa video hiç tam ekran olamaz.
          playerVars: { playsinline: 1, rel: 0, fs: canElementFullscreen() ? 0 : 1, modestbranding: 1, origin: location.origin },
          events: {
            onReady: () => {
              if (this.destroyed) return;
              this.ready = true;
              this._startSeekWatcher();
              resolve();
              this.cb.onReady && this.cb.onReady();
            },
            onStateChange: (e) => this._onState(e.data),
            onError: (e) => this.cb.onError && this.cb.onError(ytErrorText(e.data)),
          },
        });
      });
    }

    _onState(s) {
      this.state = s;
      if (s === YT_PLAYING) {
        // YouTube, başlamamış videoda seekTo çağrılınca kendiliğinden oynamaya başlar.
        // Senkronizasyon için yaptığımız seek'ten kaynaklanıyorsa geri durdur ve kimseye bildirme.
        if (!this.wantPlaying && performance.now() < this.internalUntil) {
          this.player.pauseVideo();
          return;
        }
        this.wantPlaying = true;
        this.cb.onPlay && this.cb.onPlay();
      } else if (s === YT_PAUSED || s === YT_ENDED) {
        this.wantPlaying = false;
        this.cb.onPause && this.cb.onPause();
        if (s === YT_ENDED && this.cb.onEnded) this.cb.onEnded();
      }
    }

    /** YouTube seek olayı yayınlamaz; zaman sıçramalarını izleyerek kullanıcı seek'lerini yakalarız. */
    _startSeekWatcher() {
      let lastT = this.getTime();
      let lastAt = performance.now();
      this.watcher = setInterval(() => {
        const t = this.getTime();
        const at = performance.now();
        const advancing = this.state === YT_PLAYING;
        const predicted = lastT + (advancing ? (at - lastAt) / 1000 : 0);
        if (Math.abs(t - predicted) > 1.2 && at > this.internalUntil) {
          this.cb.onSeek && this.cb.onSeek();
        }
        lastT = t;
        lastAt = at;
      }, 400);
    }

    play() {
      this.wantPlaying = true;
      this.player.playVideo();
    }
    userSeek(t) {
      this.player.seekTo(Math.max(0, t), true); // seek izleyicisi yakalar ve herkese yayar
    }
    toggleMute() {
      if (this.player.isMuted()) this.player.unMute();
      else this.player.mute();
      return !this.player.isMuted();
    }
    audioMissing() {
      return null;
    }
    userSeekInProgress() {
      return false;
    }
    pause() {
      this.wantPlaying = false;
      this.player.pauseVideo();
    }
    seek(t) {
      this.internalUntil = performance.now() + 1500;
      this.player.seekTo(t, true);
    }
    getTime() {
      return (this.player && this.player.getCurrentTime && this.player.getCurrentTime()) || 0;
    }
    getDuration() {
      return (this.player && this.player.getDuration && this.player.getDuration()) || 0;
    }
    isPaused() {
      return this.state !== YT_PLAYING && this.state !== YT_BUFFERING;
    }
    isBuffering() {
      return this.state === YT_BUFFERING;
    }
    setRate() {}

    destroy() {
      this.destroyed = true;
      clearInterval(this.watcher);
      try {
        if (this.player && this.player.destroy) this.player.destroy();
      } catch {
        /* yoksay */
      }
      this.wrap.remove();
    }
  }

  // ---------------------------------------------------------------- link çözümleme

  /** Kullanıcının yapıştırdığı metinden kaynak üretir. */
  function parseSourceInput(input) {
    const text = (input || '').trim();
    if (!text) return null;
    let u;
    try {
      u = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
      return null;
    }
    const host = u.hostname.replace(/^(www|m|music)\./, '');
    let videoId = null;
    if (host === 'youtu.be') videoId = u.pathname.split('/')[1];
    else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (u.pathname === '/watch') videoId = u.searchParams.get('v');
      else {
        const m = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/?#]+)/);
        if (m) videoId = m[1];
      }
    }
    if (videoId) {
      return /^[A-Za-z0-9_-]{11}$/.test(videoId) ? { type: 'youtube', videoId } : null;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    // Dropbox paylaşım linklerini doğrudan indirme linkine çevir
    if (/(^|\.)dropbox\.com$/.test(u.hostname)) {
      u.searchParams.delete('dl');
      u.searchParams.set('raw', '1');
    }
    return { type: 'url', url: u.href };
  }

  global.WP = {
    Html5Player,
    LivePlayer,
    YouTubePlayer,
    parseSourceInput,
    toVtt,
    readSubtitleFile,
    openSubtitlesHash,
    canElementFullscreen,
    parseVtt,
    computeSync,
    ratioLabel,
    loadYouTubeApi,
  };
})(window);
