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
  /(?:^|\s)(2160p|1080p|720p|576p|480p|4k|uhd|blu-?ray|brrip|bdrip|bdremux|remux|web-?dl|web-?rip|web|hdtv|dvdrip|dvdscr|hdrip|hdcam|cam|x264|x265|h ?264|h ?265|hevc|avc|av1|aac\d?|ac3|eac3|ddp?\d?|dts|flac|opus|atmos|proper|repack|extended|unrated|uncut|uncensored|directors? cut|imax|hdr\d*|dv|10bit|8bit|multi|multi-?sub|dual|dual-?audio|türkçe|turkce|dublaj|altyazılı|altyazili|tr ?dublaj|nf|amzn|dsnp|hmax|atvp|cr|bd|batch)(?=\s|$)/i;

const lastMatch = (re, s) => {
  let m;
  let last = null;
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  while ((m = g.exec(s))) last = m;
  return last;
};
const isYear = (n) => n >= 1900 && n <= 2099;

/**
 * Dosya/sürüm adından arama bilgisi çıkarır.
 *   "The.Matrix.1999.1080p.BluRay.x264-GROUP.mkv"             -> { query: 'The Matrix', year: 1999 }
 *   "Breaking.Bad.S01E02.720p.WEB.mkv"                        -> { query: 'Breaking Bad', season: 1, episode: 2 }
 *   "[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv" -> { query: 'Sousou no Frieren', episode: 5, anime: true }
 *   "[Sokudo] Mushoku Tensei S2 - 12 [1080p].mkv"             -> { query: 'Mushoku Tensei', season: 2, episode: 12 }
 */
function parseRelease(name) {
  const base = String(name || '').replace(/\.[a-z0-9]{2,4}$/i, ''); // uzantı
  // Anime fansub adları: baştaki [Grup] etiketi ya da sondaki [ABCD1234] sağlama kodu
  const anime = /^\s*\[[^\]]+\]/.test(base) || /\[[0-9A-F]{8}\]/i.test(base);
  const s = base
    .replace(/\[[^\]]*\]/g, ' ') // [YTS.MX], [1080p] gibi etiketler
    .replace(/[()[\]{}]+/g, ' ') // (1080p), (Season 3), (2022)
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let cut = s.length;
  let season = null;
  let episode = null;
  let year = null;
  const mark = (m) => (cut = Math.min(cut, m.index));

  // S01E02, S01E1071, 1x02
  const se = s.match(/(?:^|\s)S(\d{1,2}) ?E(\d{1,4})(?:v\d)?(?=\s|$|E\d|-)/i) || s.match(/(?:^|\s)(\d{1,2})x(\d{2,3})(?=\s|$)/i);
  if (se) {
    season = Number(se[1]);
    episode = Number(se[2]);
    mark(se);
  }
  // "S2 - 05" (anime)
  const sDash = s.match(/(?:^|\s)S(\d{1,2})\s+-\s+(\d{1,4})(?:v\d)?(?=\s|$)/i);
  if (sDash && episode == null) {
    season = Number(sDash[1]);
    episode = Number(sDash[2]);
    mark(sDash);
  }
  // Sezon: "Season 3", "2nd Season", "3. Sezon", "Sezon 2"
  // (noktalar yukarıda boşluğa çevrildi: "3. Sezon" → "3 Sezon"; önce bu kalıp, yoksa "Sezon 12 Bölüm"ü sezon sanar)
  const sWord =
    s.match(/(?:^|\s)(\d{1,2})\s*Sezon(?=\s|$)/i) ||
    s.match(/(?:^|\s)(\d{1,2})(?:st|nd|rd|th)\s+Season(?=\s|$)/i) ||
    s.match(/(?:^|\s)(?:Season|Sezon)\s*(\d{1,2})(?=\s|$)/i);
  if (sWord) {
    if (season == null) season = Number(sWord[1]);
    mark(sWord);
  }
  if (episode == null) {
    // "Ad - 05", "Ad - 11v2", "Ad - 1000" (sondaki; aradaki tireler adın parçası olabilir)
    const dash = lastMatch(/\s-\s(\d{1,4})(?:v\d)?(?=\s|$)/, s);
    const kw = s.match(/(?:^|\s)(?:E|EP|Episode|Bölüm|Bolum)\s?(\d{1,4})(?:v\d)?(?=\s|$)/i);
    const trKw = s.match(/(?:^|\s)(\d{1,4})\s*(?:Bölüm|Bolum)(?=\s|$)/i);
    const zero = anime ? lastMatch(/\s(0\d{1,3})(?:v\d)?(?=\s|$)/, s) : null; // "[Grup] Ad 05 [1080p]"
    const ep = [kw, trKw, dash, zero].find((m) => m && !isYear(Number(m[1])));
    if (ep) {
      episode = Number(ep[1]);
      mark(ep);
    }
  }
  // Sondaki yıl: "Blade Runner 2049 2017" → 2017 (2049 adın parçası)
  const y = lastMatch(/(?:^|\s)((?:19|20)\d{2})(?=\s|$)/, s.slice(0, cut));
  if (y && y.index > 0) {
    year = Number(y[1]);
    mark(y);
  }
  const q = s.match(QUALITY_TAGS);
  if (q && q.index > 0) mark(q);

  const clean = (t) =>
    t
      .replace(/\s+-\s*$/, '')
      .replace(/\s+S\d{1,2}$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  const query = clean(s.slice(0, cut)) || s;
  // Bölümlerde "Kimetsu no Yaiba - Katanakaji no Sato-hen" → "Kimetsu no Yaiba" da denensin (filmde yanlış filmi bulur)
  const altQueries = [];
  const head = query.split(/\s+-\s+/)[0];
  if (episode != null && head !== query && head.length >= 3) altQueries.push(head);
  return { query, altQueries, year, season, episode, anime: anime || Boolean(episode != null && /\s-\s\d/.test(s)) };
}

