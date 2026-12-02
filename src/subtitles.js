'use strict';

/** OpenSubtitles dil kodları ve Türkçe adları (arayüzdeki seçim listesi). */
const LANGUAGES = Object.freeze({
  tr: 'Türkçe',
  en: 'İngilizce',
  de: 'Almanca',
  fr: 'Fransızca',
  es: 'İspanyolca',
  it: 'İtalyanca',
  nl: 'Felemenkçe',
  'pt-br': 'Portekizce (Brezilya)',
  ru: 'Rusça',
  ar: 'Arapça',
  fa: 'Farsça',
  az: 'Azerbaycan Türkçesi',
  el: 'Yunanca',
  bg: 'Bulgarca',
  ja: 'Japonca',
  ko: 'Korece',
});

function normalizeLang(value, fallback = 'tr') {
  const code = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(LANGUAGES, code) ? code : fallback;
}

// UTF-8 olmayan eski altyazılar için dile göre en olası Windows kod sayfası
const FALLBACK_ENCODING = {
  tr: 'windows-1254',
  az: 'windows-1254',
  ru: 'windows-1251',
  bg: 'windows-1251',
  ar: 'windows-1256',
  fa: 'windows-1256',
  el: 'windows-1253',
};

/** Altyazı dosyasının baytlarını metne çevirir (UTF-8/UTF-16, değilse dile göre kod sayfası). */
function decodeSubtitle(buf, lang) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  } catch {
    return new TextDecoder(FALLBACK_ENCODING[lang] || 'windows-1252').decode(bytes);
  }
}

/** SRT -> WebVTT (istemcideki toVtt ile aynı kurallar). VTT ise olduğu gibi döner. */
function toVtt(text) {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (/^WEBVTT/.test(clean)) return clean;
  const body = clean.replace(/(\d{1,2}:\d{2}:\d{2}),(\d{1,3})/g, (_, hms, ms) => {
    const parts = hms.split(':');
    parts[0] = parts[0].padStart(2, '0');
    return `${parts.join(':')}.${ms.padEnd(3, '0')}`;
  });
  return `WEBVTT\n\n${body}`;
}

const QUALITY_TAGS =
  /(?:^|\s)(2160p|1080p|720p|576p|480p|4k|uhd|blu-?ray|brrip|bdrip|bdremux|remux|web-?dl|web-?rip|web|hdtv|dvdrip|dvdscr|hdrip|hdcam|cam|x264|x265|h ?264|h ?265|hevc|avc|aac\d?|ac3|eac3|ddp?\d?|dts|atmos|proper|repack|extended|unrated|uncut|directors? cut|imax|hdr\d*|dv|10bit|8bit|multi|dual|türkçe|turkce|dublaj|altyazılı|altyazili|tr ?dublaj|nf|amzn|dsnp|hmax|atvp)(?=\s|$)/i;

/**
 * Dosya/sürüm adından arama bilgisi çıkarır.
 *   "The.Matrix.1999.1080p.BluRay.x264-GROUP.mkv" -> { query: 'The Matrix', year: 1999 }
 *   "Breaking.Bad.S01E02.720p.WEB.mkv"           -> { query: 'Breaking Bad', season: 1, episode: 2 }
 */
function parseRelease(name) {
  let s = String(name || '')
    .replace(/\.[a-z0-9]{2,4}$/i, '') // uzantı
    .replace(/\[[^\]]*\]/g, ' ') // [YTS.MX] gibi etiketler
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let cut = s.length;
  let season = null;
  let episode = null;
  let year = null;

  const se = s.match(/(?:^|\s)S(\d{1,2}) ?E(\d{1,3})(?=\s|$|E\d)/i) || s.match(/(?:^|\s)(\d{1,2})x(\d{2,3})(?=\s|$)/i);
  if (se) {
    season = Number(se[1]);
    episode = Number(se[2]);
    cut = Math.min(cut, se.index);
  }
  const y = s.match(/(?:\s|\()((?:19|20)\d{2})(?=\)|\s|$)/);
  if (y && y.index > 0) {
    year = Number(y[1]);
    cut = Math.min(cut, y.index);
  }
  const q = s.match(QUALITY_TAGS);
  if (q && q.index > 0) cut = Math.min(cut, q.index);

  const query =
    s
      .slice(0, cut)
      .replace(/[()[\]{}]+/g, ' ')
      .replace(/\s+-\s*$/, '')
      .replace(/\s+/g, ' ')
      .trim() || s;
  return { query, year, season, episode };
}

/** "index.m3u8" gibi anlamsız adlarla otomatik arama yapma. */
/** Link kimliği gibi rastgele görünen kelime: "uWPLTPhgTah0b1qB04sf2WOwdlHm", "9f2c4e1a7b3d5e60" */
function looksRandom(word) {
  const letterDigitSwitches = (word.match(/\p{L}(?=\d)|\d(?=\p{L})/gu) || []).length;
  if (word.length >= 10 && letterDigitSwitches >= 3) return true;
  if (word.length >= 12 && /^[0-9a-f]+$/i.test(word) && /\d/.test(word) && /[a-f]/i.test(word)) return true;
  return word.length >= 25;
}

function isUsefulQuery(query) {
  const raw = String(query || '').trim();
  const q = raw.toLowerCase();
  if ((q.match(/\p{L}/gu) || []).length < 2) return false;
  if (raw.split(/\s+/).some(looksRandom)) return false;
  return !/^(index|master|playlist|video|movie|film|stream|output|download|media|file|chunklist)\d*$/.test(q);
}

const tokens = (s) => new Set(String(s || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 1));

/**
 * Sonuçları uygunluğa göre sıralar:
 * dosya hash'i tutanlar > insan çevirisi > sürüm adı benzerliği > indirilme sayısı.
 */
function rankResults(results, fileName, parsed = {}) {
  const nameTokens = tokens(fileName);
  return results
    .filter((r) => {
      if (parsed.season == null || r.season == null) return true;
      return r.season === parsed.season && (parsed.episode == null || r.episode == null || r.episode === parsed.episode);
    })
    .map((r) => {
      let score = 0;
      if (r.hashMatch) score += 1000;
      if (r.machine || r.ai) score -= 400;
      if (r.hearingImpaired) score -= 30;
      if (r.trusted) score += 20;
      let overlap = 0;
      for (const t of tokens(r.release)) if (nameTokens.has(t)) overlap++;
      score += Math.min(overlap, 10) * 15;
      score += Math.log10((r.downloads || 0) + 1) * 10;
      return { ...r, score: Math.round(score) };
    })
    .sort((a, b) => b.score - a.score);
}

module.exports = { LANGUAGES, normalizeLang, decodeSubtitle, toVtt, parseRelease, isUsefulQuery, rankResults };
