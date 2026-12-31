/* Giriş ekranı, odaya katılma ve sunucu olayları. */
import { $, state, clientId, socket, newRoomCode, fmtTime, showOverlay, expectedTime, toast } from './core.js';
import { destroyPlayer, applySource, reconcile } from './playback.js';
import { setupLive, renderLiveInfo } from './live-share.js';
import {
  setSubtitle,
  applySubtitleToPlayer,
  renderLanguageOptions,
  describeSync,
  renderSyncDialog,
} from './subtitles.js';
import { renderControls, renderUsers } from './people.js';
import { applyExternalAudio } from './audio.js';
import { renderMessages, appendMessage, renderReactions, floatEmoji } from './chat.js';
import { setQueue, showUpNext } from './queue.js';
import { leaveVoice, rejoinVoice, syncVoicePeers, renderVoice, voiceState } from './voice.js';
import './device.js';
import './sources.js';
import './controls.js';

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
  state.password = sessionStorage.getItem(`wp:pw:${code}`); // sayfa yenilenince tekrar sorulmasın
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
  leaveVoice();
  socket.emit('leave');
  resetRoomState();
  history.replaceState(null, '', '/');
  $('#inviteNote').hidden = true;
  $('#codeInput').value = '';
  showHome();
});

function resetRoomState() {
  leaveVoice();
  showUpNext(null);
  destroyPlayer();
  setQueue([]);
  Object.assign(state, {
    roomId: null,
    me: null,
    hostId: null,
    users: [],
    source: null,
    pb: null,
    playerSourceId: null,
    sharerId: null,
    sharerHash: null,
    hostHash: null,
    password: null,
    messages: [],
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
  socket.emit('join', { roomId: state.roomId, name: state.name, clientId, password: state.password || undefined }, (res) => {
    state.joining = false;
    if (res && res.needPassword) return askPassword(res.error);
    if (!res || res.error) {
      resetRoomState();
      showHome((res && res.error) || 'Odaya katılınamadı.');
      return;
    }
    // Sunucu yeniden başlamış ama bizde odanın son hâli var: odayı geri kur (sahibi, kilidi, listesi ve sohbetiyle)
    const restore = state.me && (res.created || (res.restorable && state.bootId !== res.bootId)) ? buildRestorePayload() : null;
    state.bootId = res.bootId;
    state.me = res.you;
    if (!restore) setPassword(res.password);
    state.statusSent = null; // yeni bağlantıda durumu yeniden bildir
    // Kabaca saat farkı (syncClock daha hassasını hesaplar)
    if (!Number.isFinite(state.clockRtt)) state.clockOffset = res.room.serverNow - Date.now();
    renderReactions(res.reactions || []);
    state.features = res.features || {};
    state.languages = res.languages || {};
    renderLanguageOptions();
    renderMessages(res.messages || []);

    if (restore) {
      socket.emit('restore', restore, (r) => {
        if (r && r.ok) {
          setPassword(r.password);
          renderMessages(r.messages || []);
        }
        finishJoin((r && r.room) || res.room);
      });
      return;
    }
    finishJoin(res.room);
  });
}

/** Şifreli oda: şifreyi sor, doğruysa kaldığı yerden katıl. */
function askPassword(message) {
  $('#passwordAskText').textContent = message || 'Bu oda şifreli.';
  $('#passwordAsk').value = '';
  if (!$('#passwordDialog').open) $('#passwordDialog').showModal();
}
$('#passwordAskForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const value = $('#passwordAsk').value.trim();
  if (!value) return;
  state.password = value;
  $('#passwordDialog').close('gir');
  sendJoin();
});
$('#passwordAskCancel').addEventListener('click', () => $('#passwordDialog').close());
$('#passwordDialog').addEventListener('close', () => {
  const entered = $('#passwordDialog').returnValue === 'gir';
  $('#passwordDialog').returnValue = '';
  if (entered) return;
  resetRoomState();
  showHome();
});

function setPassword(password) {
  state.password = password || null;
  if (!state.roomId) return;
  if (password) sessionStorage.setItem(`wp:pw:${state.roomId}`, password);
  else sessionStorage.removeItem(`wp:pw:${state.roomId}`);
}
socket.on('password', ({ password }) => {
  setPassword(password);
  renderControls();
});

// Oda sahibi çıkardı ya da (sunucu yeniden başlayınca) şifre gerekiyor
socket.on('kicked', ({ error, needPassword } = {}) => {
  if (needPassword) return askPassword(error);
  resetRoomState();
  showHome(error);
});

function finishJoin(room) {
  rejoinVoice();
  setQueue(room.queue);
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
    hostHash: state.hostHash,
    sharerHash: state.sharerHash,
    controlMode: state.controlMode,
    waitForAll: state.waitForAll,
    password: state.password,
    queue: state.queue,
    messages: state.messages,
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
  showUpNext(null);
  if (!by) toast(`🎬 Sıradaki video: ${source.title}`);
  else if (state.me && byId !== state.me.id) toast(`🎬 ${by} yeni video açtı`);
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
  setPassword(room.password);
  renderMessages(room.messages || []);
  setQueue(room.queue);
  applyMeta(room);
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
  state.hostHash = meta.hostHash || null;
  state.sharerHash = meta.sharerHash || state.sharerHash;
  state.controlMode = meta.controlMode;
  if (meta.subtitleLang) state.subtitleLang = meta.subtitleLang;
  if (typeof meta.waitForAll === 'boolean') state.waitForAll = meta.waitForAll;
  state.users = meta.users;
  state.sharerId = meta.sharerId || null;
  renderUsers();
  renderControls();
  syncVoicePeers();
  // Canlı paylaşımda yayıncı değişti / ayrıldı / geri geldi
  const s = state.source;
  if (s && s.type === 'live' && state.playerSourceId === s.id) setupLive();
  renderLiveInfo();
}

// ------------------------------------------------------------------ başlat
initHome();
renderVoice();
// Test/hata ayıklama için
window.__wp = { state, socket, expectedTime, voice: voiceState };
