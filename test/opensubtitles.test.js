'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { io: connect } = require('socket.io-client');
const { createApp } = require('../src/app');
const { parseRelease, isUsefulQuery, decodeSubtitle, rankResults, toVtt } = require('../src/subtitles');

// ---------------------------------------------------------------- sahte OpenSubtitles sunucusu

const API_KEY = 'test-api-key';
const HASH = '8e245d9679d31e12';
const requests = [];
let fake;
let fakeUrl;
let downloadsLeft = 20;

/** Türkçe metni Windows-1254 baytlarına çevirir (eski SRT dosyalarını taklit etmek için). */
function win1254(text) {
  const map = { Ş: 0xde, ş: 0xfe, ı: 0xfd, İ: 0xdd, ğ: 0xf0, Ğ: 0xd0, ç: 0xe7, Ç: 0xc7, ö: 0xf6, Ö: 0xd6, ü: 0xfc, Ü: 0xdc };
  return Buffer.from([...text].map((ch) => map[ch] ?? ch.charCodeAt(0)));
}

function sub(fileId, release, extra = {}) {
  return {
    id: String(fileId),
    type: 'subtitle',
    attributes: {
      language: extra.language || 'tr',
      download_count: extra.downloads || 100,
      hearing_impaired: false,
      machine_translated: false,
      ai_translated: false,
      from_trusted: false,
      moviehash_match: extra.hashMatch || false,
      release,
      feature_details: { title: 'Film Adı', year: 2023, movie_name: '2023 - Film Adı' },
      files: [{ file_id: fileId, file_name: `${release}.srt` }],
      ...(extra.attrs || {}),
    },
  };
}

function startFake() {
  fake = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: url.pathname, search: url.search, headers: req.headers, body: body ? JSON.parse(body) : null });
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (url.pathname.startsWith('/api/v1/') && req.headers['api-key'] !== API_KEY) return json(401, { message: 'Invalid API key' });

    if (url.pathname === '/api/v1/infos/formats') return json(200, { data: { output_formats: ['srt', 'webvtt'] } });

    if (url.pathname === '/api/v1/login' && req.method === 'POST') {
      const b = JSON.parse(body);
      if (b.username !== 'ali' || b.password !== 'sifre') return json(401, { message: 'Wrong credentials' });
      return json(200, { user: { allowed_downloads: 20, vip: false }, token: 'tok-123', status: 200 });
    }

    if (url.pathname === '/api/v1/subtitles') {
      const p = url.searchParams;
      if (p.get('query') === 'yavas film') await new Promise((r) => setTimeout(r, 400));
      if (p.get('query') === 'olmayan film' || p.get('query') === 'yok') return json(200, { total_count: 0, data: [] });
      const lang = p.get('languages');
      const data = [
        sub(1002, 'Film.Adi.2023.720p.BluRay-OTHER', { downloads: 5000, language: lang }),
        sub(1003, 'Film.Adi.2023.makine', { downloads: 90000, language: lang, attrs: { machine_translated: true } }),
      ];
      if (p.get('moviehash') === HASH) data.push(sub(1001, 'Film.Adi.2023.1080p.WEB-DL-GRP', { downloads: 50, hashMatch: true, language: lang }));
      return json(200, { total_count: data.length, data });
    }

    if (url.pathname === '/api/v1/download' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer tok-123') return json(401, { message: 'You need to login' });
      const { file_id } = JSON.parse(body);
      if (file_id === 9999 || downloadsLeft <= 0) {
        return json(406, { message: 'You have downloaded your allowed 20 subtitles for 24h.', remaining: 0 });
      }
      downloadsLeft--;
      return json(200, { link: `${fakeUrl}/files/${file_id}.srt`, file_name: `${file_id}.srt`, remaining: downloadsLeft, reset_time: '23 hours' });
    }

    if (url.pathname.startsWith('/files/')) {
      const id = Number(url.pathname.match(/(\d+)/)[1]);
      res.writeHead(200, { 'Content-Type': 'application/x-subrip' });
      if (id === 1001) return res.end(win1254('1\r\n00:00:01,000 --> 00:00:04,000\r\nŞişeyi ığdır, gönül çöz!\r\n'));
      if (id === 1004) return res.end('Bu bir altyazı değil');
      return res.end(`\uFEFF1\n00:00:01,000 --> 00:00:04,000\nAltyazı ${id}\n`);
    }
    json(404, { message: 'not found' });
  });
  return new Promise((resolve) => fake.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${fake.address().port}`)));
}

// ---------------------------------------------------------------- uygulama

let wp;
let url;
const sockets = [];

before(async () => {
  fakeUrl = await startFake();
  wp = createApp({
    subtitles: { apiKey: API_KEY, username: 'ali', password: 'sifre', apiUrl: `${fakeUrl}/api/v1`, defaultLang: 'tr', anilist: false },
  });
  url = `http://127.0.0.1:${(await wp.listen(0, '127.0.0.1')).port}`;
});