/** Sürüm adında bu bölüm numarası geçiyor mu? ("... - 05 ...", "E05", "S01E05", "Episode 5") */
function releaseHasEpisode(release, episode) {
  if (episode == null) return false;
  const r = ` ${String(release || '').replace(/[._[\]()]+/g, ' ')} `;
  const n = `0*${Number(episode)}`;
  return new RegExp(`(?:\\sS\\d{1,2}E|\\s(?:E|EP|Episode\\s?)|\\s-\\s?|\\s)${n}(?:v\\d)?(?=\\s|-)`, 'i').test(r) && !new RegExp(`\\s${n}(?:p|bit)\\b`, 'i').test(r);
}

/** Başlıktaki sezon numarası: "Season 2", "2nd Season", "Sezon 3", sondaki "II/III/IV" */
function seasonFromTitle(title) {
  const t = String(title || '');
  const m = t.match(/(?:Season|Sezon)\s*(\d{1,2})\b/i) || t.match(/\b(\d{1,2})(?:st|nd|rd|th)\s+Season\b/i) || t.match(/\bS(\d{1,2})\b/);
  if (m) return Number(m[1]);
  const word = t.match(/\b(Second|Third|Fourth|Fifth|Sixth)\s+Season\b/i);
  if (word) return { second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6 }[word[1].toLowerCase()];
  const roman = t.match(/\s(II|III|IV|V|VI)\s*$/);
  return roman ? { II: 2, III: 3, IV: 4, V: 5, VI: 6 }[roman[1]] : null;
}

/** "index.m3u8" gibi anlamsız adlarla otomatik arama yapma. */
/** Link kimliği gibi rastgele görünen kelime: "Qz7rKp2mXv9LwT4bN8cYd1Hs", "9f2c4e1a7b3d5e60" */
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
      if (r.hashMatch || parsed.season == null || r.season == null) return true;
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
      if (releaseHasEpisode(r.release, parsed.episode)) score += 40;
      score += Math.log10((r.downloads || 0) + 1) * 10;
      return { ...r, score: Math.round(score) };
    })
    .sort((a, b) => b.score - a.score);
}

module.exports = { LANGUAGES, normalizeLang, decodeSubtitle, toVtt, parseRelease, releaseHasEpisode, seasonFromTitle, isUsefulQuery, rankResults };
