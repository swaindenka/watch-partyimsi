'use strict';

/*
 * Anime altyazıları: Japonca okunuşlu dosya adları, "[Grup] Ad - 05" biçimi, baştan sona numaralı bölümler.
 * Sahte bir OpenSubtitles (dizileri İngilizce adıyla, sezon/bölüm bilgisiyle bilir) ve sahte bir AniList kullanılır.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { io: connect } = require('socket.io-client');
const { createApp } = require('../src/app');
const { parseRelease, releaseHasEpisode, seasonFromTitle } = require('../src/subtitles');
const { sameTitle } = require('../src/anilist');

// ---------------------------------------------------------------- sahte OpenSubtitles

// Dizi adları (ve OpenSubtitles'ın tanıdığı diğer adları) → altyazılar
const SHOWS = [
  { names: ["frieren: beyond journey's end", 'frieren'], subs: [[1, 5, 'tr', 3005], [1, 5, 'en', 4005]] },
  { names: ['jujutsu kaisen'], subs: [[1, 24, 'tr', 3124], [2, 1, 'tr', 3201]] },
  { names: ['demon slayer: kimetsu no yaiba', 'kimetsu no yaiba'], subs: [[1, 3, 'tr', 3303], [3, 3, 'tr', 3333]] },
  { names: ['naruto shippuden'], subs: [[1, 120, 'en', 4120]] },
  // Bölüm bilgisi girilmeden yüklenmiş; sadece sürüm adında bölüm numarası var
  { names: ['one piece'], subs: [[null, null, 'tr', 3971, '[Grup] One Piece - 1071 (1080p)'], [null, null, 'tr', 3970, '[Grup] One Piece - 1070 (1080p)']] },
];
const osRequests = [];

function osSub([season, episode, lang, fileId, release], show) {
  return {
    id: String(fileId),
    type: 'subtitle',
    attributes: {
      language: lang,
      download_count: 100,
      release: release || `${show.names[0]} S${season}E${episode} WEB`,
      feature_details: { title: show.names[0], season_number: season ?? undefined, episode_number: episode ?? undefined },
      files: [{ file_id: fileId, file_name: `${fileId}.srt` }],
    },
  };
}

// ---------------------------------------------------------------- sahte AniList

const MEDIA = {
  1: { format: 'TV', episodes: 28, title: { romaji: 'Sousou no Frieren', english: "Frieren: Beyond Journey's End" }, rel: [] },
  10: { format: 'TV', episodes: 24, title: { romaji: 'Jujutsu Kaisen', english: 'JUJUTSU KAISEN' }, rel: [['SEQUEL', 11], ['PREQUEL', 12]] },
  11: { format: 'TV', episodes: 23, title: { romaji: 'Jujutsu Kaisen 2nd Season', english: 'JUJUTSU KAISEN Season 2' }, rel: [['PREQUEL', 10]] },
  12: { format: 'MOVIE', episodes: 1, title: { romaji: 'Jujutsu Kaisen 0', english: 'JUJUTSU KAISEN 0' }, rel: [] }, // dizi değil: atlanmalı
  30: { format: 'TV', episodes: 26, title: { romaji: 'Kimetsu no Yaiba', english: 'Demon Slayer: Kimetsu no Yaiba' }, rel: [['SEQUEL', 31]] },
  31: {
    format: 'TV',
    episodes: 11,
    title: { romaji: 'Kimetsu no Yaiba: Katanakaji no Sato-hen', english: 'Demon Slayer: Kimetsu no Yaiba Swordsmith Village Arc' },
    rel: [['PREQUEL', 30]],
  },
  50: { format: 'TV', episodes: null, title: { romaji: 'ONE PIECE', english: 'ONE PIECE' }, rel: [] },
  60: { format: 'TV', episodes: 24, title: { romaji: 'Steins;Gate', english: 'Steins;Gate' }, synonyms: ['Film Gate'], rel: [] },
};
const anilistRequests = [];
const mediaJson = (id) => {
  const m = MEDIA[id];
  return {
    id: Number(id),
    format: m.format,
    episodes: m.episodes,
    title: m.title,
    synonyms: m.synonyms || [],
    relations: { edges: m.rel.map(([relationType, nid]) => ({ relationType, node: { id: nid, type: 'ANIME', format: MEDIA[nid].format } })) },
  };
};

let fake;
let fakeUrl;
function startFake() {
  fake = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    for await (const c of req) body += c;
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));

    if (url.pathname === '/anilist') {
      const { variables } = JSON.parse(body);
      anilistRequests.push(variables);
      if (variables.id != null) return json(200, { data: { Media: mediaJson(variables.id) } });
      // Gerçek arama gibi gevşek: ortak kelimesi olan her şey döner
      const words = String(variables.s).toLowerCase().split(/\W+/).filter((w) => w.length > 2);
      const found = Object.keys(MEDIA).filter((id) =>
        [MEDIA[id].title.romaji, MEDIA[id].title.english, ...(MEDIA[id].synonyms || [])].some((t) => words.some((w) => t.toLowerCase().includes(w)))
      );
      return json(200, { data: { Page: { media: found.map(mediaJson) } } });
    }

    if (url.pathname === '/api/v1/login') return json(200, { user: { allowed_downloads: 20 }, token: 'tok', status: 200 });
    if (url.pathname === '/api/v1/subtitles') {
      const p = url.searchParams;
      osRequests.push(Object.fromEntries(p));
      const q = p.get('query');
      const season = p.has('season_number') ? Number(p.get('season_number')) : null;
      const episode = p.has('episode_number') ? Number(p.get('episode_number')) : null;
      const data = [];
      // Dosyayla birebir eşleşme: OpenSubtitles'ta bölüm 2. sezonun 1. bölümü olarak kayıtlı
      if (p.get('moviehash') === 'abcdefabcdef0025' && !q) {
        const hit = osSub([2, 1, 'tr', 3201], SHOWS[1]);
        hit.attributes.moviehash_match = true;
        data.push(hit);
      }
      for (const show of SHOWS) {
        if (!q || !show.names.includes(q)) continue;
        for (const s of show.subs) {
          if (s[2] !== p.get('languages')) continue;
          if (season != null && s[0] !== season) continue;
          if (episode != null && s[1] !== episode) continue;
          data.push(osSub(s, show));
        }
      }
      return json(200, { total_count: data.length, data });
    }
    if (url.pathname === '/api/v1/download') {
      const { file_id } = JSON.parse(body);
      return json(200, { link: `${fakeUrl}/files/${file_id}.srt`, file_name: `${file_id}.srt`, remaining: 19 });
    }
    if (url.pathname.startsWith('/files/')) {
      const id = url.pathname.match(/(\d+)/)[1];
      return res.writeHead(200).end(`1\n00:00:01,000 --> 00:00:03,000\nAltyazı ${id}\n`);
    }
    json(404, {});
  });
  return new Promise((r) => fake.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${fake.address().port}`)));
}

// ---------------------------------------------------------------- uygulama

let wp;
let url;
const sockets = [];
before(async () => {
  fakeUrl = await startFake();
  wp = createApp({ subtitles: { apiKey: 'k', username: 'u', password: 'p', apiUrl: `${fakeUrl}/api/v1`, anilistUrl: `${fakeUrl}/anilist` } });
  url = `http://127.0.0.1:${(await wp.listen(0, '127.0.0.1')).port}`;
});
after(async () => {
  sockets.forEach((s) => s.disconnect());
  await wp.close();
  fake.close();
});

const call = (s, ev, p) => new Promise((r) => s.emit(ev, p, r));
async function room(id) {
  const s = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(s);
  const res = await call(s, 'join', { roomId: id, name: 'Ali', clientId: `anime-${id}` });
  assert.equal(res.ok, true);
  return s;
}
/** Videoyu aç; sonuç mesajını (eklendi / bulunamadı / sezon belirsiz) bekle */
async function open(id, title, extra = {}) {
  const s = await room(id);
  const chat = [];
  s.on('chat', (m) => m.system && chat.push(m.text));
  const end = new Promise((resolve) => s.on('chat', (m) => m.system && /otomatik eklendi|bulunamadı|anlaşılmadı|alınamadı/.test(m.text) && resolve(m.text)));
  const subtitle = new Promise((resolve) => s.on('subtitle', resolve));
  await call(s, 'source', { type: 'file', title, size: 1000, ...extra });
  return { s, chat, end: await end, subtitle };
}

