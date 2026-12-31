/* Video seçimi: link, yerel dosya, canlı paylaşım dosyası. Birden fazla dosya seçilirse kalanlar listeye eklenir. */
import { $, state, canControl, emit, toast, localFiles, liveFiles, fileKey, rememberFile } from './core.js';
import { fileMatches, createPlayer, denyControl } from './playback.js';
import { liveSupported } from './live-share.js';

const { Html5Player, parseSourceInput, openSubtitlesHash } = window.WP;

const VIDEO_RE = /\.(mkv|mp4|m4v|webm|mov|avi|ts|ogv)$/i;
/** Bölümler doğru sırada olsun: "2. bölüm" "10. bölüm"den önce gelir. */
const byName = (a, b) => a.name.localeCompare(b.name, 'tr', { numeric: true, sensitivity: 'base' });

function takeFiles(input) {
  const files = [...input.files].filter((f) => f.type.startsWith('video/') || VIDEO_RE.test(f.name) || input.files.length === 1);
  input.value = '';
  return files.sort(byName);
}

async function hashOf(file) {
  try {
    return await openSubtitlesHash(file); // altyazının birebir bu sürüm için bulunmasına yardım eder
  } catch {
    return null; // hash olmadan da isimle aranır
  }
}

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
      done(reject, new Error(`Tarayıcın bu dosyayı açamıyor (biçimi desteklenmiyor): ${file.name}. MP4 ya da WebM bir dosya deneyin.`))
    );
    v.src = url;
  });
}

/** Herkesin kendi kopyasını seçtiği yerel dosya. */
async function fileSource(file) {
  rememberFile(localFiles, file);
  return { type: 'file', title: file.name, size: file.size, hash: await hashOf(file) };
}

/** Canlı paylaşım: dosyayı ben oynatırım, görüntü ve ses odadaki herkese doğrudan gider. */
async function liveSource(file) {
  const duration = await probeDuration(file);
  rememberFile(liveFiles, file);
  return { type: 'live', title: file.name, size: file.size, hash: await hashOf(file), duration };
}

/** Dosyaları sırayla hazırla; açılamayanı atla ve nedenini söyle. */
async function describeAll(files, describe) {
  const out = [];
  for (const file of files) {
    try {
      out.push(await describe(file));
    } catch (err) {
      toast(`⚠️ ${err.message}`, 7000);
    }
  }
  return out;
}

/** @param {boolean} queueOnly  true: çalan videoya dokunmadan hepsini listeye ekle */
async function openFiles(input, describe, queueOnly) {
  const files = takeFiles(input);
  if (!files.length) return;
  if (!canControl()) return denyControl();
  if (describe === liveSource && !liveSupported) {
    return toast('⚠️ Bu tarayıcı canlı paylaşım yapamıyor. Bilgisayarda Chrome, Edge ya da Firefox kullanın.', 6000);
  }
  if (!queueOnly) {
    // İlk video beklemeden açılsın, kalanlar arkadan listeye girsin
    const [first] = await describeAll([files.shift()], describe);
    if (first) emit('source', first);
  }
  const rest = await describeAll(files, describe);
  if (rest.length) emit('queue:add', { items: rest });
}

$('#fileInput').addEventListener('change', (e) => openFiles(e.target, fileSource, false));
$('#liveInput').addEventListener('change', (e) => openFiles(e.target, liveSource, false));
$('#queueFileInput').addEventListener('change', (e) => openFiles(e.target, fileSource, true));
$('#queueLiveInput').addEventListener('change', (e) => openFiles(e.target, liveSource, true));

function readLink() {
  if (!canControl()) return denyControl();
  const src = parseSourceInput($('#sourceInput').value);
  if (!src) return toast('⚠️ Geçerli bir YouTube ya da video linki gir.');
  $('#sourceInput').value = '';
  return src;
}
$('#sourceForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const src = readLink();
  if (src) emit('source', src);
});
$('#queueLinkBtn').addEventListener('click', () => {
  const src = readLink();
  if (src) emit('queue:add', { items: [src] });
});

// Odada yerel dosya izleniyor: kendi kopyamı seç (sonraki bölümler de birlikte seçilebilir)
$('#fileJoinInput').addEventListener('change', (e) => {
  const files = takeFiles(e.target);
  const s = state.source;
  if (!files.length || !s || s.type !== 'file') return;
  for (const f of files) rememberFile(localFiles, f);
  const file = files.find((f) => fileMatches(f, s)) || files[0];
  if (!fileMatches(file, s)) {
    toast(`⚠️ Seçtiğin dosya (${file.name}) odadakiyle aynı görünmüyor; yine de açılıyor.`, 6000);
    localFiles.set(fileKey(s), file);
  }
  createPlayer(Html5Player, { file });
});
