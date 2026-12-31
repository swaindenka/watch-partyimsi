/* Oynatıcı yönetimi ve senkron: odanın durumuna yaklaştırma, yerel işlemleri odaya bildirme, izleyen durumu. */
import {
  $,
  state,
  socket,
  serverNow,
  canControl,
  fmtTime,
  fmtSize,
  showOverlay,
  localFiles,
  fileFor,
  showError,
  expectedTime,
  emit,
  actionToast,
  toast,
} from './core.js';
import { setupLive, startBroadcast, keepLivePlaying, requestPlayback } from './live-share.js';
import { setSubtitle, applySubtitleToPlayer } from './subtitles.js';
import { renderUsers, renderNowPlaying, renderSync } from './people.js';
import { applyExternalAudio, checkAudio, prepareLocalAudio } from './audio.js';
import { checkEmbedded, resetEmbedded } from './embedded-subs.js';
import { updateControls } from './controls.js';

const { Html5Player, YouTubePlayer } = window.WP;

// ------------------------------------------------------------------ ayarlar
const SYNC_INTERVAL_MS = 500; // ne sıklıkla kayma kontrolü yapılır
const RATE_DRIFT = 0.15; // bu kadar (sn) kayma olursa hız ile yumuşakça yakala
const HARD_DRIFT_HTML5 = 1.5; // bundan fazlaysa doğrudan atla
const HARD_DRIFT_YT = 1.0;
const USER_SEEK_THRESHOLD = 1.0; // kullanıcı seek'i saymak için gereken minimum fark

export function destroyPlayer() {
  if (state.broadcaster) state.broadcaster.close();
  if (state.receiver) state.receiver.close();
  state.broadcaster = null;
  state.receiver = null;
  state.liveRole = null;
  state.liveState = null;
  $('#liveNotice').hidden = true;
  resetEmbedded();
  if (state.player) state.player.destroy();
  state.player = null;
  state.blocked = false;
  state.playerError = null;
  state.audioWarned = false;
  $('#audioWarn').hidden = true;
  $('#playerHost').innerHTML = '';
}

export function fileMatches(file, source) {
  return file && source && file.name === source.title && (source.size == null || file.size === source.size);
}

export function applySource(source, playback, subtitle) {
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
  state.statusSent = null; // yeni videonun durumu hemen bildirilsin

  if (source.type === 'youtube') {
    createPlayer(YouTubePlayer, { videoId: source.videoId });
  } else if (source.type === 'url') {
    createPlayer(Html5Player, { url: source.url });
  } else if (source.type === 'file') {
    const file = fileFor(localFiles, source);
    if (file) {
      createPlayer(Html5Player, { file });
    } else {
      $('#fileTitle').textContent = `${source.title}${source.size ? ` (${fmtSize(source.size)})` : ''}`;
      showOverlay('#filePrompt');
    }
  } else if (source.type === 'live') {
    setupLive();
  }
}

// ---- canlı paylaşım

export function createPlayer(Klass, src) {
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
      prepareLocalAudio();
      checkEmbedded();
      reconcile(true);
      offerResume();
    },
    onPlay: () => state.player === player && onLocalPlay(),
    onPause: () => state.player === player && onLocalPause(),
    onSeek: () => state.player === player && onLocalSeek(),
    onEnded: () => state.player === player && onLocalEnded(),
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
export function reconcile(force) {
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

export function denyControl() {
  toast('🔒 Kontrol şu an sadece oda sahibinde.');
  reconcile(true);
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

/** Video bitti: listede sıradaki varsa sunucu geri sayımı başlatır. */
function onLocalEnded() {
  if (state.source && canControl()) socket.emit('ended', { sourceId: state.source.id });
}

function onLocalSeek() {
  if (!state.pb) return;
  const t = state.player.getTime();
  if (Math.abs(t - expectedTime()) < USER_SEEK_THRESHOLD) return;
  if (!canControl()) return denyControl();
  state.pb = { playing: state.pb.playing, time: t, updatedAt: serverNow() };
  emit('seek', { time: t });
}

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
  socket.emit('status', { status, drift, noAudio, sourceId: state.source ? state.source.id : null });
}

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