// ---------------------------------------------------------------- birim testleri

test('anime dosya adları çözülür', () => {
  const pick = (n) => {
    const p = parseRelease(n);
    return [p.query, p.season, p.episode];
  };
  assert.deepEqual(pick('[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv'), ['Sousou no Frieren', null, 5]);
  assert.deepEqual(pick('[Erai-raws] Jujutsu Kaisen - 24 [1080p][Multiple Subtitle][ENG].mkv'), ['Jujutsu Kaisen', null, 24]);
  assert.deepEqual(pick('[HorribleSubs] One Piece - 1000 [720p].mkv'), ['One Piece', null, 1000]);
  assert.deepEqual(pick('One.Piece.E1071.1080p.WEB.x264.mkv'), ['One Piece', null, 1071]);
  assert.deepEqual(pick('[SubsPlease] Spy x Family S2 - 05 (1080p) [AB12CD34].mkv'), ['Spy x Family', 2, 5]);
  assert.deepEqual(pick('[SubsPlease] Jujutsu Kaisen 2nd Season - 01 (1080p).mkv'), ['Jujutsu Kaisen', 2, 1]);
  assert.deepEqual(pick('[Anime Time] Demon Slayer (Season 3) - 05 [1080p][HEVC 10bit x265][AAC][Multi Sub].mkv'), ['Demon Slayer', 3, 5]);
  assert.deepEqual(pick('[ASW] Oshi no Ko - 11v2 [1080p HEVC][1234ABCD].mkv'), ['Oshi no Ko', null, 11]);
  assert.deepEqual(pick('Naruto Shippuden - Episode 120 [Türkçe Altyazılı].mp4'), ['Naruto Shippuden', null, 120]);
  assert.deepEqual(pick('Frieren 5. Bölüm.mp4'), ['Frieren', null, 5]);
  assert.deepEqual(pick('Kurtlar Vadisi Pusu 3. Sezon 12. Bölüm.mp4'), ['Kurtlar Vadisi Pusu', 3, 12]);
  assert.deepEqual(pick('Dizi Adi Sezon 2 Bölüm 7.mp4'), ['Dizi Adi', 2, 7]);
  assert.deepEqual(pick('[Judas] Shingeki no Kyojin - S04E28.mkv'), ['Shingeki no Kyojin', 4, 28]);
  assert.deepEqual(pick('[Group] Mob Psycho 100 [1080p].mkv'), ['Mob Psycho 100', null, null], 'addaki sayı bölüm sanılmaz');
  const k = parseRelease('[SubsPlease] Kimetsu no Yaiba - Katanakaji no Sato-hen - 03 (1080p) [ABCDEF12].mkv');
  assert.deepEqual([k.query, k.altQueries, k.episode], ['Kimetsu no Yaiba - Katanakaji no Sato-hen', ['Kimetsu no Yaiba'], 3]);

  assert.equal(releaseHasEpisode('[SubsPlease] Jujutsu Kaisen - 25 (1080p)', 25), true);
  assert.equal(releaseHasEpisode('Show.S01E05.1080p', 5), true);
  assert.equal(releaseHasEpisode('Show.S01E15.1080p', 5), false);
  assert.equal(releaseHasEpisode('Show.1080p.x264', 1080), false);
  assert.equal(releaseHasEpisode('JJK - 250', 25), false);

  assert.equal(seasonFromTitle('Jujutsu Kaisen 2nd Season'), 2);
  assert.equal(seasonFromTitle('Shingeki no Kyojin Season 3 Part 2'), 3);
  assert.equal(seasonFromTitle('Haikyuu!! Second Season'), 2);
  assert.equal(seasonFromTitle('Overlord II'), 2);
  assert.equal(seasonFromTitle('Shingeki no Kyojin: The Final Season'), null);

  assert.equal(sameTitle('Sousou no Frieren', { title: { romaji: 'Sousou no Frieren' } }), true);
  assert.equal(sameTitle('Kimetsu no Yaiba - Katanakaji no Sato-hen', { title: { romaji: 'Kimetsu no Yaiba: Katanakaji no Sato-hen' } }), true);
  assert.equal(sameTitle('Demon Slayer', { title: { english: 'Demon Slayer: Kimetsu no Yaiba' } }), true);
  assert.equal(sameTitle('Film Adi', { title: { romaji: 'Steins;Gate' }, synonyms: ['Film Gate'] }), false);
});

