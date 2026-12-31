/* Ses: sunucuda ya da bu bilgisayarda çevrilen sesi bağlama ve "ses çalmıyor" uyarısı. */
import { $, state, toast } from './core.js';
import { currentFile } from './embedded-subs.js';
import { LocalAudio, cannotPlay, fileInfo, localAudioSupported } from './local-audio.js';

const canFixLocally = () => Boolean(state.features.localAudioFix) && localAudioSupported();

/** Yerel dosya açıldı: sesi bu tarayıcıda çalmayacak bir biçimdeyse beklemeden çevirmeye başla. */
export async function prepareLocalAudio() {
  const p = state.player;
  const file = currentFile();
  if (!p || p.kind !== 'html5' || !file || !canFixLocally()) return;
  const info = await fileInfo(file);
  if (state.player !== p || !p.ready || !info) return;
  const track = info.audio.find((a) => a.isDefault) || info.audio[0];
  if (track && cannotPlay(track.codec)) startLocalAudio(p, file, track);
}

function startLocalAudio(p, file, track) {
  if (p.extLocal || p.localAudioError || !p.getDuration()) return;
  const local = new LocalAudio({
    file,
    track: track ? track.index : 0,
    codec: track ? track.codec : '',
    duration: p.getDuration(),
    getTime: () => p.getTime(),
    onError: (err) => {
      if (state.player !== p) return;
      p.localAudioError = err.message;
      p.setExternalAudio(null);
      p.audioChecked = false; // uyarı, nedeniyle birlikte gösterilsin
    },
  });
  p.setLocalAudio(local);
  if (state.liveRole === 'sharer' && state.broadcaster) state.broadcaster.setAudioTrack(p.broadcastLocalAudio());
  state.audioWarned = false;
  $('#audioWarn').hidden = true;
}

/** Sunucuda çevrilen sesi (varsa) oynatıcıya bağla. */
export function applyExternalAudio() {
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
export function renderAudioInfo(p) {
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
  const local = p && p.extLocal;
  if (local) {
    text = `🔊 ses bu cihazda düzeltiliyor${local.codec ? ` (${local.codec.toUpperCase()})` : ''}`;
    if (!local.started) text = '🔊 ses düzeltici hazırlanıyor (ilk seferde ~12 MB iner)…';
    else if (ahead) text = '🔇 bu kısmın sesi hazırlanıyor…';
    cls = ahead ? 'warn' : 'muted';
  }
  el.textContent = text;
  el.className = cls;
  if (local) return;
  // Sesi hazır olmayan bir yere atlanınca bir kez açıkla
  if (ahead && !aheadNoticeShown) {
    aheadNoticeShown = true;
    toast(`🔇 Bu kısmın sesi henüz hazır değil (%${pct} çevrildi). Sunucu ilerledikçe ses kendiliğinden gelecek.`, 7000);
  } else if (!ahead) {
    aheadNoticeShown = false;
  }
}

/** Video birkaç saniye oynadıktan sonra sesin gerçekten çözülüp çözülmediğine bakar. */
export async function checkAudio() {
  const p = state.player;
  if (!p || !p.video || p.audioChecked || !p.ready || p.isPaused() || p.isBuffering()) return;
  // Sunucu bu videonun sesini kontrol ediyor/çeviriyorsa erken uyarı verme
  const a = state.source && state.source.audio;
  if (p.hasExternalAudio() || (a && ['probing', 'queued', 'working', 'ready'].includes(a.state))) return;
  p.playedFor = (p.playedFor || 0) + 0.5;
  if (p.playedFor < 3) return;
  p.audioChecked = true;
  if (p.audioMissing() === true) {
    const file = currentFile();
    const info = file && (await fileInfo(file));
    if (state.player !== p || p.hasExternalAudio()) return;
    // Biçimden anlaşılmamıştı ama ses gerçekten çözülmüyor: bu bilgisayarda çevirmeyi dene
    if (file && !p.localAudioError && canFixLocally() && !(info && !info.audio.length)) {
      return startLocalAudio(p, file, info && (info.audio.find((x) => x.isDefault) || info.audio[0]));
    }
    state.audioWarned = true;
    // Neden çözülemediğini açıkla: yerel dosya mı, sunucu mu çeviremedi?
    let why = "Çözüm: dosyanın sesini AAC'ye çevirmek — komut README'de.";
    if (info && !info.audio.length) why = 'Bu dosyanın içinde hiç ses yok.';
    else if (p.localAudioError) {
      why = `Ses bu cihazda çevrilemedi (${p.localAudioError}). Dosyanın sesini README'deki ffmpeg komutuyla bir kez AAC'ye çevirin.`;
    } else if (p.kind === 'live') {
      why =
        "Paylaşan kişinin tarayıcısı bu videonun sesini çözemiyor, bu yüzden ses yayına girmiyor. Paylaşan kişi dosyanın " +
        "sesini README'deki ffmpeg komutuyla AAC'ye çevirip tekrar paylaşmalı.";
    } else if (state.source && state.source.type === 'live') {
      why =
        "Tarayıcın bu dosyanın sesini çözemiyor, bu yüzden izleyicilere de ses gitmiyor. Dosyanın sesini README'deki " +
        "ffmpeg komutuyla bir kez AAC'ye çevirip tekrar paylaş.";
    } else if (state.source && state.source.type === 'file') {
      why =
        "Bu tarayıcı dosyanın sesini çözemiyor ve düzelticiyi de çalıştıramıyor. Chrome, Edge ya da Firefox'un güncel " +
        "sürümünü deneyin ya da sesi README'deki ffmpeg komutuyla bir kez AAC'ye çevirin.";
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
