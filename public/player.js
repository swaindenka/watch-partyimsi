'use strict';

/*
 * Oynatıcı adaptörleri. Hepsi aynı arayüzü sunar:
 *   load(src) -> Promise, play() -> Promise|void, pause(), seek(t),
 *   getTime(), getDuration(), isPaused(), isBuffering(), setRate(r), destroy()
 *   ready (bool), kind ('html5' | 'youtube'), supportsRate (bool)
 * Kullanıcının kendi yaptığı işlemler callback'lerle bildirilir:
 *   onReady, onPlay, onPause, onSeek, onError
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
      hlsPromise = loadScript('https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js')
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
    const clean = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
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
      this.internalSeek = false;
      this.buffering = false;

      const v = document.createElement('video');
      v.controls = true;
      v.playsInline = true;
      v.preload = 'auto';
      // Tam ekranı kendi düğmemizle sarmalayıcıya uyguluyoruz (sohbet balonları görünsün diye).
      v.setAttribute('controlsList', 'nofullscreen noremoteplayback');
      v.disablePictureInPicture = false;
      container.appendChild(v);
      this.video = v;
      // Kişisel ses seviyesi (her yeni videoda sıfırlanmasın)
      const vol = Number(localStorage.getItem('wp:volume'));
      if (Number.isFinite(vol) && vol >= 0 && vol <= 1 && localStorage.getItem('wp:volume') !== null) v.volume = vol;
      v.muted = localStorage.getItem('wp:muted') === '1';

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
      on('seeked', () => {
        if (this.internalSeek) {
          this.internalSeek = false;
          return;
        }
        this.cb.onSeek && this.cb.onSeek();
      });
      on('waiting', () => (this.buffering = true));
      on('playing', () => (this.buffering = false));
      on('canplay', () => (this.buffering = false));
      on('error', () => this.cb.onError && this.cb.onError(mediaErrorText(v.error)));
      on('volumechange', () => {
        localStorage.setItem('wp:volume', String(v.volume));
        localStorage.setItem('wp:muted', v.muted ? '1' : '0');
      });
    }

    /**
     * Tarayıcı videonun sesini çözebiliyor mu? (MKV'lerdeki AC3/DTS ses Chrome/Firefox'ta çalmaz, video sessiz oynar.)
     * true: ses yok/çözülemiyor, false: ses var, null: bu tarayıcıda anlaşılamıyor.
     */
    audioMissing() {
      const v = this.video;
      if (typeof v.mozHasAudio === 'boolean') return !v.mozHasAudio;
      if (typeof v.webkitAudioDecodedByteCount === 'number') return v.webkitAudioDecodedByteCount === 0;
      return null;
    }

    /** Kullanıcının kendi sarması gibi davranır (herkese yayılır). */
    userSeek(t) {
      this.video.currentTime = Math.max(0, t);
    }
    toggleMute() {
      this.video.muted = !this.video.muted;
      return this.video.muted;
    }

    async load(src) {
      const v = this.video;
      if (src.file) {
        this.objectUrl = URL.createObjectURL(src.file);
        v.src = this.objectUrl;
        return;
      }
      if (isHlsUrl(src.url) && !v.canPlayType('application/vnd.apple.mpegurl')) {
        const Hls = await loadHls();
        if (this.destroyed) return;
        if (!Hls.isSupported()) throw new Error('Bu tarayıcı HLS (.m3u8) oynatmayı desteklemiyor.');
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
      this.internalSeek = true;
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
      return this.buffering || this.video.seeking || this.video.readyState < 3;
    }
    setRate(r) {
      if (Math.abs(this.video.playbackRate - r) > 0.001) this.video.playbackRate = r;
    }

    /**
     * Altyazıyı yükler. Satırlar (cue) programatik eklenir; böylece zamanlama (kaydırma / FPS oranı)
     * dosyayı yeniden yüklemeden anında değiştirilebilir.
     * @param {{offset:number, ratio:number}} [sync] video_zamanı = altyazı_zamanı * ratio + offset
     */
    setSubtitles(vttText, label, visible = true, sync) {
      this.subCues = parseVtt(vttText);
      this.subSync = sync || { offset: 0, ratio: 1 };
      this.subVisible = visible;
      if (!this.subTrack) this.subTrack = this.video.addTextTrack('subtitles', 'Altyazı', 'tr');
      this._renderSubtitleCues();
    }

    setSubtitleSync(sync) {
      this.subSync = sync || { offset: 0, ratio: 1 };
      this._renderSubtitleCues();
    }

    _renderSubtitleCues() {
      const t = this.subTrack;
      if (!t) return;
      t.mode = 'hidden'; // "disabled" iken cues listesine erişilemez
      for (const c of Array.from(t.cues || [])) t.removeCue(c);
      const offset = Number(this.subSync.offset) || 0;
      const ratio = Number(this.subSync.ratio) || 1;
      for (const c of this.subCues || []) {
        const end = c.end * ratio + offset;
        if (end <= 0) continue;
        t.addCue(new VTTCue(Math.max(0, c.start * ratio + offset), end, c.text));
      }
      t.mode = this.subVisible ? 'showing' : 'hidden';
    }

    setSubtitlesVisible(visible) {
      this.subVisible = visible;
      if (this.subTrack && this.subCues) this.subTrack.mode = visible ? 'showing' : 'hidden';
    }

    clearSubtitles() {
      this.subCues = null;
      const t = this.subTrack;
      if (!t) return;
      t.mode = 'hidden';
      for (const c of Array.from(t.cues || [])) t.removeCue(c);
      t.mode = 'disabled';
    }

    enterNativeFullscreen() {
      if (this.video.webkitEnterFullscreen) this.video.webkitEnterFullscreen();
    }

    destroy() {
      this.destroyed = true;
      for (const [ev, fn] of this._listeners) this.video.removeEventListener(ev, fn);
      if (this.hls) this.hls.destroy();
      this.video.pause();
      this.video.removeAttribute('src');
      this.video.load();
      this.video.remove();
      if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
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
          playerVars: { playsinline: 1, rel: 0, fs: 0, modestbranding: 1, origin: location.origin },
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
    YouTubePlayer,
    parseSourceInput,
    toVtt,
    readSubtitleFile,
    openSubtitlesHash,
    parseVtt,
    computeSync,
    ratioLabel,
    loadYouTubeApi,
  };
})(window);