// ---------------------------------------------------------------- uçtan uca

test('Japonca adlı anime: AniList İngilizce adını bulur, Türkçe altyazı eklenir', async () => {
  const { end, chat, subtitle } = await open('anime1', '[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv');
  assert.match(chat[1], /aranıyor: "Sousou no Frieren" \(5\. bölüm\)/);
  assert.match(end, /Türkçe altyazı otomatik eklendi/);
  assert.match((await subtitle).subtitle.vtt, /Altyazı 3005/);
  assert.ok(osRequests.some((r) => r.query === "frieren: beyond journey's end" && r.episode_number === '5'));
});

test('baştan sona numaralı bölüm (Jujutsu Kaisen - 25) 2. sezonun 1. bölümü olarak bulunur', async () => {
  const { end, subtitle } = await open('anime2', '[SubsPlease] Jujutsu Kaisen - 25 (1080p) [AAAA1111].mkv');
  assert.match(end, /otomatik eklendi.*25\. bölüm = 2\. sezon 1\. bölüm/);
  assert.match((await subtitle).subtitle.vtt, /Altyazı 3201/);
  // Film (Jujutsu Kaisen 0) sezon sayılmadı; 24. bölüm 1. sezondan gelir
  const { end: end24, subtitle: sub24 } = await open('anime2b', '[SubsPlease] Jujutsu Kaisen - 24 (1080p).mkv');
  assert.match(end24, /otomatik eklendi/);
  assert.match((await sub24).subtitle.vtt, /Altyazı 3124/);
});

