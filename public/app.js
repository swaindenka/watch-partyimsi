'use strict';

(function () {
  const {
    Html5Player,
    LivePlayer,
    YouTubePlayer,
    parseSourceInput,
    toVtt,
    readSubtitleFile,
    openSubtitlesHash,
    computeSync,
    ratioLabel,
    canElementFullscreen,
  } = window.WP;
  const { LiveBroadcaster, LiveReceiver, canBroadcast } = window.WPLive;
  const $ = (sel) => document.querySelector(sel);

  // ------------------------------------------------------------------ ayarlar
  const SYNC_INTERVAL_MS = 500; // ne sıklıkla kayma kontrolü yapılır
  const RATE_DRIFT = 0.15; // bu kadar (sn) kayma olursa hız ile yumuşakça yakala
  const HARD_DRIFT_HTML5 = 1.5; // bundan fazlaysa doğrudan atla
  const HARD_DRIFT_YT = 1.0;
  const USER_SEEK_THRESHOLD = 1.0; // kullanıcı seek'i saymak için gereken minimum fark

  // ------------------------------------------------------------------ durum
  const state = {
    roomId: null,
    name: '',
    me: null,
    hostId: null,
    controlMode: 'everyone',
    users: [],
    source: null,
    pb: null, // { playing, time, updatedAt (sunucu ms) }
    clockOffset: 0, // sunucuSaati - yerelSaat (ms)
    clockRtt: Infinity,
    player: null,
    playerSourceId: null,
    localFile: null,
    subtitle: null, // odada paylaşılan altyazı: { id, sourceId, label, vtt, by }
    subtitleHidden: false, // kişisel tercih: altyazıyı sadece kendi ekranında gizle
    subtitleLang: 'tr', // odanın altyazı dili (otomatik arama bu dilde yapılır)
    features: {}, // sunucunun açık özellikleri: { opensubtitles }
    languages: {}, // dil kodu -> Türkçe adı
    blocked: false,
    lastPlayAttempt: 0,
    lastHardSeek: 0,
    replaced: false,
    joining: false,
    playerError: null, // oynatıcı hata verdiyse mesajı
    lastDrift: null, // son ölçülen senkron farkı (sn)
    waitForAll: true, // oda ayarı: yavaş olanı bekle
    statusSent: null, // sunucuya en son bildirilen durum
    bufferingSince: 0,
    audioWarned: false,
    // canlı paylaşım
    sharerId: null, // yayını yapan kullanıcının kimliği (odadan)
    liveFile: null, // canlı paylaştığım dosya (sadece paylaşanın sekmesinde)
    liveRole: null, // 'sharer' | 'viewer' | null
    broadcaster: null,
    receiver: null,
    liveState: null, // izleyicinin bağlantı durumu
    claimingAt: 0,
  };

  const clientId = getClientId();
  const socket = io({ autoConnect: false, transports: ['websocket', 'polling'] });

  function getClientId() {
    // sessionStorage: sekmeye özel, sayfa yenilense de kalır (oda sahipliği korunur).
    let id = sessionStorage.getItem('wp:clientId');
    if (!id) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      sessionStorage.setItem('wp:clientId', id);
    }
    return id;
  }

  function newRoomCode() {
    const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  }

  const serverNow = () => Date.now() + state.clockOffset;
  const isHost = () => state.me && state.hostId === state.me.id;
  const canControl = () => state.controlMode === 'everyone' || isHost();

  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? `${h}:` : '') + `${mm}:${String(s).padStart(2, '0')}`;
  }

  function fmtSize(bytes) {
    if (!bytes && bytes !== 0) return '';
    const gb = bytes / 1024 ** 3;
    return gb >= 1 ? `${gb.toFixed(2)} GB` : `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  }

  // ------------------------------------------------------------------ ekranlar

  function showHome(error) {
    $('#room').hidden = true;
    $('#home').hidden = false;
    const err = $('#homeError');
    err.hidden = !error;
    err.textContent = error || '';
  }

  function showRoom() {
    $('#home').hidden = true;
    $('#room').hidden = false;
    $('#roomCode').textContent = state.roomId;
    document.title = `🍿 ${state.roomId} — Watch Party`;
  }

  function initHome() {
    const saved = localStorage.getItem('wp:name') || '';
    $('#nameInput').value = saved;
    const m = location.pathname.match(/^\/r\/([a-z0-9]{4,32})\/?$/i);
    if (m) {
      const code = m[1].toLowerCase();
      $('#codeInput').value = code;
      const note = $('#inviteNote');
      note.hidden = false;
      note.textContent = `📨 "${code}" odasına davet edildin. Adını yaz ve Katıl'a bas.`;
      $('#joinBtn').classList.add('primary');
      (saved ? $('#joinBtn') : $('#nameInput')).focus();
    } else {
      $('#nameInput').focus();
    }
  }

  function readName() {
    const name = $('#nameInput').value.trim().slice(0, 24);
    if (name) localStorage.setItem('wp:name', name);
    return name || 'Misafir';
  }

  function enterRoom(code) {
    state.roomId = code;
    state.name = readName();
    state.replaced = false;
    history.replaceState(null, '', `/r/${code}`);
    showRoom();
    if (socket.connected) sendJoin();
    else socket.connect();
  }

  $('#createBtn').addEventListener('click', () => enterRoom(newRoomCode()));
  $('#joinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    let code = $('#codeInput').value.trim();
    // Tam link yapıştırıldıysa kodu çıkar
    const fromLink = code.match(/\/r\/([a-z0-9]{4,32})/i);
    if (fromLink) code = fromLink[1];
    code = code.toLowerCase();
    if (!/^[a-z0-9]{4,32}$/.test(code)) return showHome('Oda kodu 4-32 karakter, sadece harf ve rakam olmalı.');
    enterRoom(code);
  });

  $('#leaveBtn').addEventListener('click', () => {
    socket.emit('leave');
    resetRoomState();
    history.replaceState(null, '', '/');
    $('#inviteNote').hidden = true;
    $('#codeInput').value = '';
    showHome();
  });

  function resetRoomState() {
    destroyPlayer();
    Object.assign(state, {
      roomId: null,
      me: null,
      hostId: null,
      users: [],
      source: null,
      pb: null,
      playerSourceId: null,
      localFile: null,
      liveFile: null,
      sharerId: null,
      subtitle: null,
      subtitleHidden: false,
      statusSent: null,
    });
    $('#messages').innerHTML = '';
    showOverlay(null);
  }

  // ------------------------------------------------------------------ bağlantı

  function setConn(text, cls) {
    const el = $('#connInfo');
    el.textContent = text;
    el.className = `conn ${cls || ''}`;
  }

  socket.on('connect', () => {
    setConn('● bağlı', 'ok');
    syncClock();
    if (state.roomId && !state.replaced) sendJoin();
  });
  socket.on('disconnect', () => {
    state.joining = false; // yarım kalan katılma isteğinin cevabı gelmeyecek
    setConn('● bağlantı koptu, yeniden bağlanılıyor…', 'bad');
  });
  socket.on('connect_error', () => setConn('● sunucuya ulaşılamıyor…', 'bad'));

  function sendJoin() {
    if (state.joining) return;
    state.joining = true;
    socket.emit('join', { roomId: state.roomId, name: state.name, clientId }, (res) => {
      state.joining = false;
      if (!res || res.error) {
        resetRoomState();
        showHome((res && res.error) || 'Odaya katılınamadı.');
        return;
      }
      state.me = res.you;
      state.statusSent = null; // yeni bağlantıda durumu yeniden bildir
      // Kabaca saat farkı (syncClock daha hassasını hesaplar)
      if (!Number.isFinite(state.clockRtt)) state.clockOffset = res.room.serverNow - Date.now();
      renderReactions(res.reactions || []);
      state.features = res.features || {};
      state.languages = res.languages || {};
      renderLanguageOptions();
      renderMessages(res.messages || []);

      // Sunucu yeniden başlamış (oda boş ve yeni) ama bizde izlenen bir şey var: odayı geri kur
      if (res.created && !res.room.source && state.source) {
        socket.emit('restore', buildRestorePayload(), (r) => finishJoin((r && r.room) || res.room));
        return;
      }
      finishJoin(res.room);
    });
  }

  function finishJoin(room) {
    applyMeta(room);
    applySource(room.source, room.playback, room.subtitle);
    if (state.receiver) state.receiver.hello(); // sunucu bağlantımız yenilendiyse yayıncı yeni adresimizi bilsin
  }

  function buildRestorePayload() {
    const p = state.player;
    const pb = state.pb || { playing: false };
    // Bağlantı yokken de herkes eski saate göre senkron oynamaya devam etti; kaldığımız yeri koru
    const time = p && p.ready ? p.getTime() : expectedTime();
    const sub = state.subtitle;
    return {
      source: state.source,
      playback: { playing: Boolean(pb.playing), time },
      subtitleLang: state.subtitleLang,
      subtitle: sub ? { id: sub.id, label: sub.label, vtt: sub.vtt, by: sub.by, auto: sub.auto, sync: sub.sync } : null,
    };
  }

  /** NTP benzeri: birkaç ölçüm yapıp en düşük gecikmeli olanı kullan. */
  async function syncClock() {
    const samples = [];
    for (let i = 0; i < 5 && socket.connected; i++) {
      const t0 = Date.now();
      const srv = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 3000);
        socket.emit('time', (now) => {
          clearTimeout(timer);
          resolve(now);
        });
      });
      const t1 = Date.now();
      if (typeof srv === 'number') samples.push({ rtt: t1 - t0, offset: srv - (t0 + t1) / 2 });
    }
    if (!samples.length) return;
    samples.sort((a, b) => a.rtt - b.rtt);
    state.clockOffset = samples[0].offset;
    state.clockRtt = samples[0].rtt;
  }
  setInterval(() => socket.connected && syncClock(), 30_000);

  // ------------------------------------------------------------------ sunucu olayları

  socket.on('room', applyMeta);

  socket.on('source', ({ source, playback, by, byId }) => {
    if (state.me && byId !== state.me.id) toast(`🎬 ${by} yeni video açtı`);
    applySource(source, playback, null); // yeni videoda altyazı sıfırlanır
  });

  socket.on('subtitle', ({ subtitle, by, byId, auto }) => {
    setSubtitle(subtitle);
    if (auto) toast('💬 Altyazı otomatik bulundu ve eklendi (OpenSubtitles).', 5000);
    else if (state.me && byId === state.me.id) toast('💬 Altyazı odadaki herkese gönderildi.');
    else toast(`💬 ${by} altyazı ekledi`);
  });

  // Sunucuda ses çevirme durumu (AC3/E-AC3/DTS sesli linkler)
  socket.on('audiofix', ({ sourceId, audio }) => {
    if (!state.source || state.source.id !== sourceId) return;
    const prev = state.source.audio && state.source.audio.state;
    state.source.audio = audio;
    applyExternalAudio();
    if (audio.state === 'ready' && prev && prev !== 'ready') toast('🔊 Ses tamamen hazır.', 3000);
  });

  socket.on('subtitleSync', ({ subtitleId, sync, by, byId }) => {
    if (!state.subtitle || state.subtitle.id !== subtitleId) return;
    state.subtitle.sync = sync;
    applySubtitleToPlayer();
    if ($('#syncDialog').open) renderSyncDialog();
    if (state.me && byId !== state.me.id) toast(`⏱ ${by} altyazı zamanlamasını ayarladı (${describeSync(sync)})`);
  });

  socket.on('restored', (room) => {
    toast('♻️ Sunucu yeniden başlamıştı, oda kaldığı yerden geri yüklendi.', 5000);
    applySource(room.source, room.playback, room.subtitle);
  });

  socket.on('playback', ({ playback, action, by, byId, gaveUp }) => {
    state.pb = playback;
    reconcile(true);
    if (action === 'autopause') return toast(`⏳ ${by} yükleniyor, bekleniyor…`, 5000);
    if (action === 'livepause') return toast(`📡 ${by} ayrıldığı için yayın durduruldu.`, 6000);
    if (action === 'autoresume') {
      return toast(gaveUp ? `▶ ${gaveUp} çok uzun sürdü, beklemeden devam` : '▶ Herkes hazır, devam ediyoruz', 4000);
    }
    if (action && state.me && byId !== state.me.id) {
      const text =
        action === 'play'
          ? `▶ ${by} oynattı`
          : action === 'pause'
            ? `⏸ ${by} durdurdu (${fmtTime(playback.time)})`
            : `⏩ ${by} ${fmtTime(playback.time)} konumuna atladı`;
      toast(text);
    }
  });

  socket.on('chat', (msg) => {
    appendMessage(msg);
    if (document.fullscreenElement && !msg.system) toast(`💬 ${msg.name}: ${msg.text}`, 5000);
  });

  socket.on('react', ({ emoji, by }) => floatEmoji(emoji, by));

  // Canlı paylaşım bağlantı mesajları (yayıncı ↔ izleyici)
  socket.on('rtc', ({ from, data } = {}) => {
    if (state.broadcaster) state.broadcaster.handle(from, data);
    if (state.receiver) state.receiver.handle(from, data);
  });

  socket.on('replaced', () => {
    state.replaced = true;
    destroyPlayer();
    showOverlay('#replacedOverlay');
    setConn('● başka sekmede açık', 'bad');
  });

  $('#resumeHereBtn').addEventListener('click', () => {
    state.replaced = false;
    showOverlay(null);
    state.playerSourceId = null;
    sendJoin();
  });

  function applyMeta(meta) {
    state.hostId = meta.hostId;
    state.controlMode = meta.controlMode;
    if (meta.subtitleLang) state.subtitleLang = meta.subtitleLang;
    if (typeof meta.waitForAll === 'boolean') state.waitForAll = meta.waitForAll;
    state.users = meta.users;
    state.sharerId = meta.sharerId || null;
    renderUsers();
    renderControls();
    // Canlı paylaşımda yayıncı değişti / ayrıldı / geri geldi
    const s = state.source;
    if (s && s.type === 'live' && state.playerSourceId === s.id) setupLive();
    renderLiveInfo();
  }

  // ------------------------------------------------------------------ oynatıcı yönetimi

  function showOverlay(sel) {
    for (const id of ['#placeholder', '#filePrompt', '#livePrompt', '#errorOverlay', '#unlockOverlay', '#replacedOverlay']) {
      $(id).hidden = id !== sel;
    }
  }

  function showError(text) {
    state.playerError = text;
    $('#errorText').textContent = text;
    showOverlay('#errorOverlay');
  }

  function destroyPlayer() {
    if (state.broadcaster) state.broadcaster.close();
    if (state.receiver) state.receiver.close();
    state.broadcaster = null;
    state.receiver = null;
    state.liveRole = null;
    state.liveState = null;
    $('#liveNotice').hidden = true;
    if (state.player) state.player.destroy();
    state.player = null;
    state.blocked = false;
    state.playerError = null;
    state.audioWarned = false;
    $('#audioWarn').hidden = true;
    $('#playerHost').innerHTML = '';
  }

  function fileMatches(file, source) {
    return file && source && file.name === source.title && (source.size == null || file.size === source.size);
  }

  function applySource(source, playback, subtitle) {
    state.source = source;
    state.pb = playback;
    renderNowPlaying();
    renderUsers(); // durumlar ve canlı paylaşımın yayıncısı videoya göre gösterilir
    setSubtitle(subtitle);

    if (!source) {
      destroyPlayer();
      state.playerSourceId = null;
      showOverlay('#placeholder');
      return;
    }
    if (state.playerSourceId === source.id && (state.player || source.type === 'live')) {
      if (source.type === 'live') setupLive();
      reconcile(true);
      return;
    }

    destroyPlayer();
    state.playerSourceId = source.id;

    if (source.type === 'youtube') {
      createPlayer(YouTubePlayer, { videoId: source.videoId });
    } else if (source.type === 'url') {
      createPlayer(Html5Player, { url: source.url });
    } else if (source.type === 'file') {
      if (fileMatches(state.localFile, source)) {
        createPlayer(Html5Player, { file: state.localFile });
      } else {
        state.localFile = null;
        $('#fileTitle').textContent = `${source.title}${source.size ? ` (${fmtSize(source.size)})` : ''}`;
        showOverlay('#filePrompt');
      }
    } else if (source.type === 'live') {
      setupLive();
    }
  }

  // ---- canlı paylaşım

  const rtcIceServers = () => (state.features.rtc && state.features.rtc.iceServers) || [];
  const sendRtc = (to, data) => socket.connected && socket.emit('rtc', { to, data });

  /**
   * Canlı paylaşımda bu sekmenin rolünü belirler: yayıncı (dosyayı oynatıp herkese gönderir) ya da izleyici.
   * Odadaki yayıncı değiştikçe (ayrıldı, sayfayı yeniledi, başkası devraldı) tekrar çağrılır.
   */
  function setupLive() {
    const s = state.source;
    if (!s || s.type !== 'live' || state.replaced || !state.me) return;
    const mine = state.sharerId && state.sharerId === state.me.id;
    const haveFile = fileMatches(state.liveFile, s);
    if (mine && haveFile) return becomeSharer();
    if (mine) return showLivePrompt(); // sayfa yenilenmiş: dosya tarayıcının belleğinden çıktı
    if (!state.sharerId && haveFile) {
      claimLive(); // sunucu yeniden başlamış ya da yayını devralıyoruz
      if (state.liveRole === 'sharer') return;
    }
    becomeViewer();
  }

  function claimLive() {
    const s = state.source;
    if (!s || Date.now() - state.claimingAt < 4000) return;
    state.claimingAt = Date.now();
    socket.emit('live:claim', { sourceId: s.id }, (res) => {
      state.claimingAt = 0;
      if (res && res.error) toast(`⚠️ ${res.error}`, 6000);
    });
  }

  function becomeSharer() {
    const s = state.source;
    if (state.liveRole === 'sharer' && state.player && state.playerSourceId === s.id) return;
    destroyPlayer();
    state.playerSourceId = s.id;
    state.liveRole = 'sharer';
    createPlayer(Html5Player, { file: state.liveFile }); // hazır olunca yayın başlar (startBroadcast)
  }

  function showLivePrompt() {
    const s = state.source;
    if (state.liveRole === 'prompt') return;
    destroyPlayer();
    state.playerSourceId = s.id;
    state.liveRole = 'prompt';
    $('#liveTitle').textContent = `${s.title}${s.size ? ` (${fmtSize(s.size)})` : ''}`;
    showOverlay('#livePrompt');
  }

  function becomeViewer() {
    const s = state.source;
    if (state.liveRole !== 'viewer' || !state.player || state.playerSourceId !== s.id) {
      destroyPlayer();
      state.playerSourceId = s.id;
      state.liveRole = 'viewer';
      createPlayer(LivePlayer, {});
      const player = state.player;
      state.receiver = new LiveReceiver({
        sourceId: s.id,
        iceServers: rtcIceServers(),
        send: sendRtc,
        onStream: (stream) => {
          if (state.player !== player) return;
          player.attachStream(stream);
          state.lastPlayAttempt = 0;
          keepLivePlaying(player);
        },
        onState: (st) => {
          if (state.player !== player) return;
          state.liveState = st;
          player.setLinked(st === 'connected');
          renderLiveInfo();
        },
      });
      player.video.addEventListener('resize', renderLiveInfo); // ilk kare geldi
      state.liveState = 'waiting';
      state.lastDrift = null; // senkron farkı yayıncının oynatıcısında ölçülür
      $('#syncInfo').textContent = '';
    }
    state.receiver.connect(state.sharerId);
    renderLiveInfo();
  }


  /** Yayıncı: video hazır olunca yakalayıp izleyicilere göndermeye başla. */
  function startBroadcast(player) {
    const s = state.source;
    if (state.broadcaster || !player.video) return;
    try {
      state.broadcaster = new LiveBroadcaster({
        video: player.video,
        sourceId: s.id,
        iceServers: rtcIceServers(),
        send: sendRtc,
        onChange: renderLiveInfo,
        onConnected: () => {
          // Video durmuşsa yeni izleyiciye bir kare gitsin (yoksa siyah ekran görür)
          const p = state.player;
          if (p === player && p.video.paused) p.seek(p.getTime());
        },
      });
    } catch (err) {
      showError(`Bu tarayıcı videoyu canlı paylaşamıyor (${err.message}). Bilgisayarda Chrome, Edge ya da Firefox deneyin.`);
      return;
    }
    if (player.setMonitorAudio && state.broadcaster.monitorAudio) player.setMonitorAudio(state.broadcaster.monitorAudio);
    // Bekleyen izleyiciler bağlansın
    state.broadcaster.announce(state.users.filter((u) => u.id !== state.me.id).map((u) => u.id));
    renderLiveInfo();
  }

  /** İzleyici: canlı akış hep oynamalı (oda durmuşken paylaşanın durdurduğu kare görünür). */
  function keepLivePlaying(p) {
    const v = p.video;
    if (!v.srcObject || !v.paused || state.blocked) return;
    const now = performance.now();
    if (now - state.lastPlayAttempt < 1500) return;
    state.lastPlayAttempt = now;
    p.playStream().catch((err) => {
      if (err && err.name === 'NotAllowedError' && state.player === p) {
        state.blocked = true;
        showOverlay('#unlockOverlay');
      }
    });
  }

  /** İzleyicinin oynat / durdur / sarma isteği: odaya gider, yayıncının oynatıcısı uygular. */
  function requestPlayback(action, t) {
    if (!state.pb) return;
    if (!canControl()) return denyControl();
    const playing = state.pb.playing;
    if (action === 'play' && playing) return;
    if (action === 'pause' && !playing) return;
    const time = action === 'seek' ? t : expectedTime();
    state.pb = { playing: action === 'seek' ? playing : action === 'play', time, updatedAt: serverNow() };
    emit(action, { time });
    reconcile(true);
  }

  const liveSupported = canBroadcast();

  /** Durum satırı ve oynatıcı üstündeki canlı paylaşım bilgisi. */
  function renderLiveInfo() {
    const s = state.source;
    const info = $('#liveInfo');
    const notice = $('#liveNotice');
    if (!s || s.type !== 'live') {
      info.textContent = '';
      notice.hidden = true;
      return;
    }
    const sharer = state.users.find((u) => u.id === state.sharerId);
    if (state.liveRole === 'sharer') {
      const b = state.broadcaster;
      const others = Math.max(0, state.users.length - 1);
      info.textContent = b
        ? `📡 Canlı yayındasın · ${b.viewerCount}/${others} izleyici bağlı · bu sekmeyi kapatma`
        : '📡 yayın hazırlanıyor…';
      info.className = 'muted good';
      notice.hidden = true;
      return;
    }
    if (state.liveRole === 'prompt') {
      info.textContent = '📡 yayın durdu: dosyayı tekrar seç';
      info.className = 'muted warn';
      notice.hidden = true;
      return;
    }
    const st = state.liveState;
    const p = state.player;
    let text = '';
    if (!state.sharerId || !sharer) {
      text = '📡 Paylaşan kişi odada değil; geri gelip dosyasını seçince yayın devam eder.';
    } else if (st === 'connecting') {
      text = `📡 ${sharer.name} ile bağlantı kuruluyor…`;
    } else if (st === 'slow') {
      text =
        `📡 ${sharer.name} ile bağlantı kurulamıyor. Mobil veri ya da şirket/okul ağlarında doğrudan bağlantı engellenebilir; ` +
        'başka bir ağ deneyin (kalıcı çözüm için README: TURN).';
    } else if (st === 'failed') {
      text = `📡 ${sharer.name} ile bağlantı koptu, yeniden bağlanılıyor…`;
    } else if (st === 'connected' && p && p.video && !p.video.videoWidth) {
      // Bazı tarayıcılar (Firefox) video durmuşken kare göndermez
      text = `📡 ${sharer.name} ile bağlandın. Görüntü video oynatılınca gelecek.`;
    }
    $('#liveNoticeText').textContent = text;
    // Yayıncı yokken dosyası olan biri yayını devralabilir
    $('#liveTakeBtn').hidden = Boolean(state.sharerId) || !canControl() || !liveSupported;
    notice.hidden = !text;
    const delay = p && p.kind === 'live' && st === 'connected' ? p.latency : null;
    info.textContent = st === 'connected' ? `📡 ${sharer ? sharer.name : ''} canlı yayınlıyor · ~${(delay || 0).toFixed(1)} sn gecikme` : '';
    info.className = 'muted good';
  }

  // Yayın gecikmesini ölç (altyazı bu kadar geriden çizilir)
  setInterval(async () => {
    const p = state.player;
    const r = state.receiver;
    if (!p || p.kind !== 'live' || !r) return;
    try {
      const d = await r.measureDelay();
      if (d != null && state.player === p) p.latency = Math.min(2, Math.max(0.05, p.latency * 0.6 + d * 0.4));
    } catch {
      /* istatistik alınamadı */
    }
    renderLiveInfo();
  }, 3000);

  // ---- paylaşılan altyazı

  function setSubtitle(sub) {
    if (sub && (!state.source || sub.sourceId !== state.source.id)) sub = null;
    const changed = (sub && sub.id) !== (state.subtitle && state.subtitle.id);
    state.subtitle = sub || null;
    if (changed) state.subtitleHidden = false; // yeni altyazı gelince herkese göster
    applySubtitleToPlayer();
    renderSubtitleControls();
  }

  /** Odadaki altyazıyı (varsa) yerel oynatıcıya uygular; oynatıcı sonradan hazır olursa onReady tekrar çağırır. */
  function applySubtitleToPlayer() {
    const p = state.player;
    if (!p || !p.video || !p.ready) return;
    const sub = state.subtitle;
    if (sub && sub.sourceId === state.playerSourceId) {
      const syncKey = JSON.stringify(sub.sync || null);
      if (p.subtitleId !== sub.id) {
        p.setSubtitles(sub.vtt, sub.label, !state.subtitleHidden, sub.sync);
        p.subtitleId = sub.id;
        p.subtitleSyncKey = syncKey;
      } else {
        if (p.subtitleSyncKey !== syncKey) {
          p.setSubtitleSync(sub.sync);
          p.subtitleSyncKey = syncKey;
        }
        p.setSubtitlesVisible(!state.subtitleHidden);
      }
    } else if (p.subtitleId) {
      p.clearSubtitles();
      p.subtitleId = null;
    }
  }

  function renderSubtitleControls() {
    const s = state.source;
    const canUpload = canControl() && !!s && s.type !== 'youtube';
    $('#subBtn').classList.toggle('disabled', !canUpload);
    $('#subInput').disabled = !canUpload;
    const toggle = $('#subToggleBtn');
    toggle.hidden = !state.subtitle;
    toggle.textContent = state.subtitleHidden ? '💬 Altyazıyı göster' : '🙈 Altyazıyı gizle';
    const syncBtn = $('#subSyncBtn');
    syncBtn.hidden = !state.subtitle;
    syncBtn.disabled = !canUpload;
    if ((!state.subtitle || !canUpload) && $('#syncDialog').open) $('#syncDialog').close();
    const search = $('#subSearchBtn');
    search.hidden = !s || s.type === 'youtube'; // özellik kapalıysa da görünür; tıklayınca nedenini açıklar
    search.disabled = !canUpload;
    if (!canUpload && $('#subsDialog').open) $('#subsDialog').close();
    updateControls(); // CC düğmesi hemen güncellensin
  }

  function createPlayer(Klass, src) {
    showOverlay(null);
    state.playerError = null;
    state.audioWarned = false;
    $('#audioWarn').hidden = true;
    const player = new Klass($('#playerHost'), {
      onReady: () => {
        if (state.player !== player) return;
        if (state.liveRole === 'sharer') startBroadcast(player);
        applySubtitleToPlayer();
        applyExternalAudio();
        reconcile(true);
        offerResume();
      },
      onPlay: () => state.player === player && onLocalPlay(),
      onPause: () => state.player === player && onLocalPause(),
      onSeek: () => state.player === player && onLocalSeek(),
      onError: (text) => state.player === player && showError(text),
      // Canlı paylaşım izleyicisi (LivePlayer): zaman ve oynatma odadan okunur, istekler odaya gider
      roomTime: () => expectedTime(),
      roomPlaying: () => Boolean(state.pb && state.pb.playing),
      sourceDuration: () => (state.source && state.source.duration) || 0,
      request: (action, t) => state.player === player && requestPlayback(action, t),
    });
    state.player = player;
    if (player.video) {
      // Kontrol çubuğu (süre, oynat simgesi, yüklenen kısım) beklemeden güncellensin
      for (const ev of ['loadedmetadata', 'durationchange', 'play', 'pause', 'seeked', 'volumechange', 'progress', 'waiting', 'playing']) {
        player.video.addEventListener(ev, () => state.player === player && updateControls());
      }
    }
    updateControls();
    player.load(src).catch((err) => state.player === player && showError(err.message || String(err)));
  }

  /** Odanın durumuna göre videonun şu an olması gereken saniye. */
  function expectedTime() {
    const pb = state.pb;
    if (!pb) return 0;
    let t = pb.playing ? pb.time + (serverNow() - pb.updatedAt) / 1000 : pb.time;
    const dur = state.player && state.player.getDuration();
    if (dur) t = Math.min(t, dur);
    return Math.max(0, t);
  }

  function tryPlay() {
    const p = state.player;
    const now = performance.now();
    if (state.blocked || now - state.lastPlayAttempt < 1500) return;
    state.lastPlayAttempt = now;
    const result = p.play();
    if (result && typeof result.catch === 'function') {
      result.catch((err) => {
        if (err && err.name === 'NotAllowedError' && state.player === p) {
          state.blocked = true;
          showOverlay('#unlockOverlay');
        }
      });
    } else if (p.kind === 'youtube') {
      setTimeout(() => {
        if (state.player === p && state.pb && state.pb.playing && p.isPaused() && !p.isBuffering()) {
          state.blocked = true;
          showOverlay('#unlockOverlay');
        }
      }, 2500);
    }
  }

  $('#unlockOverlay').addEventListener('click', () => {
    state.blocked = false;
    state.lastPlayAttempt = 0;
    showOverlay(null);
    reconcile(true);
  });

  /**
   * Yerel oynatıcıyı odanın durumuna yaklaştırır.
   * Küçük kaymalarda oynatma hızıyla yumuşakça yakalar, büyük kaymalarda doğrudan atlar.
   */
  function reconcile(force) {
    const p = state.player;
    const pb = state.pb;
    if (p && p.kind === 'live') return keepLivePlaying(p); // konumu yayıncının oynatıcısı tutar
    if (!p || !p.ready || !pb) return;
    // Kullanıcının başlattığı sarma bitmeden düzeltme yapma: bitince (seeked) zaten herkese yayılacak
    if (p.userSeekInProgress()) return;
    const target = expectedTime();
    // + : öndeyiz, - : gerideyiz. Doğru saniyeye atladığımızda fark sıfırlanır; atlamadan önceki büyük değeri
    // göstermeyiz/bildirmeyiz (yoksa her sarmadan sonra listede kısa süre "30 sn geride" görünür).
    let drift = p.getTime() - target;

    if (!pb.playing) {
      if (!p.isPaused()) p.pause();
      p.setRate(1);
      if (Math.abs(drift) > 0.25) {
        p.seek(target);
        drift = 0;
      }
      renderSync(drift);
      return;
    }

    if (p.isPaused()) {
      if (Math.abs(drift) > 0.3) {
        p.seek(target);
        drift = 0;
      }
      tryPlay();
      renderSync(drift);
      return;
    }
    if (p.isBuffering() && !force) return;

    const hard = p.supportsRate ? HARD_DRIFT_HTML5 : HARD_DRIFT_YT;
    const now = performance.now();
    if (Math.abs(drift) > hard || (force && Math.abs(drift) > 0.5)) {
      if (force || now - state.lastHardSeek > 3000) {
        state.lastHardSeek = now;
        p.setRate(1);
        p.seek(target);
        drift = 0;
      }
    } else if (p.supportsRate && Math.abs(drift) > RATE_DRIFT) {
      // Geride kaldıkça en fazla %10 hızlı oynat (önde isek yavaşla); kayma azaldıkça normale döner
      const rate = Math.min(1.1, Math.max(0.9, 1 - drift * 0.25));
      p.setRate(Number(rate.toFixed(3)));
    } else {
      p.setRate(1);
    }
    renderSync(drift);
  }
  setInterval(() => reconcile(false), SYNC_INTERVAL_MS);

  // ---- kullanıcının kendi oynatıcısında yaptığı işlemler

  function denyControl() {
    toast('🔒 Kontrol şu an sadece oda sahibinde.');
    reconcile(true);
  }

  function emit(event, payload) {
    socket.emit(event, payload, (res) => {
      if (res && res.error) toast(`⚠️ ${res.error}`);
    });
  }

  function onLocalPlay() {
    if (!state.pb || state.pb.playing) return; // zaten oynuyor (bizim tetiklediğimiz play)
    if (!canControl()) return denyControl();
    state.blocked = false;
    const t = state.player.getTime();
    state.pb = { playing: true, time: t, updatedAt: serverNow() };
    emit('play', { time: t });
  }

  function onLocalPause() {
    if (!state.pb || !state.pb.playing) return;
    if (!canControl()) return denyControl();
    const t = state.player.getTime();
    state.pb = { playing: false, time: t, updatedAt: serverNow() };
    emit('pause', { time: t });
  }

  function onLocalSeek() {
    if (!state.pb) return;
    const t = state.player.getTime();
    if (Math.abs(t - expectedTime()) < USER_SEEK_THRESHOLD) return;
    if (!canControl()) return denyControl();
    state.pb = { playing: state.pb.playing, time: t, updatedAt: serverNow() };
    emit('seek', { time: t });
  }

  // ------------------------------------------------------------------ kaynak seçimi

  $('#sourceForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!canControl()) return denyControl();
    const src = parseSourceInput($('#sourceInput').value);
    if (!src) return toast('⚠️ Geçerli bir YouTube ya da video linki gir.');
    emit('source', src);
    $('#sourceInput').value = '';
  });

  $('#fileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (!canControl()) return denyControl();
    state.localFile = file;
    let hash = null;
    try {
      hash = await openSubtitlesHash(file); // altyazının birebir bu sürüm için bulunmasına yardım eder
    } catch {
      /* hash olmadan da isimle aranır */
    }
    emit('source', { type: 'file', title: file.name, size: file.size, hash });
  });

  /** Dosyanın süresini öğren (aynı zamanda tarayıcının dosyayı açabildiğini doğrular). */
  function probeDuration(file) {
    return new Promise((resolve, reject) => {
      const v = document.createElement('video');
      v.preload = 'metadata';
      v.muted = true;
      const url = URL.createObjectURL(file);
      let timer = null;
      const done = (fnc, val) => {
        clearTimeout(timer);
        v.removeAttribute('src');
        v.load();
        URL.revokeObjectURL(url);
        fnc(val);
      };
      timer = setTimeout(() => done(resolve, null), 15000);
      v.addEventListener('loadedmetadata', () => done(resolve, Number.isFinite(v.duration) ? v.duration : null));
      v.addEventListener('error', () =>
        done(reject, new Error('Tarayıcın bu dosyayı açamıyor (biçimi desteklenmiyor). MP4 ya da WebM bir dosya deneyin.'))
      );
      v.src = url;
    });
  }

  /** Canlı paylaşım: dosyayı ben oynatırım, görüntü ve ses odadaki herkese doğrudan gider. */
  $('#liveInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (!canControl()) return denyControl();
    if (!liveSupported) return toast('⚠️ Bu tarayıcı canlı paylaşım yapamıyor. Bilgisayarda Chrome, Edge ya da Firefox kullanın.', 6000);
    let duration = null;
    try {
      duration = await probeDuration(file);
    } catch (err) {
      return toast(`⚠️ ${err.message}`, 7000);
    }
    let hash = null;
    try {
      hash = await openSubtitlesHash(file); // altyazı aramasına yardım eder
    } catch {
      /* hash olmadan da isimle aranır */
    }
    state.liveFile = file;
    emit('source', { type: 'live', title: file.name, size: file.size, hash, duration });
  });

  /** Canlı paylaşımı sürdür: sayfayı yenileyen yayıncı ya da yayıncı yokken dosyası olan biri. */
  async function resumeLive(file) {
    const s = state.source;
    if (!file || !s || s.type !== 'live') return;
    if (!fileMatches(file, s)) {
      return toast(`⚠️ Seçtiğin dosya (${file.name}) yayındakiyle (${s.title}) aynı değil.`, 7000);
    }
    state.liveFile = file;
    if (state.sharerId && state.sharerId === state.me.id) return setupLive();
    if (!canControl()) return denyControl();
    state.claimingAt = 0;
    claimLive(); // onaylanınca oda bilgisi gelir, setupLive yayıncı yapar
  }
  $('#liveJoinInput').addEventListener('change', (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    resumeLive(file);
  });
  $('#liveTakeInput').addEventListener('change', (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    resumeLive(file);
  });

  $('#fileJoinInput').addEventListener('change', (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file || !state.source || state.source.type !== 'file') return;
    if (!fileMatches(file, state.source)) {
      toast(`⚠️ Seçtiğin dosya (${file.name}) odadakiyle aynı görünmüyor; yine de açılıyor.`, 6000);
    }
    state.localFile = file;
    createPlayer(Html5Player, { file });
  });

  $('#subInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (!canControl()) return denyControl();
    if (!state.source) return toast('⚠️ Önce bir video seçin.');
    if (state.source.type === 'youtube') {
      return toast('⚠️ YouTube videolarına altyazı eklenemez; oynatıcıdaki CC düğmesini kullanın.');
    }
    let vtt;
    try {
      vtt = toVtt(await readSubtitleFile(file));
    } catch {
      return toast('⚠️ Altyazı dosyası okunamadı.');
    }
    if (new Blob([vtt]).size > 900 * 1024) return toast('⚠️ Altyazı dosyası çok büyük (en fazla 900 KB).');
    // Odadaki herkese gider; sunucudan geri gelince (socket 'subtitle') bizde de uygulanır.
    emit('subtitle', { label: file.name, vtt });
  });

  $('#subToggleBtn').addEventListener('click', () => {
    state.subtitleHidden = !state.subtitleHidden;
    applySubtitleToPlayer();
    renderSubtitleControls();
  });

  // ------------------------------------------------------------------ oda kontrolleri

  $('#hostOnlyToggle').addEventListener('change', (e) => {
    emit('mode', { mode: e.target.checked ? 'host' : 'everyone' });
  });

  $('#copyLinkBtn').addEventListener('click', async () => {
    const link = `${location.origin}/r/${state.roomId}`;
    try {
      await navigator.clipboard.writeText(link);
      toast('🔗 Davet linki kopyalandı! Arkadaşlarına gönder.');
    } catch {
      window.prompt('Davet linkini kopyala:', link);
    }
  });

  function isFullscreen() {
    return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  }

  function toggleFullscreen() {
    const wrap = $('#playerWrap');
    if (document.fullscreenElement) return document.exitFullscreen();
    if (document.webkitFullscreenElement) return document.webkitExitFullscreen();
    if (wrap.requestFullscreen) return wrap.requestFullscreen().catch(() => {});
    if (wrap.webkitRequestFullscreen) return wrap.webkitRequestFullscreen();
    // iOS Safari: sadece video öğesi tam ekran olabilir
    if (state.player && state.player.enterNativeFullscreen) state.player.enterNativeFullscreen();
  }
  $('#fullscreenBtn').addEventListener('click', toggleFullscreen);

  // ------------------------------------------------------------------ çizim

  function renderControls() {
    const allowed = canControl();
    $('#modeWrap').hidden = !isHost();
    $('#hostOnlyToggle').checked = state.controlMode === 'host';
    $('#modeBadge').hidden = allowed;
    $('#sourceBar').classList.toggle('disabled', !allowed);
    for (const el of $('#sourceForm').elements) el.disabled = !allowed;
    $('#fileInput').disabled = !allowed;
    $('#fileBtn').classList.toggle('disabled', !allowed);
    $('#liveBtn').hidden = !liveSupported; // telefonlarda (iPhone/Android) video yakalanamıyor
    $('#liveInput').disabled = !allowed;
    $('#liveBtn').classList.toggle('disabled', !allowed);
    $('#waitWrap').hidden = !isHost();
    $('#waitToggle').checked = state.waitForAll;
    renderSubtitleControls();
  }

  function renderUsers() {
    const list = $('#userList');
    list.innerHTML = '';
    $('#userCount').textContent = state.users.length;
    for (const u of state.users) {
      const li = document.createElement('li');
      const avatar = document.createElement('span');
      avatar.className = 'avatar';
      avatar.textContent = (u.name[0] || '?').toUpperCase();
      avatar.style.background = colorFor(u.id);
      const info = document.createElement('span');
      info.className = 'uinfo';
      const name = document.createElement('span');
      name.className = 'uname';
      name.textContent = u.name + (state.me && u.id === state.me.id ? ' (sen)' : '');
      const st = describeStatus(u);
      const status = document.createElement('span');
      status.className = `ustatus ${st.cls}`;
      status.textContent = st.text;
      if (state.source && state.source.type === 'live' && u.id === state.sharerId) {
        status.textContent = `📡 yayıncı${st.text ? ` · ${st.text}` : ''}`;
      }
      info.append(name, status);
      li.append(avatar, info);
      if (u.isHost) {
        const crown = document.createElement('span');
        crown.title = 'Oda sahibi';
        crown.textContent = '👑';
        li.append(crown);
      } else if (isHost()) {
        const btn = document.createElement('button');
        btn.className = 'tiny ghost';
        btn.textContent = '👑 yap';
        btn.title = `${u.name} oda sahibi olsun`;
        btn.addEventListener('click', () => emit('transfer', { userId: u.id }));
        li.append(btn);
      }
      list.append(li);
    }
  }

  /** İzleyenler listesinde ismin altında görünen kısa durum. */
  function describeStatus(u) {
    if (!state.source) return { text: '', cls: '' };
    const extra = u.noAudio ? ' · 🔇 ses çalmıyor' : '';
    switch (u.status) {
      case 'needs-file':
        return { text: '📁 dosyasını seçmedi', cls: 'warn' };
      case 'loading':
        return { text: '⏳ yükleniyor…', cls: 'warn' };
      case 'buffering':
        return { text: `🐢 takılıyor (yükleniyor)${extra}`, cls: 'warn' };
      case 'blocked':
        return { text: '▶ ekrana tıklaması gerekiyor', cls: 'warn' };
      case 'error':
        return { text: '⚠️ videoyu oynatamıyor', cls: 'bad' };
      case 'ready': {
        const d = u.drift;
        if (state.pb && state.pb.playing && d != null && Math.abs(d) >= 0.5) {
          return { text: `${d < 0 ? '🐢' : '🐇'} ${Math.abs(d).toFixed(1)} sn ${d < 0 ? 'geride' : 'ileride'}${extra}`, cls: 'warn' };
        }
        return { text: `✓ hazır${extra}`, cls: u.noAudio ? 'warn' : 'good' };
      }
      default:
        return { text: '', cls: '' };
    }
  }

  function colorFor(id) {
    let h = 0;
    for (const ch of id || '') h = (h * 31 + ch.charCodeAt(0)) % 360;
    return `hsl(${h} 55% 45%)`;
  }

  /** Sunucuda çevrilen sesi (varsa) oynatıcıya bağla. */
  function applyExternalAudio() {
    const p = state.player;
    if (!p || p.kind !== 'html5' || !p.ready || !p.setExternalAudio) return;
    const a = state.source && state.source.type === 'url' ? state.source.audio : null;
    p.setExternalAudio(a || null);
    if (p.hasExternalAudio()) {
      state.audioWarned = false; // ses artık çalıyor
      $('#audioWarn').hidden = true;
    }
  }

  let aheadNoticeShown = false;
  function renderAudioInfo(p) {
    const el = $('#audioInfo');
    const a = state.source && state.source.type === 'url' ? state.source.audio : null;
    let text = '';
    let cls = 'muted';
    const pct = a && a.progress != null ? Math.floor(a.progress * 100) : 0;
    const ahead = Boolean(p && p.externalAudioAhead && p.externalAudioAhead());
    if (a) {
      if (a.state === 'probing') text = '🔊 ses kontrol ediliyor…';
      else if (a.state === 'queued') text = '🔊 ses çevirme sırada…';
      else if (a.state === 'working' && ahead) {
        text = `🔇 bu kısmın sesi hazırlanıyor (%${pct} hazır)`;
        cls = 'warn';
      } else if (a.state === 'working') text = `🔊 ses sunucuda çevriliyor: %${pct}`;
      else if (a.state === 'ready') text = `🔊 ses düzeltildi (${String(a.codec || '').toUpperCase()} → AAC)`;
      else if (a.state === 'failed') {
        text = '🔇 ses çevrilemedi';
        cls = 'bad';
      }
    }
    el.textContent = text;
    el.className = cls;
    // Sesi hazır olmayan bir yere atlanınca bir kez açıkla
    if (ahead && !aheadNoticeShown) {
      aheadNoticeShown = true;
      toast(`🔇 Bu kısmın sesi henüz hazır değil (%${pct} çevrildi). Sunucu ilerledikçe ses kendiliğinden gelecek.`, 7000);
    } else if (!ahead) {
      aheadNoticeShown = false;
    }
  }

  function renderNowPlaying() {
    const s = state.source;
    const label = !s
      ? ''
      : s.type === 'youtube'
        ? '▶️ YouTube'
        : s.type === 'file'
          ? '📁 Yerel dosya'
          : s.type === 'live'
            ? '📡 Canlı paylaşım'
            : '🔗 Link';
    $('#nowPlaying').textContent = s ? `${label}: ${s.title}` : '';
  }

  function renderSync(drift) {
    state.lastDrift = drift;
    const ms = Math.round(Math.abs(drift) * 1000);
    const el = $('#syncInfo');
    el.textContent = `⏱ fark: ${ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} sn`}`;
    el.className = ms < 300 ? 'muted good' : ms < 1500 ? 'muted warn' : 'muted bad';
  }

  function renderMessages(messages) {
    $('#messages').innerHTML = '';
    messages.forEach(appendMessage);
  }

  function appendMessage(msg) {
    const list = $('#messages');
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    const li = document.createElement('li');
    if (msg.system) {
      li.className = 'system';
      li.textContent = msg.text;
    } else {
      if (state.me && msg.userId === state.me.id) li.className = 'mine';
      const head = document.createElement('div');
      head.className = 'meta';
      const who = document.createElement('b');
      who.textContent = msg.name;
      who.style.color = colorFor(msg.userId).replace('45%)', '70%)');
      const time = document.createElement('time');
      time.textContent = new Date(msg.ts).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
      head.append(who, time);
      const body = document.createElement('div');
      body.className = 'text';
      body.textContent = msg.text;
      li.append(head, body);
    }
    list.append(li);
    if (atBottom || (state.me && msg.userId === state.me.id)) list.scrollTop = list.scrollHeight;
  }

  function renderReactions(reactions) {
    const box = $('#reactions');
    box.innerHTML = '';
    for (const emoji of reactions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'react';
      b.textContent = emoji;
      b.addEventListener('click', () => emit('react', { emoji }));
      box.append(b);
    }
  }

  function floatEmoji(emoji, by) {
    const el = document.createElement('div');
    el.className = 'floater';
    el.style.left = `${10 + Math.random() * 80}%`;
    const e = document.createElement('span');
    e.textContent = emoji;
    const n = document.createElement('small');
    n.textContent = by;
    el.append(e, n);
    $('#floaters').append(el);
    setTimeout(() => el.remove(), 3000);
  }

  /** Üzerinde düğme olan bildirim (ör. "kaldığın yerden devam"). */
  function actionToast(text, buttonText, onClick, ms = 15000) {
    const box = $('#room').hidden ? null : $('#toasts');
    if (!box) return;
    const el = document.createElement('div');
    el.className = 'toast action';
    const span = document.createElement('span');
    span.textContent = text;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'primary tiny';
    btn.textContent = buttonText;
    btn.addEventListener('click', () => {
      el.remove();
      onClick();
    });
    el.append(span, btn);
    box.append(el);
    setTimeout(() => el.classList.add('out'), ms);
    setTimeout(() => el.remove(), ms + 400);
  }

  function toast(text, ms = 3500) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    const box = $('#room').hidden ? null : $('#toasts');
    if (!box) return;
    box.append(el);
    while (box.children.length > 4) box.firstChild.remove();
    setTimeout(() => el.classList.add('out'), ms);
    setTimeout(() => el.remove(), ms + 400);
  }

  // ------------------------------------------------------------------ OpenSubtitles arama penceresi

  function renderLanguageOptions() {
    const select = $('#subsLang');
    select.innerHTML = '';
    for (const [code, name] of Object.entries(state.languages)) {
      const opt = document.createElement('option');
      opt.value = code;
      opt.textContent = name;
      select.append(opt);
    }
  }

  let searchSeq = 0;
  function runSubtitleSearch(query) {
    const seq = ++searchSeq;
    const status = $('#subsStatus');
    status.textContent = '⏳ Aranıyor…';
    status.className = 'muted small';
    $('#subsResults').innerHTML = '';
    socket.emit('subs:search', { query: query || undefined, lang: $('#subsLang').value }, (res) => {
      if (seq !== searchSeq) return; // daha yeni bir arama başladı
      if (!res || res.error) {
        status.textContent = `⚠️ ${(res && res.error) || 'Arama başarısız.'}`;
        status.className = 'small bad';
        return;
      }
      if (!query) $('#subsQuery').value = res.query || '';
      const quota = typeof res.remaining === 'number' ? ` · Bugün kalan indirme hakkı: ${res.remaining}` : '';
      status.textContent = res.results.length
        ? `${res.results.length} sonuç bulundu${res.note ? ` · ${res.note}` : ''}${quota}`
        : `Sonuç bulunamadı. Aramayı sadeleştirmeyi ya da başka bir dil seçmeyi dene.${quota}`;
      renderSubtitleResults(res.results);
    });
  }

  function renderSubtitleResults(results) {
    const list = $('#subsResults');
    list.innerHTML = '';
    for (const r of results) {
      const li = document.createElement('li');
      const info = document.createElement('div');
      info.className = 'sub-info';
      const name = document.createElement('div');
      name.className = 'sub-name';
      name.textContent = r.release || r.fileName || `#${r.fileId}`;
      const meta = document.createElement('div');
      meta.className = 'sub-meta muted small';
      const bits = [];
      if (r.title) bits.push(`${r.title}${r.year ? ` (${r.year})` : ''}${r.season != null ? ` S${r.season}E${r.episode}` : ''}`);
      bits.push(`⬇ ${r.downloads.toLocaleString('tr-TR')}`);
      if (r.hearingImpaired) bits.push('işitme engelli');
      if (r.machine || r.ai) bits.push('🤖 makine çevirisi');
      meta.textContent = bits.join(' · ');
      info.append(name, meta);
      if (r.hashMatch) {
        const badge = document.createElement('span');
        badge.className = 'match';
        badge.textContent = '✓ dosyanla birebir';
        name.prepend(badge);
      }
      const pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'primary tiny';
      pick.textContent = 'Herkese yükle';
      pick.addEventListener('click', () => pickSubtitle(r, pick));
      li.append(info, pick);
      list.append(li);
    }
  }

  function pickSubtitle(r, button) {
    for (const b of $('#subsResults').querySelectorAll('button')) b.disabled = true;
    button.textContent = '⏳ İndiriliyor…';
    socket.emit('subs:pick', { fileId: r.fileId, label: r.release || r.fileName, lang: $('#subsLang').value }, (res) => {
      if (!res || res.error) {
        $('#subsStatus').textContent = `⚠️ ${(res && res.error) || 'İndirilemedi.'}`;
        $('#subsStatus').className = 'small bad';
        for (const b of $('#subsResults').querySelectorAll('button')) b.disabled = false;
        button.textContent = 'Herkese yükle';
        return;
      }
      $('#subsDialog').close();
    });
  }

  $('#subSearchBtn').addEventListener('click', () => {
    if (!canControl()) return denyControl();
    const enabled = Boolean(state.features.opensubtitles);
    $('#subsDisabled').hidden = enabled;
    for (const id of ['#subsForm', '#subsStatus', '#subsResults', '#subsFooter']) $(id).hidden = !enabled;
    if (!enabled) return $('#subsDialog').showModal();
    $('#subsLang').value = state.subtitleLang;
    $('#subsQuery').value = '';
    $('#subsDialog').showModal();
    runSubtitleSearch(''); // çalan videonun adıyla otomatik ara
  });

  $('#subsForm').addEventListener('submit', (e) => {
    e.preventDefault();
    runSubtitleSearch($('#subsQuery').value.trim());
  });

  $('#subsLang').addEventListener('change', () => {
    // Seçilen dil odanın varsayılanı olur (bundan sonraki videolarda otomatik bu dilde aranır)
    emit('subs:lang', { lang: $('#subsLang').value });
    runSubtitleSearch($('#subsQuery').value.trim());
  });

  $('#subsCloseBtn').addEventListener('click', () => $('#subsDialog').close());
  $('#subsDialog').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) e.currentTarget.close(); // dışına tıklayınca kapat
  });

  // ------------------------------------------------------------------ altyazı zamanlaması

  function describeSync(sync) {
    const off = (sync && sync.offset) || 0;
    const parts = [];
    if (Math.abs(off) < 0.005) parts.push('kaydırma yok');
    else parts.push(`${off > 0 ? '+' : '−'}${Math.abs(off).toFixed(2)} sn (${off > 0 ? 'geciktirildi' : 'öne alındı'})`);
    const fps = ratioLabel(sync && sync.ratio);
    if (fps) parts.push(`hız düzeltmesi: ${fps}`);
    return parts.join(' · ');
  }

  function currentSync() {
    return (state.subtitle && state.subtitle.sync) || { offset: 0, ratio: 1, anchor: null };
  }

  function sendSync(sync) {
    if (!state.subtitle) return;
    if (!canControl()) return denyControl();
    // Hızlı art arda basışlar kaybolmasın diye önce yerelde uygula, sunucu herkese dağıtır
    state.subtitle.sync = sync;
    applySubtitleToPlayer();
    renderSyncDialog();
    emit('subtitle:sync', { subtitleId: state.subtitle.id, ...sync });
  }

  let syncListAt = -1;
  function renderSyncDialog() {
    const sync = currentSync();
    $('#syncStatus').textContent = `Şu an: ${describeSync(sync)}`;
    const list = $('#syncCues');
    list.innerHTML = '';
    const p = state.player;
    if (!p || !p.subCues) {
      list.innerHTML = '<li class="muted small">Altyazı bu oynatıcıda yüklü değil.</li>';
      return;
    }
    const now = p.getTime();
    syncListAt = now;
    const ratio = sync.ratio || 1;
    const offset = sync.offset || 0;
    const origNow = (now - offset) / ratio; // altyazı dosyasındaki karşılığı
    const near = p.subCues
      .filter((c) => Math.abs(c.start - origNow) <= 90)
      .sort((a, b) => Math.abs(a.start - origNow) - Math.abs(b.start - origNow))
      .slice(0, 14)
      .sort((a, b) => a.start - b.start);
    if (!near.length) {
      list.innerHTML = '<li class="muted small">Bu civarda replik yok. ±5 sn ile yaklaştırıp tekrar dene.</li>';
      return;
    }
    for (const c of near) {
      const shownAt = c.start * ratio + offset;
      const diff = shownAt - now;
      const when =
        now >= shownAt && now <= c.end * ratio + offset
          ? 'şu an ekranda'
          : diff > 0
            ? `${diff.toFixed(1)} sn sonra çıkacak`
            : `${(-diff).toFixed(1)} sn önce çıktı`;
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      const text = document.createElement('span');
      text.className = 'cue-text';
      text.textContent = c.text.replace(/<[^>]+>/g, '').replace(/\n/g, ' / ');
      const meta = document.createElement('small');
      meta.className = 'muted';
      meta.textContent = when;
      btn.append(text, meta);
      btn.addEventListener('click', () => {
        const prev = currentSync();
        const next = computeSync(prev, p.getTime(), c.start);
        sendSync(next);
        const fps = Math.abs(next.ratio - (prev.ratio || 1)) > 1e-9 ? ratioLabel(next.ratio) : null;
        toast(fps ? `🎯 Eşitlendi, FPS farkı da düzeltildi (${fps})` : '🎯 Eşitlendi');
      });
      li.append(btn);
      list.append(li);
    }
  }

  $('#subSyncBtn').addEventListener('click', () => {
    if (!canControl()) return denyControl();
    renderSyncDialog();
    $('#syncDialog').showModal();
  });

  for (const b of document.querySelectorAll('#syncDialog [data-nudge]')) {
    b.addEventListener('click', () => {
      const prev = currentSync();
      const delta = Number(b.dataset.nudge);
      // Eşleme noktasını da kaydır ki sonraki "replik seç" doğru FPS hesabı yapsın
      const anchor = prev.anchor ? { video: Math.max(0, prev.anchor.video + delta), cue: prev.anchor.cue } : null;
      sendSync({ offset: (prev.offset || 0) + delta, ratio: prev.ratio || 1, anchor });
    });
  }
  $('#syncResetBtn').addEventListener('click', () => sendSync({ offset: 0, ratio: 1, anchor: null }));
  $('#syncCloseBtn').addEventListener('click', () => $('#syncDialog').close());
  $('#syncDialog').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) e.currentTarget.close();
  });
  // Video durdurulunca listeyi o ana göre tazele (oynarken sabit kalsın ki tıklaması kolay olsun)
  setInterval(() => {
    const p = state.player;
    if ($('#syncDialog').open && p && p.isPaused() && Math.abs(p.getTime() - syncListAt) > 0.3) renderSyncDialog();
  }, 500);

  $('#chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#chatInput');
    const text = input.value.trim();
    if (!text) return;
    emit('chat', { text });
    input.value = '';
  });

  // ------------------------------------------------------------------ izleyen durumu bildirimi

  /** Bu tarayıcıdaki oynatıcının durumu (diğerleri listede görür, "yavaş olanı bekle" buna göre çalışır). */
  function localStatus() {
    if (!state.source) return 'idle';
    if (state.playerError) return 'error';
    const p = state.player;
    if (!p) return state.source.type === 'file' || state.liveRole === 'prompt' ? 'needs-file' : 'loading';
    if (!p.ready) return 'loading';
    if (state.blocked) return 'blocked';
    // Canlı izleyici: bağlantı yokken "yükleniyor" (odayı durdurmaz; yayın gelmezse beklemenin anlamı yok)
    if (p.kind === 'live') return p.linked ? 'ready' : 'loading';
    if (p.isBuffering()) return 'buffering';
    return 'ready';
  }

  function reportStatus() {
    if (!socket.connected || !state.me || state.replaced) return;
    const now = Date.now();
    let status = localStatus();
    // Kısa takılmaları (sarma sonrası vb.) bildirme: 1.5 sn sürerse "takılıyor" say
    if (status === 'buffering') {
      if (!state.bufferingSince) state.bufferingSince = now;
      if (now - state.bufferingSince < 1500) {
        status = state.statusSent && state.statusSent.status !== 'buffering' ? state.statusSent.status : 'ready';
      }
    } else {
      state.bufferingSince = 0;
    }
    const playing = Boolean(state.pb && state.pb.playing);
    const drift = status === 'ready' && playing && state.lastDrift != null ? Math.round(state.lastDrift * 10) / 10 : null;
    const noAudio = state.audioWarned;
    const last = state.statusSent;
    const driftChanged =
      last && drift !== last.drift && (drift === null || last.drift === null || Math.abs(drift - last.drift) >= 0.3);
    const due =
      !last ||
      last.status !== status ||
      last.noAudio !== noAudio ||
      (driftChanged && now - last.at > 2500) ||
      now - last.at > 15000;
    if (!due) return;
    state.statusSent = { status, drift, noAudio, at: now };
    socket.emit('status', { status, drift, noAudio });
  }

  /** Video birkaç saniye oynadıktan sonra sesin gerçekten çözülüp çözülmediğine bakar. */
  function checkAudio() {
    const p = state.player;
    if (!p || !p.video || p.audioChecked || !p.ready || p.isPaused() || p.isBuffering()) return;
    // Sunucu bu videonun sesini kontrol ediyor/çeviriyorsa erken uyarı verme
    const a = state.source && state.source.audio;
    if (p.hasExternalAudio() || (a && ['probing', 'queued', 'working', 'ready'].includes(a.state))) return;
    p.playedFor = (p.playedFor || 0) + 0.5;
    if (p.playedFor < 3) return;
    p.audioChecked = true;
    if (p.audioMissing() === true) {
      state.audioWarned = true;
      // Neden çözülemediğini açıkla: yerel dosya mı, sunucu mu çeviremedi?
      let why = "Çözüm: dosyanın sesini AAC'ye çevirmek — komut README'de.";
      if (p.kind === 'live') {
        why =
          "Paylaşan kişinin tarayıcısı bu videonun sesini çözemiyor, bu yüzden ses yayına girmiyor. Paylaşan kişi dosyanın " +
          "sesini README'deki ffmpeg komutuyla AAC'ye çevirip tekrar paylaşmalı.";
      } else if (state.source && state.source.type === 'live') {
        why =
          "Tarayıcın bu dosyanın sesini çözemiyor, bu yüzden izleyicilere de ses gitmiyor. Dosyanın sesini README'deki " +
          "ffmpeg komutuyla bir kez AAC'ye çevirip tekrar paylaş.";
      } else if (state.source && state.source.type === 'file') {
        why =
          'Ses düzeltici şimdilik sadece link ile açılan videolarda çalışıyor; yerel dosyanın sesini README\'deki ' +
          'ffmpeg komutuyla bir kez AAC\'ye çevirin.';
      } else if (a && a.state === 'failed') {
        why = `Sunucu sesi çeviremedi: ${a.error || 'bilinmeyen hata'}`;
      } else if (a && a.state === 'ok') {
        why =
          `Sunucu bu sesi (${String(a.codec || '?').toUpperCase()}) tarayıcının çalabileceği bir biçim sanıp çevirmedi; ` +
          'bu bilgiyi geliştiriciye iletin.';
      } else if (!a) {
        why = 'Sunucudaki ses düzeltici kapalı görünüyor (sitenin /healthz sayfasında "audioFix" kısmına bakın).';
      }
      $('#audioWarnWhy').textContent = why;
      $('#audioWarn').hidden = false;
    }
  }
  $('#audioWarnClose').addEventListener('click', () => ($('#audioWarn').hidden = true));

  // ------------------------------------------------------------------ kaldığın yerden devam

  function positionKey(src) {
    if (!src) return null;
    const id = src.type === 'youtube' ? src.videoId : src.type === 'url' ? src.url : `${src.title}|${src.size ?? ''}`;
    return `wp:pos:${src.type}:${id}`.slice(0, 400);
  }

  function savePosition() {
    const p = state.player;
    if (!p || !p.ready || !state.pb || !state.pb.playing) return;
    const dur = p.getDuration();
    const t = p.getTime();
    const key = positionKey(state.source);
    if (!dur || !key) return;
    try {
      if (t >= 30 && t <= dur - 30) {
        if (localStorage.getItem(key) === null) prunePositions();
        localStorage.setItem(key, JSON.stringify({ t: Math.floor(t), at: Date.now() }));
      } else if (t > dur - 30) {
        localStorage.removeItem(key); // sonuna kadar izlendi
      }
    } catch {
      /* depolama dolu / kapalı */
    }
  }

  function prunePositions() {
    const items = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith('wp:pos:')) continue;
      try {
        items.push([k, JSON.parse(localStorage.getItem(k)).at || 0]);
      } catch {
        items.push([k, 0]);
      }
    }
    items.sort((a, b) => a[1] - b[1]);
    for (const [k] of items.slice(0, Math.max(0, items.length - 99))) localStorage.removeItem(k);
  }

  function offerResume() {
    const src = state.source;
    if (!src || !canControl() || !state.pb || state.pb.playing || state.pb.time > 5) return;
    if (state.resumeOfferedFor === src.id) return;
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(positionKey(src)) || 'null');
    } catch {
      /* bozuk kayıt */
    }
    if (!saved || !(saved.t >= 30)) return;
    state.resumeOfferedFor = src.id;
    actionToast(`⏯ Bunu daha önce izlemiştin. Kaldığın yer: ${fmtTime(saved.t)}`, 'Kaldığım yerden devam', () => {
      const p = state.player;
      if (!p || !p.ready || state.source !== src) return;
      if (!canControl()) return denyControl();
      p.userSeek(saved.t); // herkese yayılır
    });
  }

  setInterval(() => {
    reportStatus();
    checkAudio();
  }, 500);
  setInterval(savePosition, 5000);

  // ------------------------------------------------------------------ ayarlar ve klavye kısayolları

  function applySubSize() {
    const size = localStorage.getItem('wp:subSize') || 'm';
    const wrap = $('#playerWrap');
    wrap.classList.remove('sub-s', 'sub-l', 'sub-xl');
    if (size !== 'm') wrap.classList.add(`sub-${size}`);
    $('#subSize').value = size;
  }
  applySubSize();
  $('#subSize').addEventListener('change', (e) => {
    localStorage.setItem('wp:subSize', e.target.value);
    applySubSize();
  });

  $('#settingsBtn').addEventListener('click', () => {
    renderControls();
    $('#settingsDialog').showModal();
  });
  $('#settingsCloseBtn').addEventListener('click', () => $('#settingsDialog').close());
  $('#settingsDialog').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) e.currentTarget.close();
  });
  $('#waitToggle').addEventListener('change', (e) => emit('waitmode', { on: e.target.checked }));

  document.addEventListener('keydown', (e) => {
    if ($('#room').hidden || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const t = e.target;
    if (t && t.closest && t.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (document.querySelector('dialog[open]')) return;
    const key = e.key.toLowerCase();
    const onVideo = t && t.tagName === 'VIDEO'; // odaklı <video> kendi kısayollarını zaten işler
    if (t && t.tagName === 'BUTTON' && (key === ' ' || key === 'enter')) t.blur();
    if (key === 'f') {
      e.preventDefault();
      toggleFullscreen();
      return;
    }
    if (key === 'enter' && isFullscreen()) {
      e.preventDefault();
      openFsChat();
      return;
    }
    const p = state.player;
    if (!p || !p.ready) return;
    showControlsBriefly();
    if (key === ' ' || key === 'k') {
      if (onVideo && key === ' ') return;
      e.preventDefault();
      togglePlay();
    } else if (key === 'arrowleft' || key === 'arrowright') {
      if (onVideo) return;
      e.preventDefault();
      skip(key === 'arrowright' ? 10 : -10);
    } else if (key === 'm') {
      toast(p.toggleMute() ? '🔇 Ses kapalı' : '🔊 Ses açık', 1500);
    } else if (key === 'c' && state.subtitle) {
      $('#subToggleBtn').click();
    }
  });

  // ------------------------------------------------------------------ kendi oynatıcı kontrollerimiz

  const ICONS = {
    play: '<path d="M8 5.5v13l10.5-6.5z"/>',
    pause: '<path d="M6.5 5h4v14h-4zM13.5 5h4v14h-4z"/>',
    back:
      '<path d="M12 4V1.5L7.5 5 12 8.5V6a6.5 6.5 0 1 1-6.5 6.5h-2A8.5 8.5 0 1 0 12 4z"/>' +
      '<text x="12.2" y="15.6" font-size="6.6" font-weight="700" text-anchor="middle" font-family="sans-serif">10</text>',
    fwd:
      '<path d="M12 4V1.5L16.5 5 12 8.5V6a6.5 6.5 0 1 0 6.5 6.5h2A8.5 8.5 0 1 1 12 4z"/>' +
      '<text x="11.8" y="15.6" font-size="6.6" font-weight="700" text-anchor="middle" font-family="sans-serif">10</text>',
    volume:
      '<path d="M3 9.5v5h4l5 4.5v-14L7 9.5z"/><path d="M15 8.5a4.5 4.5 0 0 1 0 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' +
      '<path d="M17.5 5.5a8.5 8.5 0 0 1 0 13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    muted:
      '<path d="M3 9.5v5h4l5 4.5v-14L7 9.5z"/><path d="M16 9.5l5 5m0-5l-5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    cc:
      '<rect x="2.5" y="5" width="19" height="14" rx="3" fill="none" stroke="currentColor" stroke-width="2"/>' +
      '<text x="12" y="15.3" font-size="7" font-weight="700" text-anchor="middle" font-family="sans-serif">CC</text>',
    fs: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    fsExit:
      '<path d="M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    chat: '<path d="M4 4.5h16v11H9l-5 4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>',
  };

  function setIcon(el, name) {
    if (el.dataset.icon === name) return;
    el.dataset.icon = name;
    el.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${ICONS[name]}</svg>`;
  }
  setIcon($('#cBack'), 'back');
  setIcon($('#cFwd'), 'fwd');
  setIcon($('#cSubs'), 'cc');
  setIcon($('#cChat'), 'chat');

  const ctrl = { lastMove: 0, dragging: false, dragTime: 0, hovering: false, pointer: 'mouse' };

  /** Kontroller sadece kendi (HTML5) oynatıcımızda; YouTube kendi kontrollerini kullanır. */
  function html5Player() {
    const p = state.player;
    return p && (p.kind === 'html5' || p.kind === 'live') ? p : null;
  }

  function togglePlay() {
    const p = state.player;
    if (!p || !p.ready) return;
    if (!canControl()) return denyControl();
    if (p.isPaused()) {
      state.blocked = false;
      const r = p.play();
      if (r && r.catch) r.catch(() => {});
    } else {
      p.pause();
    }
    showControlsBriefly();
  }

  function skip(seconds) {
    const p = state.player;
    if (!p || !p.ready) return;
    if (!canControl()) return denyControl();
    const dur = p.getDuration();
    const t = p.getTime() + seconds;
    p.userSeek(dur ? Math.min(t, dur - 0.5) : t); // herkese yayılır
    showControlsBriefly();
  }

  function showControlsBriefly() {
    ctrl.lastMove = Date.now();
    updateControls();
  }

  function updateControls() {
    const wrap = $('#playerWrap');
    const p = html5Player();
    $('#controls').hidden = !p;
    // YouTube için köşedeki tam ekran düğmesi. iPhone'da bölüm tam ekranı yok; orada YouTube'un kendi düğmesi kullanılır.
    $('#fullscreenBtn').hidden = !state.player || Boolean(p) || !canElementFullscreen();
    if (!p) {
      $('#spinner').hidden = true;
      wrap.classList.remove('show-controls', 'idle', 'dragging');
      return;
    }
    const v = p.video;
    const dur = p.getDuration();
    const t = ctrl.dragging ? ctrl.dragTime : p.getTime();
    setIcon($('#cPlay'), p.isPaused() ? 'play' : 'pause');
    $('#cPlay').title = p.isPaused() ? 'Oynat (K)' : 'Durdur (K)';
    $('#cTime').textContent = `${fmtTime(t)} / ${dur ? fmtTime(dur) : '--:--'}`;
    const pct = dur ? Math.min(100, (t / dur) * 100) : 0;
    $('#seekPlayed').style.width = `${pct}%`;
    $('#seekThumb').style.left = `${pct}%`;
    $('#seekBuffered').style.width = dur ? `${Math.min(100, (p.bufferedEnd() / dur) * 100)}%` : '0';
    setIcon($('#cMute'), p.isMuted() ? 'muted' : 'volume');
    if (document.activeElement !== $('#cVol')) $('#cVol').value = String(p.isMuted() ? 0 : p.getVolume());
    renderAudioInfo(p);
    $('#cSubs').hidden = !state.subtitle;
    $('#cSubs').classList.toggle('on', Boolean(state.subtitle) && !state.subtitleHidden);
    const fs = isFullscreen();
    setIcon($('#cFull'), fs ? 'fsExit' : 'fs');
    $('#cFull').title = fs ? 'Tam ekrandan çık (F)' : 'Tam ekran (F)';
    $('#cChat').hidden = !fs;
    // Yükleniyor / takılıyor göstergesi
    $('#spinner').hidden = !(!p.ready || (state.pb && state.pb.playing && !state.blocked && p.isBuffering()));
    // Fare 2.5 sn kıpırdamazsa kontrolleri (ve tam ekranda imleci) gizle; duraklatılmışken hep görünür
    const visible =
      p.isPaused() ||
      ctrl.dragging ||
      ctrl.hovering ||
      Date.now() - ctrl.lastMove < 2500 ||
      !$('#fsChat').hidden ||
      // klavyeyle gezinirken açık kalsın (fareyle tıklanan düğmenin odağı sayılmaz)
      Boolean($('#controls').querySelector(':focus-visible'));
    wrap.classList.toggle('show-controls', visible);
    wrap.classList.toggle('idle', !visible);
    wrap.classList.toggle('dragging', ctrl.dragging);
  }
  setInterval(updateControls, 250);

  // ---- zaman çubuğu: tıkla / sürükle (bırakınca herkese yayılır), üzerine gelince saat
  const seekBar = $('#seekBar');
  function seekTimeAt(e) {
    const p = html5Player();
    const r = seekBar.getBoundingClientRect();
    const x = Math.min(Math.max(e.clientX - r.left, 0), r.width);
    return p && r.width ? (x / r.width) * p.getDuration() : 0;
  }
  seekBar.addEventListener('pointerdown', (e) => {
    const p = html5Player();
    if (!p || !p.getDuration()) return;
    if (!canControl()) return denyControl();
    ctrl.dragging = true;
    ctrl.dragTime = seekTimeAt(e);
    seekBar.setPointerCapture(e.pointerId);
    updateControls();
  });
  seekBar.addEventListener('pointermove', (e) => {
    if (!ctrl.dragging) return;
    ctrl.dragTime = seekTimeAt(e);
    updateControls();
  });
  /** Fare zaman çubuğunun üzerindeyse o noktanın saatini göster (kontroller gizliyken gelinse de). */
  function updateSeekTip(e) {
    const p = html5Player();
    const tip = $('#seekTip');
    const r = seekBar.getBoundingClientRect();
    const over = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top - 6 && e.clientY <= r.bottom + 6;
    if (!p || !p.getDuration() || (!over && !ctrl.dragging)) {
      tip.hidden = true;
      return;
    }
    const t = ctrl.dragging ? ctrl.dragTime : seekTimeAt(e);
    tip.hidden = false;
    tip.textContent = fmtTime(t);
    tip.style.left = `${(t / p.getDuration()) * 100}%`;
  }
  seekBar.addEventListener('pointerleave', () => {
    if (!ctrl.dragging) $('#seekTip').hidden = true;
  });
  seekBar.addEventListener('pointerup', () => {
    if (!ctrl.dragging) return;
    ctrl.dragging = false;
    $('#seekTip').hidden = true;
    const p = html5Player();
    if (p) p.userSeek(ctrl.dragTime);
    updateControls();
  });
  seekBar.addEventListener('pointercancel', () => {
    ctrl.dragging = false;
    updateControls();
  });

  // ---- düğmeler
  $('#cPlay').addEventListener('click', togglePlay);
  $('#cBack').addEventListener('click', () => skip(-10));
  $('#cFwd').addEventListener('click', () => skip(10));
  $('#cMute').addEventListener('click', () => {
    const p = html5Player();
    if (!p) return;
    p.toggleMute();
    if (!p.isMuted() && p.getVolume() === 0) p.setVolume(0.5);
    updateControls();
  });
  $('#cVol').addEventListener('input', (e) => {
    const p = html5Player();
    if (!p) return;
    const vol = Number(e.target.value);
    p.setVolume(vol);
    p.setMuted(vol === 0);
    updateControls();
  });
  $('#cSubs').addEventListener('click', () => $('#subToggleBtn').click());
  $('#cFull').addEventListener('click', toggleFullscreen);
  $('#cChat').addEventListener('click', openFsChat);
  $('#controls').addEventListener('pointerenter', () => (ctrl.hovering = true));
  $('#controls').addEventListener('pointerleave', () => (ctrl.hovering = false));

  // ---- videoya tıkla: oynat/durdur, çift tıkla: tam ekran. Dokunmatikte ilk dokunuş kontrolleri gösterir.
  const wrapEl = $('#playerWrap');
  wrapEl.addEventListener('pointerdown', (e) => (ctrl.pointer = e.pointerType), true);
  wrapEl.addEventListener('pointermove', (e) => {
    updateSeekTip(e);
    if (e.pointerType === 'touch') return;
    ctrl.lastMove = Date.now();
    if (!wrapEl.classList.contains('show-controls')) updateControls();
  });
  $('#playerHost').addEventListener('click', () => {
    if (!html5Player()) return;
    if (ctrl.pointer === 'touch' && !wrapEl.classList.contains('show-controls')) return showControlsBriefly();
    togglePlay();
  });
  $('#playerHost').addEventListener('dblclick', () => {
    if (html5Player()) toggleFullscreen();
  });

  // Altyazı boyutu oynatıcı yüksekliğiyle orantılı olsun
  new ResizeObserver(([entry]) => {
    wrapEl.style.setProperty('--ph', `${Math.round(entry.contentRect.height)}px`);
  }).observe(wrapEl);

  // ---- tam ekrandayken sohbete yazma
  function openFsChat() {
    if (!isFullscreen()) return;
    $('#fsChat').hidden = false;
    $('#fsChatInput').focus();
    updateControls();
  }
  function closeFsChat() {
    $('#fsChat').hidden = true;
    $('#fsChatInput').value = '';
    $('#fsChatInput').blur();
    updateControls();
  }
  $('#fsChat').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('#fsChatInput').value.trim();
    if (text) emit('chat', { text });
    closeFsChat();
  });
  $('#fsChatInput').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeFsChat();
  });
  for (const ev of ['fullscreenchange', 'webkitfullscreenchange']) {
    document.addEventListener(ev, () => {
      if (!isFullscreen()) closeFsChat();
      updateControls();
    });
  }

  // ------------------------------------------------------------------ başlat
  initHome();
  // Test/hata ayıklama için
  window.__wp = { state, socket, expectedTime };
})();
