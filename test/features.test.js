'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { createApp } = require('../src/app');

let wp;
let url;
const sockets = [];

before(async () => {
  wp = createApp({ maxWaitMs: 400 });
  url = `http://127.0.0.1:${(await wp.listen(0, '127.0.0.1')).port}`;
});
after(async () => {
  sockets.forEach((s) => s.disconnect());
  await wp.close();
});

function client() {
  const s = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(s);
  return s;
}
const call = (s, event, payload) => new Promise((resolve) => s.emit(event, payload, resolve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Bir sonraki, koşulu sağlayan olayı bekler. */
const until = (s, event, pred = () => true, ms = 2000) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${event} gelmedi`)), ms);
    const h = (d) => {
      if (!pred(d)) return;
      clearTimeout(t);
      s.off(event, h);
      resolve(d);
    };
    s.on(event, h);
  });

async function joined(roomId, name) {
  const s = client();
  const res = await call(s, 'join', { roomId, name, clientId: `client-${name}-${roomId}` });
  assert.equal(res.ok, true);
  return { s, res };
}

test('izleyen durumu herkese yayılır', async () => {
  const { s: a } = await joined('durum1', 'Ali');
  const { s: b, res: rb } = await joined('durum1', 'Banu');
  await call(a, 'source', { type: 'url', url: 'https://example.com/film.mp4' });
  const meta = until(a, 'room', (m) => m.users.some((u) => u.id === rb.you.id && u.status === 'needs-file'));
  b.emit('status', { status: 'needs-file' });
  await meta;
  const m2 = until(a, 'room', (m) => m.users.find((u) => u.id === rb.you.id).drift === -1.2);
  b.emit('status', { status: 'ready', drift: -1.23, noAudio: true });
  const got = (await m2).users.find((u) => u.id === rb.you.id);
  assert.equal(got.status, 'ready');
  assert.equal(got.noAudio, true);
  // geçersiz durum yok sayılır
  b.emit('status', { status: 'hacker' });
  await sleep(350);
  assert.equal(wp.rooms.get('durum1').users.size, 2);
  assert.equal([...wp.rooms.get('durum1').users.values()].find((u) => u.name === 'Banu').status, 'ready');
});

test('yavaş olanı bekle: biri takılınca durur, hazır olunca devam eder', async () => {
  const { s: a } = await joined('bekle1', 'Ali');
  const { s: b } = await joined('bekle1', 'Banu');
  await call(a, 'source', { type: 'url', url: 'https://example.com/film.mp4' });
  await call(a, 'play', { time: 10 });
  await sleep(100);

  const paused = until(a, 'playback', (p) => p.action === 'autopause');
  b.emit('status', { status: 'buffering' });
  const p1 = await paused;
  assert.equal(p1.playback.playing, false);
  assert.equal(p1.by, 'Banu');
  assert.ok(p1.playback.time >= 10.05);
  assert.equal(wp.rooms.get('bekle1').meta().autoPaused, true);

  // diğerlerinin "yükleniyor" demesi beklemeyi uzatır, herkes hazır olunca devam
  const resumed = until(a, 'playback', (p) => p.action === 'autoresume');
  a.emit('status', { status: 'ready' });
  await sleep(50);
  assert.equal(wp.rooms.get('bekle1').playback.playing, false, 'Banu hâlâ yükleniyor');
  b.emit('status', { status: 'ready' });
  const r = await resumed;
  assert.equal(r.playback.playing, true);
  assert.equal(r.playback.time, p1.playback.time, 'durduğu yerden devam');
  assert.equal(r.gaveUp, undefined);
});

test('yavaş olanı bekle: çok uzarsa onsuz devam eder ve bir süre beklemez', async () => {
  const { s: a } = await joined('bekle2', 'Ali');
  const { s: b } = await joined('bekle2', 'Banu');
  await call(a, 'source', { type: 'url', url: 'https://example.com/film.mp4' });
  await call(a, 'play', { time: 0 });
  const paused = until(a, 'playback', (p) => p.action === 'autopause');
  const resumed = until(a, 'playback', (p) => p.action === 'autoresume');
  b.emit('status', { status: 'buffering' });
  await paused;
  const r = await resumed; // maxWaitMs = 400
  assert.equal(r.gaveUp, 'Banu');
  assert.equal(r.playback.playing, true);
  // Banu hâlâ takılıyor ama 60 sn boyunca tekrar beklenmez
  b.emit('status', { status: 'buffering' });
  await sleep(100);
  assert.equal(wp.rooms.get('bekle2').playback.playing, true);
});

test('yavaş olanı bekle: elle oynat beklemeyi bitirir; ayar kapatılabilir', async () => {
  const { s: a } = await joined('bekle3', 'Ali');
  const { s: b } = await joined('bekle3', 'Banu');
  await call(a, 'source', { type: 'url', url: 'https://example.com/film.mp4' });
  await call(a, 'play', { time: 0 });
  const paused = until(a, 'playback', (p) => p.action === 'autopause');
  b.emit('status', { status: 'buffering' });
  await paused;
  assert.equal((await call(a, 'play', { time: 3 })).ok, true);
  await sleep(50);
  const room = wp.rooms.get('bekle3');
  assert.equal(room.autoPause, null);
  assert.equal(room.playback.playing, true);

  // ayarı sadece oda sahibi değiştirir; kapalıyken takılan beklenmez
  assert.ok((await call(b, 'waitmode', { on: false })).error);
  assert.equal((await call(a, 'waitmode', { on: false })).ok, true);
  assert.equal(room.waitForAll, false);
  const { s: c } = await joined('bekle3', 'Cem');
  c.emit('status', { status: 'buffering' });
  await sleep(100);
  assert.equal(room.playback.playing, true);
});

test('sunucu yeniden başladıktan sonra oda istemciden geri yüklenir', async () => {
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nmerhaba\n';
  const { s: a, res } = await joined('kurtar1', 'Ali');
  assert.equal(res.created, true);
  const { s: b, res: rb } = await joined('kurtar1', 'Banu');
  assert.equal(rb.created, false);

  const restoredForB = until(b, 'restored');
  const r = await call(a, 'restore', {
    source: { id: 'abcd2345', type: 'file', title: 'Dizi.S01E02.mkv', size: 1234, hash: '0123456789abcdef' },
    playback: { playing: true, time: 754.5 },
    subtitleLang: 'en',
    subtitle: { id: 'sub23456', label: 'tr.srt', vtt, by: 'OpenSubtitles', auto: true, sync: { offset: 2, ratio: 1, anchor: null } },
  });
  assert.equal(r.ok, true);
  assert.equal(r.room.source.id, 'abcd2345', 'aynı kaynak kimliği korunur');
  assert.equal(r.room.source.hash, '0123456789abcdef');
  assert.equal(r.room.playback.playing, true);
  assert.equal(r.room.playback.time, 754.5);
  assert.equal(r.room.subtitle.id, 'sub23456');
  assert.equal(r.room.subtitle.sync.offset, 2);
  assert.equal(r.room.subtitleLang, 'en');
  assert.equal((await restoredForB).source.id, 'abcd2345');

  // ikinci geri yükleme (yarış) reddedilir ama güncel durum döner
  const again = await call(b, 'restore', { source: { type: 'url', url: 'https://x.com/y.mp4' }, playback: {} });
  assert.ok(again.error);
  assert.equal(again.room.source.id, 'abcd2345');

  // video açılmış odaya geri yükleme yapılamaz
  const { s: c } = await joined('kurtar2', 'Cem');
  await call(c, 'source', { type: 'url', url: 'https://example.com/a.mp4' });
  assert.ok((await call(c, 'restore', { source: { type: 'url', url: 'https://x.com/b.mp4' } })).error);
});
