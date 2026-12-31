/*
 * Canlı paylaşım (WebRTC).
 *
 * Paylaşan kişinin tarayıcısı videoyu kendi oynatır; görüntü ve ses video öğesinden yakalanıp (captureStream)
 * her izleyiciye doğrudan gönderilir. Sunucu sadece bağlantı kurma mesajlarını (teklif / cevap / ICE) taşır,
 * video sunucudan geçmez.
 *
 * Mesajlar (sunucu "rtc" olayıyla aktarır). sid: canlı kaynağın kimliği, pid: izleyicinin bağlantı kimliği
 * (sunucu bağlantısı yenilense de aynı kalır), n: teklif numarası (eski teklife gelen cevaplar karışmasın).
 *   izleyici → yayıncı : want {pid}            yayıncı → izleyici : offer {pid, n, sdp}
 *   izleyici → yayıncı : answer {pid, n, sdp}  iki yönde          : ice {pid, n, candidate}
 *   yayıncı → izleyici : restart               (yayın yeniden hazır; tekrar bağlan)
 *   izleyici → yayıncı : hello {pid}           (sunucu bağlantım yenilendi, yeni adresim bu)
 *   izleyici → yayıncı : bye {pid}
 */
(function (global) {
  'use strict';

  const AUDIO_MAX_BITRATE = 192_000;
  // Yayın kalitesi. bitrate izleyici başınadır (paylaşanın yükleme hızından gider); daha büyük videolar height'a
  // küçültülür (her izleyici için ayrı kodlanır; işlemciyi korur).
  const QUALITIES = {
    dusuk: { height: 480, bitrate: 1_000_000, fps: 30 },
    normal: { height: 720, bitrate: 2_500_000, fps: 30 },
    yuksek: { height: 1080, bitrate: 6_000_000, fps: 60 },
    orijinal: { height: Infinity, bitrate: 12_000_000, fps: 60 },
  };

  function canBroadcast() {
    if (typeof RTCPeerConnection === 'undefined' || typeof HTMLMediaElement === 'undefined') return false;
    const proto = HTMLMediaElement.prototype;
    return 'captureStream' in proto || 'mozCaptureStream' in proto;
  }

  function randomId() {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  /** Opus'u stereo ve yüksek bit hızıyla iste (WebRTC varsayılanı konuşma içindir: tek kanal, ~32 kbps). */
  function stereoOpus(sdp) {
    const m = /a=rtpmap:(\d+) opus\/48000\/2/i.exec(sdp);
    if (!m) return sdp;
    const pt = m[1];
    const extra = ['stereo=1', 'sprop-stereo=1', `maxaveragebitrate=${AUDIO_MAX_BITRATE}`];
    const re = new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`);
    if (re.test(sdp)) {
      return sdp.replace(re, (_, params) => {
        const kept = params.split(';').filter((p) => p && !/^\s*(stereo|sprop-stereo|maxaveragebitrate)=/.test(p));
        return `a=fmtp:${pt} ${[...kept, ...extra].join(';')}`;
      });
    }
    return sdp.replace(m[0], `${m[0]}\r\na=fmtp:${pt} ${extra.join(';')}`);
  }

  // ---------------------------------------------------------------- yayıncı

  class LiveBroadcaster {
    /**
     * @param {object} o
     * @param {HTMLVideoElement} o.video  Paylaşanın oynattığı video
     * @param {string} o.sourceId
     * @param {'dusuk'|'normal'|'yuksek'|'orijinal'} [o.quality]
     * @param {RTCIceServer[]} o.iceServers
     * @param {(to: string, data: object) => void} o.send
     * @param {() => void} [o.onChange]     İzleyici bağlantıları değişti
     * @param {() => void} [o.onConnected]  Bir izleyici bağlandı (video duraklatılmışsa bir kare göndermek için)
     */
    constructor(o) {
      this.o = o;
      this.sourceId = o.sourceId;
      this.quality = QUALITIES[o.quality] || QUALITIES.normal;
      this.peers = new Map(); // pid -> { pc, to, n, pending: [] }
      this.seq = 0;
      this.closed = false;
      const v = o.video;
      if (v.captureStream) {
        this.stream = v.captureStream();
      } else {
        this.stream = v.mozCaptureStream();
        // Firefox'ta yakalanan ses hoparlöre gitmez; paylaşan da duysun diye ayrıca çalınır (ses seviyesi buna uygulanır)
        this.monitorAudio = new Audio();
        this.monitorAudio.srcObject = this.stream;
        this.monitorAudio.play().catch(() => {});
      }
      // Videonun parçaları sonradan gelirse (ör. ses) izleyiciler yeniden bağlansın
      this._onAddTrack = () => {
        clearTimeout(this.addTimer);
        this.addTimer = setTimeout(() => this.restartAll(), 500);
      };
      this.stream.addEventListener('addtrack', this._onAddTrack);
    }

    get viewerCount() {
      let n = 0;
      for (const p of this.peers.values()) if (p.pc.connectionState === 'connected') n++;
      return n;
    }

    /** Videonun kendi sesi çözülemiyorsa yayına bu ses verilir (bu bilgisayarda çevrilen ses). */
    setAudioTrack(track) {
      this.audioTrack = track;
      this.restartAll();
    }

    /** Bu kişilere "yayın hazır, bağlanın" de (yayın geç hazır olduysa / yeniden başladıysa). */
    announce(userIds) {
      for (const id of userIds) this.o.send(id, { type: 'restart', sid: this.sourceId });
    }

    restartAll() {
      if (this.closed) return;
      this.announce([...new Set([...this.peers.values()].map((p) => p.to))]);
    }

    async handle(from, data) {
      if (this.closed || !data || data.sid !== this.sourceId || typeof data.pid !== 'string') return;
      if (data.type === 'want') return this._connect(data.pid, from);
      const peer = this.peers.get(data.pid);
      if (!peer) return;
      peer.to = from; // izleyicinin sunucu bağlantısı yenilenmiş olabilir
      if (data.type === 'bye') return this._close(data.pid);
      if (data.n !== peer.n) return; // eski teklife ait (ya da "hello")
      try {
        if (data.type === 'answer' && typeof data.sdp === 'string' && !peer.pc.remoteDescription) {
          await peer.pc.setRemoteDescription({ type: 'answer', sdp: stereoOpus(data.sdp) });
          for (const c of peer.pending.splice(0)) await peer.pc.addIceCandidate(c).catch(() => {});
        } else if (data.type === 'ice' && data.candidate) {
          if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.candidate).catch(() => {});
          else peer.pending.push(data.candidate);
        }
      } catch {
        if (this.peers.get(data.pid) === peer) this._close(data.pid);
      }
    }

    async _connect(pid, to) {
      this._close(pid, true);
      const pc = new RTCPeerConnection({ iceServers: this.o.iceServers || [] });
      const n = ++this.seq;
      const peer = { pc, to, n, pending: [] };
      this.peers.set(pid, peer);
      const tracks = this.audioTrack ? [...this.stream.getVideoTracks(), this.audioTrack] : this.stream.getTracks();
      for (const track of tracks) {
        if (track.kind === 'video' && 'contentHint' in track) track.contentHint = 'motion';
        pc.addTrack(track, this.stream);
      }
      pc.onicecandidate = (e) => {
        if (e.candidate) this.o.send(peer.to, { type: 'ice', sid: this.sourceId, pid, n, candidate: e.candidate.toJSON() });
      };
      pc.onconnectionstatechange = () => {
        const st = pc.connectionState;
        if (st === 'connected') {
          this._tune(pc);
          if (this.o.onConnected) this.o.onConnected();
        }
        if ((st === 'failed' || st === 'closed') && this.peers.get(pid) === peer) this._close(pid);
        if (this.o.onChange) this.o.onChange();
      };
      try {
        await pc.setLocalDescription(await pc.createOffer());
        if (this.peers.get(pid) !== peer) return;
        this.o.send(peer.to, { type: 'offer', sid: this.sourceId, pid, n, sdp: pc.localDescription.sdp });
      } catch {
        if (this.peers.get(pid) === peer) this._close(pid);
      }
    }

    /** İzleyici başına yaklaşık yükleme hızı (Mbit/sn). */
    get uploadMbps() {
      return (this.quality.bitrate + AUDIO_MAX_BITRATE) / 1e6;
    }

    /** Yayın sürerken kaliteyi değiştir (bağlantılar yeniden kurulmaz). */
    setQuality(name) {
      this.quality = QUALITIES[name] || QUALITIES.normal;
      for (const p of this.peers.values()) if (p.pc.connectionState === 'connected') this._tune(p.pc);
    }

    /** Kaliteyi sınırla (varsayılan 720p, izleyici başına ~2.5 Mbit/sn görüntü + 192 kbit/sn stereo ses). */
    async _tune(pc) {
      const v = this.o.video;
      const q = this.quality;
      const scale = v.videoHeight > q.height ? v.videoHeight / q.height : 1;
      for (const sender of pc.getSenders()) {
        if (!sender.track) continue;
        const p = sender.getParameters();
        if (!p.encodings || !p.encodings.length) p.encodings = [{}];
        if (sender.track.kind === 'video') {
          p.encodings[0].maxBitrate = q.bitrate;
          p.encodings[0].scaleResolutionDownBy = scale;
          p.encodings[0].maxFramerate = q.fps;
        } else {
          p.encodings[0].maxBitrate = AUDIO_MAX_BITRATE;
        }
        try {
          await sender.setParameters(p);
        } catch {
          /* tarayıcı bu ayarı desteklemiyor: varsayılanlarla devam */
        }
      }
    }

    _close(pid, quiet) {
      const peer = this.peers.get(pid);
      if (!peer) return;
      this.peers.delete(pid);
      peer.pc.onconnectionstatechange = null;
      peer.pc.onicecandidate = null;
      peer.pc.close();
      if (!quiet && this.o.onChange) this.o.onChange();
    }

    close() {
      this.closed = true;
      clearTimeout(this.addTimer);
      this.stream.removeEventListener('addtrack', this._onAddTrack);
      for (const pid of [...this.peers.keys()]) this._close(pid, true);
      if (this.monitorAudio) {
        this.monitorAudio.pause();
        this.monitorAudio.srcObject = null;
      }
      for (const t of this.stream.getTracks()) t.stop();
    }
  }

  // ---------------------------------------------------------------- izleyici

  class LiveReceiver {
    /**
     * @param {object} o
     * @param {string} o.sourceId
     * @param {RTCIceServer[]} o.iceServers
     * @param {(to: string, data: object) => void} o.send
     * @param {(stream: MediaStream) => void} o.onStream
     * @param {(state: 'waiting'|'connecting'|'connected'|'slow'|'failed') => void} o.onState
     */
    constructor(o) {
      this.o = o;
      this.sourceId = o.sourceId;
      this.pid = randomId();
      this.sharerId = null;
      this.pc = null;
      this.n = null;
      this.pending = [];
      this.timer = null;
      this.attempts = 0;
      this.offerAt = 0;
      this.closed = false;
      this.state = 'waiting';
    }

    get connected() {
      return Boolean(this.pc && this.pc.connectionState === 'connected');
    }

    _setState(s) {
      if (this.state === s) return;
      this.state = s;
      this.o.onState(s);
    }

    _send(data) {
      if (this.sharerId) this.o.send(this.sharerId, { ...data, sid: this.sourceId, pid: this.pid });
    }

    /**
     * Yayıncıyla bağlan (yayıncı değiştiyse). Bağlantı zaten kuruluysa korunur: yayıncının sadece sunucu bağlantısı
     * yenilenmiş olabilir (yeni kimlik, aynı sekme). Yayıncı gerçekten değiştiyse eski bağlantı kopunca yenisi kurulur.
     */
    connect(sharerId) {
      if (this.closed) return;
      if (!sharerId) {
        this.sharerId = null;
        clearTimeout(this.timer);
        if (!this.connected) this._setState('waiting');
        return;
      }
      if (sharerId === this.sharerId) return;
      this.sharerId = sharerId;
      const st = this.pc && this.pc.connectionState;
      if (st === 'connected' || st === 'connecting') return this._arm(8000);
      this.attempts = 0;
      this._want();
    }

    /** Sunucu bağlantımız yenilendiyse yayıncı yeni adresimizi öğrensin. */
    hello() {
      if (this.connected) this._send({ type: 'hello' });
    }

    _want() {
      if (this.closed || !this.sharerId) return;
      this.attempts++;
      this._send({ type: 'want' });
      this._setState(this.attempts > 2 ? 'slow' : 'connecting');
      this._arm(Math.min(30_000, 8_000 * this.attempts));
    }

    /** Cevap / bağlantı gelmezse tekrar iste (bağlantı kurulmaya devam ediyorsa biraz daha bekle). */
    _arm(ms) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        if (this.closed || this.connected) return;
        if (this.pc && this.pc.connectionState === 'connecting' && Date.now() - this.offerAt < 25_000) return this._arm(3000);
        this._want();
      }, ms);
    }

    async handle(from, data) {
      if (this.closed || !data || data.sid !== this.sourceId || from !== this.sharerId) return;
      if (data.type === 'restart') {
        this.attempts = 0;
        return this._want();
      }
      if (data.pid !== this.pid) return;
      if (data.type === 'offer' && typeof data.sdp === 'string') return this._answer(data.n, data.sdp);
      if (data.type === 'ice' && data.candidate && this.pc && data.n === this.n) {
        if (this.pc.remoteDescription) await this.pc.addIceCandidate(data.candidate).catch(() => {});
        else this.pending.push(data.candidate);
      }
    }

    _closePc() {
      if (!this.pc) return;
      this.pc.onconnectionstatechange = null;
      this.pc.onicecandidate = null;
      this.pc.ontrack = null;
      this.pc.close();
      this.pc = null;
    }

    async _answer(n, sdp) {
      this._closePc();
      const pc = new RTCPeerConnection({ iceServers: this.o.iceServers || [] });
      this.pc = pc;
      this.n = n;
      this.pending = [];
      this.offerAt = Date.now();
      // Parçalar (görüntü, ses) ayrı ayrı gelir: hepsi gelince bu bağlantıya ait yeni bir akış olarak ver.
      // (Tarayıcının verdiği akış nesnesi bağlantılar arasında paylaşılabiliyor; yeniden bağlanınca karışmasın.)
      pc.ontrack = () => {
        if (this.pc !== pc) return;
        clearTimeout(this.trackTimer);
        this.trackTimer = setTimeout(() => {
          if (this.pc !== pc) return;
          const tracks = pc
            .getReceivers()
            .map((r) => r.track)
            .filter((t) => t && t.readyState === 'live');
          if (tracks.length) this.o.onStream(new MediaStream(tracks));
        }, 0);
      };
      pc.onicecandidate = (e) => {
        if (e.candidate && this.pc === pc) this._send({ type: 'ice', n, candidate: e.candidate.toJSON() });
      };
      pc.onconnectionstatechange = () => {
        if (this.pc !== pc || this.closed) return;
        const st = pc.connectionState;
        if (st === 'connected') {
          clearTimeout(this.timer);
          this.attempts = 0;
          this._setState('connected');
        } else if (st === 'failed') {
          this._setState('failed');
          this._arm(2000);
        } else if (st === 'disconnected') {
          // Kısa kopmalar kendiliğinden düzelir; 5 sn sürerse yeniden bağlan
          this._setState('failed');
          this._arm(5000);
        }
      };
      try {
        await pc.setRemoteDescription({ type: 'offer', sdp });
        const answer = await pc.createAnswer();
        try {
          await pc.setLocalDescription({ type: 'answer', sdp: stereoOpus(answer.sdp) });
        } catch {
          await pc.setLocalDescription(answer);
        }
        for (const c of this.pending.splice(0)) await pc.addIceCandidate(c).catch(() => {});
        if (this.pc === pc) this._send({ type: 'answer', n, sdp: pc.localDescription.sdp });
      } catch {
        if (this.pc === pc) {
          this._setState('failed');
          this._arm(3000);
        }
      }
    }

    /** Görüntünün yayıncının oynatıcısının ne kadar gerisinden geldiği (sn; tahmini). */
    async measureDelay() {
      const pc = this.pc;
      if (!pc || pc.connectionState !== 'connected') return null;
      const stats = await pc.getStats();
      let jitter = null;
      let rtt = null;
      stats.forEach((r) => {
        if (r.type === 'inbound-rtp' && r.kind === 'video' && r.jitterBufferEmittedCount) {
          const prev = this._jb;
          this._jb = { d: r.jitterBufferDelay, n: r.jitterBufferEmittedCount };
          jitter =
            prev && r.jitterBufferEmittedCount > prev.n
              ? (r.jitterBufferDelay - prev.d) / (r.jitterBufferEmittedCount - prev.n)
              : r.jitterBufferDelay / r.jitterBufferEmittedCount;
        }
        if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded' && r.currentRoundTripTime != null) {
          rtt = r.currentRoundTripTime;
        }
      });
      // + yakalama/kodlama/çözme için kabaca 60 ms
      return (jitter || 0) + (rtt || 0) / 2 + 0.06;
    }

    close() {
      if (this.closed) return;
      this._send({ type: 'bye' });
      this.closed = true;
      clearTimeout(this.timer);
      clearTimeout(this.trackTimer);
      this._closePc();
    }
  }

  global.WPLive = { LiveBroadcaster, LiveReceiver, canBroadcast, stereoOpus };
})(window);