after(async () => {
  sockets.forEach((s) => s.disconnect());
  await wp.close();
  fake.close();
});

function client(target = url) {
  const s = connect(target, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(s);
  return s;
}
const call = (s, event, payload) => new Promise((resolve) => s.emit(event, payload, resolve));
const next = (s, event) => new Promise((resolve) => s.once(event, resolve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chatUntil = (s, re) => new Promise((resolve) => s.on('chat', (m) => m.system && re.test(m.text) && resolve(m)));

async function joined(roomId, name, target) {
  const s = client(target);
  const res = await call(s, 'join', { roomId, name, clientId: `client-${name}-${roomId}` });
  assert.equal(res.ok, true);
  return { s, res };
}

// ---------------------------------------------------------------- birim testleri

test('dosya adından arama bilgisi çıkarılır', () => {
  const pick = ({ query, year, season, episode }) => ({ query, year, season, episode });
  assert.deepEqual(pick(parseRelease('The.Matrix.1999.1080p.BluRay.x264-GROUP.mkv')), { query: 'The Matrix', year: 1999, season: null, episode: null });
  assert.deepEqual(pick(parseRelease('Breaking.Bad.S01E02.720p.WEB.mkv')), { query: 'Breaking Bad', year: null, season: 1, episode: 2 });
  assert.equal(parseRelease('Blade.Runner.2049.2017.mkv').query, 'Blade Runner 2049', 'sondaki yıl kullanılır');
  assert.deepEqual(parseRelease('Spider-Man - No Way Home 2021.mkv').altQueries, [], 'filmde kısaltılmış ad denenmez');
  assert.equal(parseRelease('[YTS.MX] Inception (2010) 1080p.mp4').query, 'Inception');
  assert.equal(parseRelease('Kuru.Otlar.Ustune.2023.TR.Dublaj.WEB-DL.mkv').query, 'Kuru Otlar Ustune');
  assert.equal(parseRelease('Dune Part Two 2024 2160p.mkv').year, 2024);
  assert.equal(parseRelease('Gora.mp4').query, 'Gora');
  assert.equal(isUsefulQuery('index'), false);
  assert.equal(isUsefulQuery('master'), false);
  assert.equal(isUsefulQuery('Gora'), true);
  assert.equal(isUsefulQuery('12'), false);
  // Dosya adı yerine kimlik taşıyan linkler (ör. .../Qz7rKp2mXv9LwT4bN8cYd1Hs_aBcDeF)
  assert.equal(isUsefulQuery(parseRelease('Qz7rKp2mXv9LwT4bN8cYd1Hs_aBcDeF').query), false);
  assert.equal(isUsefulQuery('9f2c4e1a7b3d5e60aa'), false);
  assert.equal(isUsefulQuery('TheMatrix1999'), true);
  assert.equal(isUsefulQuery('Se7en'), true);
  assert.equal(isUsefulQuery('Blade Runner'), true);
});

test('altyazı kodlaması çözülür (UTF-8, UTF-16, Windows-1254)', () => {
  assert.equal(decodeSubtitle(win1254('Şişeyi ığdır'), 'tr'), 'Şişeyi ığdır');
  assert.equal(decodeSubtitle(Buffer.from('\uFEFFÇok güzel', 'utf8'), 'tr'), 'Çok güzel');
  assert.equal(decodeSubtitle(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Gönül', 'utf16le')]), 'tr'), 'Gönül');
  assert.match(toVtt('1\r\n0:00:01,5 --> 00:00:04,000\r\nx'), /^WEBVTT\n\n1\n00:00:01\.500 --> 00:00:04\.000/);
});

test('sıralama: hash eşleşmesi > insan çevirisi > sürüm adı benzerliği > indirilme', () => {
  const base = { downloads: 10, machine: false, ai: false, hearingImpaired: false, trusted: false, hashMatch: false };
  const ranked = rankResults(
    [
      { ...base, fileId: 1, release: 'Film 2023 makine', downloads: 99999, machine: true },
      { ...base, fileId: 2, release: 'Film 2023 720p OTHER', downloads: 5000 },
      { ...base, fileId: 3, release: 'Film 2023 1080p WEB-DL GRP', downloads: 50 },
      { ...base, fileId: 4, release: 'baska', hashMatch: true },
    ],
    'Film.2023.1080p.WEB-DL-GRP.mkv'
  );
  assert.deepEqual(ranked.map((r) => r.fileId), [4, 3, 2, 1]);
  // Dizi bölümü yanlışsa elenir
  const ep = rankResults([{ ...base, fileId: 5, release: 'x', season: 1, episode: 3 }], 'x', { season: 1, episode: 2 });
  assert.equal(ep.length, 0);
});

// ---------------------------------------------------------------- entegrasyon

test('yerel dosya açılınca en uygun Türkçe altyazı otomatik bulunur ve herkese yüklenir', async () => {
  const { s: a, res } = await joined('ostest1', 'Ali');
  const { s: b } = await joined('ostest1', 'Banu');
  assert.equal(res.features.opensubtitles, true);
  assert.equal(res.room.subtitleLang, 'tr');
  assert.equal(res.languages.tr, 'Türkçe');

  requests.length = 0;
  const subForB = next(b, 'subtitle');
  const done = chatUntil(b, /otomatik eklendi/);
  await call(a, 'source', { type: 'file', title: 'Film.Adi.2023.1080p.WEB-DL-GRP.mkv', size: 123456789, hash: HASH });
  const got = await subForB;
  assert.equal(got.auto, true);
  assert.equal(got.subtitle.label, 'Film.Adi.2023.1080p.WEB-DL-GRP', 'hash eşleşen sürüm seçilmeli');
  assert.match(got.subtitle.vtt, /^WEBVTT/);
  assert.match(got.subtitle.vtt, /Şişeyi ığdır, gönül çöz!/, 'Windows-1254 doğru çözülmeli');
  assert.match((await done).text, /Türkçe altyazı otomatik eklendi.*birebir uyumlu/);

  // API kuralları: başlıklar, sıralı ve küçük harfli parametreler, giriş + Bearer token
  const search = requests.find((r) => r.path === '/api/v1/subtitles');
  assert.equal(search.headers['api-key'], API_KEY);
  assert.match(search.headers['user-agent'], /^WatchPartyimsi v\d/);
  assert.equal(search.search, `?languages=tr&moviehash=${HASH}&query=film%20adi&year=2023`);
  assert.ok(requests.some((r) => r.path === '/api/v1/login' && r.body.username === 'ali'));
  const dl = requests.find((r) => r.path === '/api/v1/download');
  assert.equal(dl.headers.authorization, 'Bearer tok-123');
  assert.deepEqual(dl.body, { file_id: 1001 });
});

test('elle arama ve seçme; aynı altyazı ikinci kez indirme hakkı harcamaz', async () => {
  const { s: a } = await joined('ostest2', 'Ali');
  const { s: b } = await joined('ostest2', 'Banu');
  // Önce linkin adıyla yapılan otomatik aramanın bitmesini bekle
  const autoDone = next(a, 'subtitle');
  await call(a, 'source', { type: 'url', url: 'https://example.com/Film.Adi.2023.720p.BluRay-OTHER.mp4' });
  await autoDone;

  const r = await call(a, 'subs:search', {});
  assert.equal(r.ok, true);
  assert.equal(r.query, 'Film Adi');
  assert.equal(r.lang, 'tr');
  assert.deepEqual(r.results.map((x) => x.fileId), [1002, 1003], 'makine çevirisi en sonda');
  assert.equal(typeof r.remaining, 'number');

  const custom = await call(a, 'subs:search', { query: 'olmayan film' });
  assert.equal(custom.ok, true);
  assert.equal(custom.results.length, 0);

  const before = requests.filter((x) => x.path === '/api/v1/download').length;
  const subForB = next(b, 'subtitle');
  assert.equal((await call(a, 'subs:pick', { fileId: 1003, label: 'Film.Adi.2023.makine' })).ok, true);
  const got = await subForB;
  assert.equal(got.by, 'Ali');
  assert.equal(got.subtitle.label, 'Film.Adi.2023.makine');
  assert.match(got.subtitle.vtt, /Altyazı 1003/);
  assert.equal((await call(a, 'subs:pick', { fileId: 1003, label: 'tekrar' })).ok, true);
  assert.equal(requests.filter((x) => x.path === '/api/v1/download').length, before + 1, 'önbellekten gelmeli');

  // Hatalar düzgün iletilir
  assert.match((await call(a, 'subs:pick', { fileId: 9999 })).error, /sınırı.*allowed 20/);
  assert.match((await call(a, 'subs:pick', { fileId: 1004 })).error, /kullanılamadı/);
  assert.ok((await call(a, 'subs:pick', { fileId: 'abc' })).error);
});

test('elle yüklenen altyazı, geç biten otomatik aramayla ezilmez', async () => {
  const { s: a } = await joined('ostest3', 'Ali');
  await call(a, 'source', { type: 'file', title: 'yavas.film.mkv', size: 1 });
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nbenim altyazım\n';
  assert.equal((await call(a, 'subtitle', { label: 'benim.srt', vtt })).ok, true);
  await sleep(700);
  assert.equal(wp.rooms.get('ostest3').subtitle.label, 'benim.srt');
});

test('dil değişimi, yetki ve otomatik aramanın atlandığı durumlar', async () => {
  const { s: a } = await joined('ostest4', 'Ali');
  const { s: b } = await joined('ostest4', 'Banu');

  // YouTube: otomatik arama yok, elle arama reddedilir
  requests.length = 0;
  await call(a, 'source', { type: 'youtube', videoId: 'dQw4w9WgXcQ' });
  await sleep(100);
  assert.equal(requests.length, 0);
  assert.match((await call(a, 'subs:search', {})).error, /YouTube/);

  // Anlamsız link adı (index.m3u8): otomatik arama yapılmaz, elle arama film adı ister
  await call(a, 'source', { type: 'url', url: 'https://cdn.example.com/hls/index.m3u8' });
  await sleep(100);
  assert.equal(requests.length, 0);
  assert.match((await call(a, 'subs:search', {})).error, /film adını yazıp/);

  // Anlamsız ad ama dosya hash'i var: sadece hash ile aranır
  const hashOnly = next(b, 'subtitle');
  await call(a, 'source', { type: 'file', title: 'video.mp4', size: 1, hash: HASH });
  assert.equal((await hashOnly).subtitle.label, 'Film.Adi.2023.1080p.WEB-DL-GRP');
  assert.equal(requests.find((r) => r.path === '/api/v1/subtitles').search, `?languages=tr&moviehash=${HASH}`);
  requests.length = 0;

  // Dil değişimi herkese yayılır ve sonraki otomatik arama o dilde yapılır
  const meta = next(b, 'room');
  assert.equal((await call(a, 'subs:lang', { lang: 'en' })).ok, true);
  assert.equal((await meta).subtitleLang, 'en');
  assert.ok((await call(a, 'subs:lang', { lang: 'xx' })).error);
  const subForB = next(b, 'subtitle');
  await call(a, 'source', { type: 'file', title: 'Film.Adi.2023.mkv', size: 1 });
  await subForB;
  assert.ok(requests.some((r) => r.path === '/api/v1/subtitles' && r.search.includes('languages=en')));

  // "Sadece oda sahibi" modunda Banu arayamaz / dil değiştiremez
  await call(a, 'mode', { mode: 'host' });
  assert.match((await call(b, 'subs:search', {})).error, /oda sahibi/);
  assert.match((await call(b, 'subs:lang', { lang: 'tr' })).error, /oda sahibi/);
});

test('API anahtarı yoksa özellik kapalıdır', async () => {
  const off = createApp();
  const offUrl = `http://127.0.0.1:${(await off.listen(0, '127.0.0.1')).port}`;
  const { s, res } = await joined('ostest5', 'Ali', offUrl);
  assert.equal(res.features.opensubtitles, false);
  await call(s, 'source', { type: 'file', title: 'Film.Adi.2023.mkv', size: 1 });
  assert.match((await call(s, 'subs:search', {})).error, /OPENSUBTITLES_API_KEY/);
  const health = await (await fetch(`${offUrl}/healthz`)).json();
  assert.deepEqual(health.opensubtitles, { enabled: false, reason: 'OPENSUBTITLES_API_KEY tanımlı değil' });
  s.disconnect();
  await off.close();
});

test('bağlantı testi ve /healthz teşhis bilgisi', async () => {
  const { OpenSubtitlesClient } = require('../src/opensubtitles');
  const ok = new OpenSubtitlesClient({ apiKey: API_KEY, username: 'ali', password: 'sifre', apiUrl: `${fakeUrl}/api/v1` });
  assert.match(await ok.checkConnection(), /giriş başarılı.*günlük indirme hakkı: 20/);

  const badKey = new OpenSubtitlesClient({ apiKey: 'yanlis', apiUrl: `${fakeUrl}/api/v1` });
  await assert.rejects(badKey.checkConnection(), /yetkilendirme hatası.*Invalid API key/);
  assert.match(badKey.lastError.message, /Invalid API key/);

  const badPass = new OpenSubtitlesClient({ apiKey: API_KEY, username: 'ali', password: 'yanlis', apiUrl: `${fakeUrl}/api/v1` });
  await assert.rejects(badPass.checkConnection(), /Wrong credentials/);

  const health = await (await fetch(`${url}/healthz`)).json();
  assert.equal(health.ok, true);
  assert.ok(health.version);
  assert.equal(health.opensubtitles.enabled, true);
  assert.equal(health.opensubtitles.account, true);
  assert.equal(health.opensubtitles.language, 'tr');
  assert.equal(JSON.stringify(health).includes(API_KEY), false, 'API anahtarı sızmamalı');
  assert.equal(JSON.stringify(health).includes('sifre'), false, 'şifre sızmamalı');
});
