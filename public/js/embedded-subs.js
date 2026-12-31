/* MKV dosyasının içindeki altyazılar: listele, seçileni metin olarak çıkarıp odadaki herkese yükle. */
import { $, state, canControl, isHost, emit, toast, actionToast, localFiles, liveFiles, fileFor } from './core.js';
import { fileInfo } from './local-audio.js';
import { extractSubtitle, langName, shortLang } from './media-file.js';

let subs = []; // bu videonun dosyasındaki altyazılar
let running = null; // sürmekte olan çıkarma (AbortController)

/** Çalan videonun bu bilgisayardaki dosyası (varsa). */
export function currentFile() {
  const s = state.source;
  if (!s) return null;
  if (s.type === 'file') return fileFor(localFiles, s);
  return s.type === 'live' && state.liveRole === 'sharer' ? fileFor(liveFiles, s) : null;
}

const trackLabel = (t) => [langName(t.lang), t.name, t.forced ? 'yalnızca yabancı konuşmalar' : ''].filter(Boolean).join(' · ');

export function resetEmbedded() {
  if (running) running.abort();
  running = null;
  subs = [];
  if ($('#embedDialog').open) $('#embedDialog').close();
  renderEmbeddedButton();
}

export function renderEmbeddedButton() {
  $('#subEmbedBtn').hidden = !subs.length;
  $('#subEmbedBtn').disabled = !canControl();
}

/** Dosya açıldı: içinde altyazı varsa düğmeyi göster, odanın dilinde olanı öner. */
export async function checkEmbedded() {
  const file = currentFile();
  const src = state.source;
  if (!file) return;
  const info = await fileInfo(file);
  if (state.source !== src || currentFile() !== file) return;
  subs = info ? info.subs : [];
  renderEmbeddedButton();
  const best = subs
    .filter((t) => t.format && !t.forced && shortLang(t.lang) === shortLang(state.subtitleLang))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))[0];
  if (!best || !(isHost() || state.liveRole === 'sharer') || !canControl()) return;
  setTimeout(() => {
    // Otomatik altyazı araması birebir sonucu bulduysa tekrar sorma
    if (state.source !== src || state.subtitle) return;
    actionToast(`💬 Bu dosyanın içinde altyazı var: ${langName(best.lang)}`, 'Herkese yükle', () => useTrack(best));
  }, 1500);
}

async function useTrack(track) {
  const file = currentFile();
  const src = state.source;
  if (!file || running) return;
  if (!canControl()) return toast('🔒 Kontrol şu an sadece oda sahibinde.');
  const ctl = new AbortController();
  running = ctl;
  renderDialog();
  const progress = (p) => ($('#embedStatus').textContent = `⏳ Dosya taranıyor: %${Math.floor(p * 100)}`);
  if (file.size > 2e9) toast('⏳ Altyazı dosyadan alınıyor, büyük dosyada biraz sürebilir…', 5000);
  try {
    const vtt = await extractSubtitle(file, track.number, { onProgress: progress, signal: ctl.signal });
    if (state.source !== src) return;
    if (new Blob([vtt]).size > 900 * 1024) throw new Error('Altyazı çok büyük (en fazla 900 KB).');
    emit('subtitle', { label: `${trackLabel(track)} (dosyadan)`.slice(0, 200), vtt });
    if ($('#embedDialog').open) $('#embedDialog').close();
  } catch (err) {
    if (err.name === 'AbortError') return;
    $('#embedStatus').textContent = `⚠️ ${err.message}`;
    toast(`⚠️ Altyazı alınamadı: ${err.message}`, 6000);
  } finally {
    if (running === ctl) running = null;
    for (const b of $('#embedList').querySelectorAll('button')) b.disabled = false;
  }
}

function renderDialog() {
  $('#embedList').replaceChildren(
    ...subs.map((t) => {
      const li = document.createElement('li');
      const name = document.createElement('div');
      name.className = 'sub-info';
      name.textContent = trackLabel(t);
      li.append(name);
      if (t.format) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'primary tiny';
        b.textContent = 'Herkese yükle';
        b.disabled = Boolean(running);
        b.addEventListener('click', () => useTrack(t));
        li.append(b);
      } else {
        const why = document.createElement('small');
        why.className = 'muted';
        why.textContent = 'resim biçiminde, kullanılamıyor';
        li.append(why);
      }
      return li;
    })
  );
}

$('#subEmbedBtn').addEventListener('click', () => {
  $('#embedStatus').textContent = 'Seçtiğin altyazı odadaki herkese yüklenir.';
  renderDialog();
  $('#embedDialog').showModal();
});
$('#embedCloseBtn').addEventListener('click', () => $('#embedDialog').close());
$('#embedDialog').addEventListener('click', (e) => e.target === e.currentTarget && e.currentTarget.close());
