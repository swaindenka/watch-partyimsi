/* Ses: sunucuda çevrilen sesi bağlama ve "ses çalmıyor" uyarısı. */
import { $, state, toast } from './core.js';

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
  el.textContent = text;
  el.className = cls;
  // Sesi hazır olmayan bir yere atlanınca bir kez açıkla
  if (ahead && !aheadNoticeShown) {
    aheadNoticeShown = true;
    toast(`🔇 Bu kısmın sesi henüz hazır değil (%${pct} çevrildi). Sunucu ilerledikçe ses kendiliğinden gelecek.`, 7000);
  } else if (!ahead) {
    aheadNoticeShown = false;
  }
}

/** Video birkaç saniye oynadıktan sonra sesin gerçekten çözülüp çözülmediğine bakar. */
export function checkAudio() {
  const p = state.player;
  if (!p || !p.video || p.audioChecked || !p.ready || p.isPaused() || p.isBuffering()) return;
  // Sunucu bu videonun sesini kontrol ediyor/çeviriyorsa erken uyarı verme
  const a = state.source && state.source.audio;
  if (p.hasExternalAudio() || (a && ['probing', 'queued', 'working', 'ready'].includes(a.state))) return;
  p.playedFor = (p.playedFor || 0) + 0.5;
  if (p.playedFor < 3) return;
  p.audioChecked = true;
  if (p.audioMissing() === true) {
    state.audioWarned = true;
    // Neden çözülemediğini açıkla: yerel dosya mı, sunucu mu çeviremedi?
    let why = "Çözüm: dosyanın sesini AAC'ye çevirmek — komut README'de.";
    if (p.kind === 'live') {
      why =
        "Paylaşan kişinin tarayıcısı bu videonun sesini çözemiyor, bu yüzden ses yayına girmiyor. Paylaşan kişi dosyanın " +
        "sesini README'deki ffmpeg komutuyla AAC'ye çevirip tekrar paylaşmalı.";
    } else if (state.source && state.source.type === 'live') {
      why =
        "Tarayıcın bu dosyanın sesini çözemiyor, bu yüzden izleyicilere de ses gitmiyor. Dosyanın sesini README'deki " +
        "ffmpeg komutuyla bir kez AAC'ye çevirip tekrar paylaş.";
    } else if (state.source && state.source.type === 'file') {
      why =
        'Ses düzeltici şimdilik sadece link ile açılan videolarda çalışıyor; yerel dosyanın sesini README\'deki ' +
        'ffmpeg komutuyla bir kez AAC\'ye çevirin.';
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
