'use strict';

/*
 * AniList (ücretsiz, anahtarsız anime veritabanı) ile anime adlarını çözme.
 *
 * Anime dosyaları çoğunlukla Japonca okunuşla adlandırılır ("Sousou no Frieren", "Shingeki no Kyojin"),
 * OpenSubtitles ise çoğunlukla İngilizce adı bilir ("Frieren: Beyond Journey's End", "Attack on Titan").
 * Ayrıca fansub grupları bölümleri baştan sona numaralar ("Jujutsu Kaisen - 25" = 2. sezonun 1. bölümü).
 *
 * Bu modül sadece OpenSubtitles'ta hiçbir şey bulunamadığında devreye girer ve hata verirse sessizce
 * atlanır. Sezon numarası sadece başlıkta açıkça yazıyorsa ("2nd Season", "Season 3 Part 2") çıkarılır:
 * yanlış sezonun altyazısını eklemek, hiç eklememekten kötüdür.
 */

const { seasonFromTitle } = require('./subtitles');

const TV_FORMATS = new Set(['TV', 'TV_SHORT', 'ONA']);
const FIELDS = 'id format episodes title { romaji english } synonyms relations { edges { relationType node { id type format } } }';
const SEARCH = `query ($s: String) { Page(perPage: 8) { media(search: $s, type: ANIME) { ${FIELDS} } } }`;
const BY_ID = `query ($id: Int) { Media(id: $id, type: ANIME) { ${FIELDS} } }`;
const CACHE_MS = 6 * 3600_000;

/** Karşılaştırma için sadeleştir: küçük harf, harf/rakam dışı boşluk */
const norm = (t) =>
  String(t || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const titlesOf = (m) => [m.title && m.title.romaji, m.title && m.title.english, ...(m.synonyms || [])].filter(Boolean);

/** Aranan ad bu animeye mi ait? (benzer adlı alakasız sonuçları eler) */
function sameTitle(query, media) {
  const q = norm(query);
  if (q.length < 2) return false;
  return titlesOf(media).some((t) => {
    const n = norm(t);
    if (n === q) return true;
    if (q.length >= 4 && (n.startsWith(`${q} `) || q.startsWith(`${n} `))) return true;
    const a = new Set(q.split(' '));
    const b = new Set(n.split(' '));
    const common = [...a].filter((w) => b.has(w)).length;
    return common / Math.max(a.size, b.size) >= 0.75;
  });
}

const isPart = (m) => titlesOf(m).some((t) => /\b(?:part|cour)\s*\d|\b2nd part\b|\bsecond part\b/i.test(t));
const mediaSeason = (m) => titlesOf(m).map(seasonFromTitle).find((s) => s != null) ?? null;

class AniListClient {
  /**
   * @param {{apiUrl?: string, timeoutMs?: number}} [options]
   */
  constructor(options = {}) {
    this.apiUrl = options.apiUrl || 'https://graphql.anilist.co';
    this.timeoutMs = options.timeoutMs || 6000;
    this.cache = new Map();
    this.lastError = null;
  }

  async _query(query, variables) {
    const key = JSON.stringify(variables);
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
    const res = await fetch(this.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`AniList HTTP ${res.status}`);
    const json = await res.json();
    if (!json || !json.data) throw new Error('AniList beklenmeyen cevap');
    this.cache.set(key, { at: Date.now(), data: json.data });
    if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value);
    return json.data;
  }

  async _media(id) {
    const data = await this._query(BY_ID, { id });
    return data.Media || null;
  }

  _relation(media, type) {
    const edges = (media.relations && media.relations.edges) || [];
    const e = edges.find((x) => x.relationType === type && x.node && x.node.type === 'ANIME' && TV_FORMATS.has(x.node.format));
    return e ? e.node.id : null;
  }

  /**
   * Bölüm numarası ilk sezonun bölüm sayısını aşıyorsa devam sezonlarını izleyip sezon/bölüme çevirir.
   * Sezon numarası başlıkta yazmıyorsa (ör. "The Final Season") null döner.
   */
  async _mapAbsolute(first, episode) {
    let remaining = episode - first.episodes;
    let season = 1;
    let offset = 0; // aynı sezonun önceki kısımlarının bölümleri ("Part 2")
    let prev = first;
    for (let hop = 0; hop < 10; hop++) {
      const nextId = this._relation(prev, 'SEQUEL');
      if (!nextId) return null;
      const next = await this._media(nextId);
      if (!next) return null;
      const s = mediaSeason(next);
      if (s != null && s !== season) {
        season = s;
        offset = 0;
      } else if (s === season || isPart(next)) {
        offset += prev.episodes;
      } else {
        return null;
      }
      if (!next.episodes || remaining <= next.episodes) return { season, episode: offset + remaining };
      remaining -= next.episodes;
      prev = next;
    }
    return null;
  }

  /**
   * @param {string} query   Dosya adından çıkan ad (ör. "Sousou no Frieren")
   * @param {number|null} episode
   * @returns {Promise<{titles: string[], season: number|null, episode: number|null}|null>}
   */
  async lookup(query, episode = null) {
    try {
      const data = await this._query(SEARCH, { s: query });
      const list = ((data.Page && data.Page.media) || []).filter((m) => sameTitle(query, m));
      // Adı birebir aynı olan öne ("Jujutsu Kaisen" ararken "Jujutsu Kaisen 2nd Season" değil); bölüm aranıyorsa dizi biçimi
      const exact = (m) => titlesOf(m).some((t) => norm(t) === norm(query));
      const tv = (m) => episode == null || TV_FORMATS.has(m.format);
      const media = list.find((m) => exact(m) && tv(m)) || list.find(tv) || list[0];
      if (!media) return null;

      // İlk sezona kadar geri git (OpenSubtitles diziyi genelde ilk sezonun adıyla bilir)
      let root = media;
      for (let hop = 0; hop < 6; hop++) {
        const preId = this._relation(root, 'PREQUEL');
        if (!preId) break;
        const pre = await this._media(preId);
        if (!pre) break;
        root = pre;
      }

      let mapped = null;
      if (episode != null && root === media && media.episodes && episode > media.episodes) {
        mapped = await this._mapAbsolute(media, episode);
      }

      const titles = [];
      const add = (t) => {
        if (t && norm(t) !== norm(query) && !titles.some((x) => norm(x) === norm(t))) titles.push(t);
      };
      add(media.title.english);
      if (root !== media) {
        add(root.title.english);
        add(root.title.romaji);
      }
      add(media.title.romaji);
      this.lastError = null;
      return { titles: titles.slice(0, 3), season: mapped ? mapped.season : null, episode: mapped ? mapped.episode : null };
    } catch (err) {
      this.lastError = err.message;
      return null;
    }
  }
}

module.exports = { AniListClient, sameTitle };
