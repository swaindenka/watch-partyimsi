/* Video seçimi: link ve yerel dosya. */
import { $, state, canControl, emit, toast } from './core.js';
import { fileMatches, createPlayer, denyControl } from './playback.js';

const { Html5Player, parseSourceInput, openSubtitlesHash } = window.WP;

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
