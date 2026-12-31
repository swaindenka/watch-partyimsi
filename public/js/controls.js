/* Kendi oynatıcı kontrollerimiz, tam ekran, ayarlar ve klavye kısayolları. */
import { $, state, canControl, fmtTime, emit, toast } from './core.js';
import { denyControl } from './playback.js';
import { renderControls } from './people.js';
import { renderAudioInfo } from './audio.js';
import { openFsChat, closeFsChat } from './chat.js';

const { canElementFullscreen } = window.WP;

export function isFullscreen() {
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

export function updateControls() {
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
  const dur = p.getDuration();
  const t = ctrl.dragging ? ctrl.dragTime : p.getTime();
  setIcon($('#cPlay'), p.isPaused() ? 'play' : 'pause');
  $('#cPlay').title = p.isPaused() ? 'Oynat (K)' : 'Durdur (K)';
  $('#cTime').textContent = `${fmtTime(t)} / ${dur ? fmtTime(dur) : '--:--'}`;
  const pct = dur ? Math.min(100, (t / dur) * 100) : 0;
  $('#seekPlayed').style.width = `${pct}%`;
  $('#seekThumb').style.left = `${pct}%`;
  updateSeekA11y(t, dur);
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

// ---- ekran okuyucu ve klavye: zaman çubuğu "12 dakika 5 saniye / 1 saat 40 dakika" diye okunur
function spokenTime(sec) {
  const total = Math.max(0, Math.floor(sec || 0));
  const parts = [[Math.floor(total / 3600), 'saat'], [Math.floor((total % 3600) / 60), 'dakika'], [total % 60, 'saniye']];
  return parts.filter(([n]) => n).map(([n, unit]) => `${n} ${unit}`).join(' ') || '0 saniye';
}
let lastSpoken = -1;
function updateSeekA11y(t, dur) {
  const now = Math.floor(t);
  const key = now + Math.floor(dur || 0) * 1e6;
  if (key === lastSpoken) return;
  lastSpoken = key;
  const el = $('#seekBar');
  el.setAttribute('aria-valuemin', '0');
  el.setAttribute('aria-valuemax', String(Math.floor(dur || 0)));
  el.setAttribute('aria-valuenow', String(now));
  el.setAttribute('aria-valuetext', `${spokenTime(t)}${dur ? `, toplam ${spokenTime(dur)}` : ''}`);
}

// ---- zaman çubuğu: tıkla / sürükle (bırakınca herkese yayılır), üzerine gelince saat
const seekBar = $('#seekBar');
function seekTimeAt(e) {
  const p = html5Player();
  const r = seekBar.getBoundingClientRect();
  const x = Math.min(Math.max(e.clientX - r.left, 0), r.width);
  return p && r.width ? (x / r.width) * p.getDuration() : 0;
}
// Ok tuşları sayfa genelinde zaten 10 sn sarar; çubuk odaktayken başa/sona da gidilebilir
seekBar.addEventListener('keydown', (e) => {
  if (e.key !== 'Home' && e.key !== 'End') return;
  const p = html5Player();
  const dur = p && p.getDuration();
  if (!dur) return;
  e.preventDefault();
  if (!canControl()) return denyControl();
  p.userSeek(e.key === 'Home' ? 0 : Math.max(0, dur - 5));
});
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

for (const ev of ['fullscreenchange', 'webkitfullscreenchange']) {
  document.addEventListener(ev, () => {
    if (!isFullscreen()) closeFsChat();
    updateControls();
  });
}
