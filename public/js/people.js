/* Oda kontrolleri, izleyenler listesi ve durum satırı. */
import { $, state, isHost, canControl, emit, colorFor, toast } from './core.js';
import { renderQueue } from './queue.js';
import { liveSupported } from './live-share.js';
import { renderSubtitleControls } from './subtitles.js';

// ------------------------------------------------------------------ oda kontrolleri

$('#hostOnlyToggle').addEventListener('change', (e) => {
  emit('mode', { mode: e.target.checked ? 'host' : 'everyone' });
});

$('#copyLinkBtn').addEventListener('click', async () => {
  const link = `${location.origin}/r/${state.roomId}`;
  const text = state.password ? `${link}\nOda şifresi: ${state.password}` : link;
  try {
    await navigator.clipboard.writeText(text);
    toast(state.password ? '🔗 Davet linki ve oda şifresi kopyalandı!' : '🔗 Davet linki kopyalandı! Arkadaşlarına gönder.');
  } catch {
    window.prompt('Davet linkini kopyala:', text.replace('\n', ' — '));
  }
});

// Oda şifresi: sahibi değiştirir, odadakiler görür (davet edebilsinler)
$('#passwordForm').addEventListener('submit', (e) => {
  e.preventDefault();
  emit('password', { password: $('#roomPassword').value.trim() || null });
});
$('#passwordClearBtn').addEventListener('click', () => {
  $('#roomPassword').value = '';
  emit('password', { password: null });
});

function renderPassword() {
  const host = Boolean(isHost());
  $('#passwordWrap').hidden = !host && !state.password;
  $('#passwordForm').hidden = !host;
  $('#passwordInfo').textContent = state.password ? `Şu anki şifre: ${state.password}` : 'Şifre yok: kodu bilen herkes girebilir.';
  $('#passwordClearBtn').hidden = !state.password;
}

// ------------------------------------------------------------------ çizim

export function renderControls() {
  const allowed = canControl();
  $('#modeWrap').hidden = !isHost();
  $('#hostOnlyToggle').checked = state.controlMode === 'host';
  $('#modeBadge').hidden = allowed;
  $('#sourceBar').classList.toggle('disabled', !allowed);
  for (const el of $('#sourceForm').elements) el.disabled = !allowed;
  $('#fileInput').disabled = !allowed;
  $('#fileBtn').classList.toggle('disabled', !allowed);
  $('#queueLiveBtn').hidden = !liveSupported;
  $('#liveBtn').hidden = !liveSupported; // telefonlarda (iPhone/Android) video yakalanamıyor
  $('#liveInput').disabled = !allowed;
  $('#liveBtn').classList.toggle('disabled', !allowed);
  $('#waitWrap').hidden = !isHost();
  $('#waitToggle').checked = state.waitForAll;
  renderPassword();
  renderQueue();
  renderSubtitleControls();
}

export function renderUsers() {
  const list = $('#userList');
  list.innerHTML = '';
  $('#userCount').textContent = state.users.length;
  for (const u of state.users) {
    const li = document.createElement('li');
    li.dataset.user = u.id;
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
    if (u.voice) {
      const mic = document.createElement('span');
      mic.className = 'umic';
      mic.textContent = u.voice === 'muted' ? '🔇' : '🎙️';
      mic.title = u.voice === 'muted' ? 'Sesli sohbette, mikrofonu kapalı' : 'Sesli sohbette';
      li.append(mic);
    }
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
      const kick = document.createElement('button');
      kick.className = 'tiny ghost';
      kick.textContent = '🚪';
      kick.title = `${u.name}: odadan çıkar`;
      kick.setAttribute('aria-label', kick.title);
      kick.addEventListener('click', () => {
        if (window.confirm(`${u.name} odadan çıkarılsın mı? Aynı yerden tekrar giremez.`)) emit('kick', { userId: u.id });
      });
      li.append(btn, kick);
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

export function renderNowPlaying() {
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

export function renderSync(drift) {
  state.lastDrift = drift;
  const ms = Math.round(Math.abs(drift) * 1000);
  const el = $('#syncInfo');
  el.textContent = `⏱ fark: ${ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} sn`}`;
  el.className = ms < 300 ? 'muted good' : ms < 1500 ? 'muted warn' : 'muted bad';
}