test('dosyayla birebir eşleşen altyazı, bölüm numaralandırması farklı olsa da alınır', async () => {
  anilistRequests.length = 0;
  const { end, subtitle } = await open('anime2c', '[SubsPlease] Jujutsu Kaisen - 25 (1080p) [BBBB2222].mkv', { hash: 'abcdefabcdef0025' });
  assert.match(end, /otomatik eklendi.*birebir uyumlu/);
  assert.match((await subtitle).subtitle.vtt, /Altyazı 3201/);
  assert.equal(anilistRequests.length, 0, 'birebir eşleşme varken AniList sorulmaz');
});

test('aynı bölüm numarası birden fazla sezonda varsa yanlış altyazı eklenmez, seçim kullanıcıya bırakılır', async () => {
  const { s, end } = await open('anime3', '[SubsPlease] Kimetsu no Yaiba - Katanakaji no Sato-hen - 03 (1080p) [ABCDEF12].mkv');
  assert.match(end, /3\. bölüm için 1\. ve 3\. sezonlarda Türkçe altyazı var.*Altyazı bul/);
  const r = await call(s, 'subs:search', { lang: 'tr' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.results.map((x) => x.season).sort(), [1, 3]);
  assert.match(r.note, /birden fazla sezonda var \(S1, S3\)/);
});

test('bölüm bilgisi girilmemiş altyazı, sürüm adındaki bölüm numarasından bulunur', async () => {
  const { end, subtitle } = await open('anime4', '[HorribleSubs] One Piece - 1071 [720p].mkv');
  assert.match(end, /otomatik eklendi/);
  assert.match((await subtitle).subtitle.label, /One Piece - 1071/, '1070 değil 1071');
});

test('Türkçesi yoksa İngilizce olduğu söylenir; alakasız anime adıyla arama yapılmaz', async () => {
  const { end } = await open('anime5', 'Naruto Shippuden - Episode 120.mp4');
  assert.match(end, /Türkçe altyazı bulunamadı\. İngilizce altyazı var/);

  osRequests.length = 0;
  const { end: endMovie } = await open('anime6', 'Film.Adi.2023.1080p.mkv');
  assert.match(endMovie, /bulunamadı/);
  assert.ok(anilistRequests.some((v) => v.s === 'Film Adi'), 'AniList sorulur');
  assert.ok(!osRequests.some((r) => /steins/.test(r.query || '')), 'benzemeyen anime adıyla OpenSubtitles aranmaz');
});

test('elle arama: arama kutusu sezon/bölümle dolar', async () => {
  const s = await room('anime7');
  await call(s, 'source', { type: 'file', title: '[SubsPlease] Jujutsu Kaisen - 25 (1080p).mkv', size: 1000 });
  const r = await call(s, 'subs:search', { lang: 'tr' });
  assert.equal(r.query, 'Jujutsu Kaisen S02E01');
  assert.match(r.note, /25\. bölüm, 2\. sezonun 1\. bölümü olarak arandı/);
  // Kutudaki metni değiştirmeden tekrar aramak aynı sonucu verir
  const again = await call(s, 'subs:search', { lang: 'tr', query: r.query });
  assert.deepEqual(again.results.map((x) => x.fileId), [3201]);
  // Bölümü silip sadece adla aramak her şeyi listeler
  const all = await call(s, 'subs:search', { lang: 'tr', query: 'Jujutsu Kaisen' });
  assert.deepEqual(all.results.map((x) => x.fileId).sort(), [3124, 3201]);
});
