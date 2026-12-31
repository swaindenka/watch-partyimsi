/* Canlı paylaşım (WebRTC): yayıncı / izleyici rolleri ve durum satırı. */
import {
  $,
  state,
  socket,
  serverNow,
  canControl,
  fmtSize,
  showOverlay,
  liveFiles,
  fileFor,
  rememberFile,
  showError,
  expectedTime,
  emit,
  toast,
} from './core.js';
import { destroyPlayer, fileMatches, createPlayer, reconcile, denyControl } from './playback.js';

const { Html5Player, LivePlayer } = window.WP;
const { LiveBroadcaster, LiveReceiver, canBroadcast } = window.WPLive;

const rtcIceServers = () => (state.features.rtc && state.features.rtc.iceServers) || [];
const sendRtc = (to, data) => socket.connected && socket.emit('rtc', { to, data });

/**
 * Canlı paylaşımda bu sekmenin rolünü belirler: yayıncı (dosyayı oynatıp herkese gönderir) ya da izleyici.
 * Odadaki yayıncı değiştikçe (ayrıldı, sayfayı yeniledi, başkası devraldı) tekrar çağrılır.
 */
export function setupLive() {
  const s = state.source;
  if (!s || s.type !== 'live' || state.replaced || !state.me) return;
  const mine = state.sharerId && state.sharerId === state.me.id;
  const haveFile = Boolean(fileFor(liveFiles, s));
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
  createPlayer(Html5Player, { file: fileFor(liveFiles, s) }); // hazır olunca yayın başlar (startBroadcast)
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
export function startBroadcast(player) {
  const s = state.source;
  if (state.broadcaster || !player.video) return;
  try {
    state.broadcaster = new LiveBroadcaster({
      video: player.video,
      sourceId: s.id,
      iceServers: rtcIceServers(),
      quality: $('#liveQuality').value,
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
export function keepLivePlaying(p) {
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
export function requestPlayback(action, t) {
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

export const liveSupported = canBroadcast();

// Yayın kalitesi: paylaşanın yükleme hızına göre (yayın kesilmeden değişir)
$('#liveQuality').value = localStorage.getItem('wp:liveQuality') || 'normal';
if (!$('#liveQuality').value) $('#liveQuality').value = 'normal';
$('#liveQuality').addEventListener('change', (e) => {
  localStorage.setItem('wp:liveQuality', e.target.value);
  if (state.broadcaster) state.broadcaster.setQuality(e.target.value);
  renderLiveInfo();
});

/** Durum satırı ve oynatıcı üstündeki canlı paylaşım bilgisi. */
export function renderLiveInfo() {
  const s = state.source;
  const info = $('#liveInfo');
  const notice = $('#liveNotice');
  $('#liveQualityWrap').hidden = !s || s.type !== 'live' || state.liveRole !== 'sharer';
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
      ? `📡 Canlı yayındasın · ${b.viewerCount}/${others} izleyici bağlı · ~${Math.round(b.uploadMbps * Math.max(1, b.viewerCount))} Mbit/sn yükleme · bu sekmeyi kapatma`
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

/** Canlı paylaşımı sürdür: sayfayı yenileyen yayıncı ya da yayıncı yokken dosyası olan biri. */
async function resumeLive(file) {
  const s = state.source;
  if (!file || !s || s.type !== 'live') return;
  if (!fileMatches(file, s)) {
    return toast(`⚠️ Seçtiğin dosya (${file.name}) yayındakiyle (${s.title}) aynı değil.`, 7000);
  }
  rememberFile(liveFiles, file);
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
