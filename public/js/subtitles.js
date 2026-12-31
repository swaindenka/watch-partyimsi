/* Altyazı: paylaşılan altyazıyı uygulama, yükleme, OpenSubtitles araması ve zamanlama penceresi. */
import { $, state, socket, canControl, emit, toast } from './core.js';
import { denyControl } from './playback.js';
import { updateControls } from './controls.js';
import { renderEmbeddedButton } from './embedded-subs.js';

const { toVtt, readSubtitleFile, computeSync, ratioLabel } = window.WP;

export function setSubtitle(sub) {
  if (sub && (!state.source || sub.sourceId !== state.source.id)) sub = null;
  const changed = (sub && sub.id) !== (state.subtitle && state.subtitle.id);
  state.subtitle = sub || null;
  if (changed) state.subtitleHidden = false; // yeni altyazı gelince herkese göster
  applySubtitleToPlayer();
  renderSubtitleControls();
}

/** Odadaki altyazıyı (varsa) yerel oynatıcıya uygular; oynatıcı sonradan hazır olursa onReady tekrar çağırır. */
export function applySubtitleToPlayer() {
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

export function renderSubtitleControls() {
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
  renderEmbeddedButton();
  const search = $('#subSearchBtn');
  search.hidden = !s || s.type === 'youtube'; // özellik kapalıysa da görünür; tıklayınca nedenini açıklar
  search.disabled = !canUpload;
  if (!canUpload && $('#subsDialog').open) $('#subsDialog').close();
  updateControls(); // CC düğmesi hemen güncellensin
}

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

// ------------------------------------------------------------------ OpenSubtitles arama penceresi

export function renderLanguageOptions() {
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

export function describeSync(sync) {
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
export function renderSyncDialog() {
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
