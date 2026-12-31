'use strict';

/*
 * Canlı paylaşım (sunucu tarafı): kaynak, yayıncının takibi ve WebRTC bağlantı mesajlarının aktarımı.
 * Video sunucudan geçmez; sunucu sadece teklif/cevap/ICE mesajlarını yayıncı ↔ izleyici arasında taşır.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { createApp } = require('../src/app');
const { cleanSource } = require('../src/rooms');

let wp;
let url;
const sockets = [];
before(async () => {
  wp = createApp({ ice: { servers: [{ urls: ['stun:stun.example.org:3478'] }] }, liveGraceMs: 400 });
  url = `http://127.0.0.1:${(await wp.listen(0, '127.0.0.1')).port}`;
});
after(async () => {
  sockets.forEach((s) => s.disconnect());
  await wp.close();
});

const call = (s, ev, p) => new Promise((r) => s.emit(ev, p, r));
const next = (s, ev, pred = () => true, ms = 3000) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${ev} gelmedi`)), ms);
    const h = (x) => {
      if (!pred(x)) return;
      clearTimeout(t);
      s.off(ev, h);
      resolve(x);
    };
    s.on(ev, h);
  });
const none = (s, ev, ms = 300) =>
  new Promise((resolve, reject) => {
    const h = () => reject(new Error(`beklenmeyen ${ev}`));
    s.once(ev, h);
    setTimeout(() => {
      s.off(ev, h);
      resolve();
    }, ms);
  });

async function join(roomId, name, clientId = `live-${name}-${roomId}`) {
  const s = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(s);
  const res = await call(s, 'join', { roomId, name, clientId });
  assert.equal(res.ok, true, res.error);
  return { s, res, id: res.you.id };
}

test('canlı kaynak doğrulanır', () => {
  const ok = cleanSource({ type: 'live', title: 'Film.mkv', size: 123, hash: '0123456789abcdef', duration: 5400.1234 });
  assert.equal(ok.type, 'live');
  assert.equal(ok.duration, 5400.123);
  assert.equal(ok.hash, '0123456789abcdef');
  assert.equal(cleanSource({ type: 'live', title: '' }), null, 'adsız olmaz');
  assert.equal(cleanSource({ type: 'live', title: 'x', duration: -5 }).duration, null);
  assert.equal(cleanSource({ type: 'live', title: 'x', duration: 'abc', hash: 'xyz' }).hash, null);
});

test('canlı paylaşım: yayıncı bilinir, bağlantı mesajları sadece yayıncı ↔ izleyici arasında taşınır', async () => {
  const ali = await join('canli1', 'Ali');
  const banu = await join('canli1', 'Banu');
  const cem = await join('canli1', 'Cem');
  assert.deepEqual(ali.res.features.rtc, { iceServers: [{ urls: ['stun:stun.example.org:3478'] }] });
  const health = await (await fetch(`${url}/healthz`)).json();
  assert.deepEqual(health.liveShare, { stun: 1, turn: false });

  const meta = next(banu.s, 'room', (m) => m.sharerId === ali.id);
  const src = next(banu.s, 'source');
  const chat = next(banu.s, 'chat', (m) => m.system && /canlı paylaşım başlattı/.test(m.text));
  const r = await call(ali.s, 'source', { type: 'live', title: 'Film.2023.mkv', size: 1000, duration: 6000 });
  assert.equal(r.ok, true);
  await meta;
  const { source } = await src;
  assert.equal(source.type, 'live');
  assert.equal(source.duration, 6000);
  assert.doesNotMatch(JSON.stringify(source), /live-Ali/, 'yayıncının gizli kimliği yayılmaz');
  assert.match((await chat).text, /Ali canlı paylaşım başlattı: Film\.2023\.mkv/);

  // İzleyici → yayıncı ve yayıncı → izleyici
  const toAli = next(ali.s, 'rtc');
  banu.s.emit('rtc', { to: ali.id, data: { type: 'want', sid: source.id } });
  assert.deepEqual(await toAli, { from: banu.id, data: { type: 'want', sid: source.id } });
  const toBanu = next(banu.s, 'rtc');
  ali.s.emit('rtc', { to: banu.id, data: { type: 'offer', sdp: 'v=0...' } });
  assert.deepEqual(await toBanu, { from: ali.id, data: { type: 'offer', sdp: 'v=0...' } });

  // İzleyiciler birbirine mesaj gönderemez; bozuk / çok büyük mesajlar taşınmaz
  const quiet = none(cem.s, 'rtc');
  banu.s.emit('rtc', { to: cem.id, data: { type: 'offer' } });
  await quiet;
  const quietAli = none(ali.s, 'rtc');
  banu.s.emit('rtc', { to: ali.id, data: 'metin' });
  banu.s.emit('rtc', { to: ali.id, data: { sdp: 'x'.repeat(70_000) } });
  banu.s.emit('rtc', { to: 'yok', data: { type: 'want' } });
  await quietAli;

  // Yayıncı ayrılınca izleyiciler bilir; aynı sekme geri gelince yeni kimliğiyle yayıncı odur
  const gone = next(banu.s, 'room', (m) => m.sharerId === null);
  ali.s.disconnect();
  await gone;
  const back = next(banu.s, 'room', (m) => m.sharerId && m.sharerId !== ali.id);
  const ali2 = await join('canli1', 'Ali', 'live-Ali-canli1');
  assert.equal((await back).sharerId, ali2.id);
  assert.equal(ali2.res.room.sharerId, ali2.id);

  // Başka video açılınca canlı paylaşım biter
  const ended = next(banu.s, 'room', (m) => m.sharerId === null);
  await call(cem.s, 'source', { type: 'url', url: 'https://example.com/film.mp4' });
  await ended;
  const quiet2 = none(ali2.s, 'rtc');
  banu.s.emit('rtc', { to: ali2.id, data: { type: 'want' } });
  await quiet2;
});

test('yayıncı yokken dosyası olan biri yayını sürdürebilir; varken başkası alamaz', async () => {
  const ali = await join('canli2', 'Ali');
  const banu = await join('canli2', 'Banu');
  await call(ali.s, 'source', { type: 'live', title: 'Dizi.S01E01.mkv', size: 50 });
  const sourceId = (await call(banu.s, 'join', { roomId: 'canli2', name: 'Banu', clientId: 'live-Banu-canli2' })).room.source.id;

  const taken = await call(banu.s, 'live:claim', { sourceId });
  assert.match(taken.error, /Ali paylaşıyor/);
  assert.equal((await call(ali.s, 'live:claim', { sourceId })).ok, true, 'kendisi zaten yayıncı');
  assert.match((await call(banu.s, 'live:claim', { sourceId: 'baskaid1' })).error, /canlı paylaşım yok/);

  const gone = next(banu.s, 'room', (m) => m.sharerId === null);
  ali.s.disconnect();
  await gone;
  const meta = next(banu.s, 'room', (m) => m.sharerId);
  const msg = next(banu.s, 'chat', (m) => m.system && /Banu canlı paylaşımı sürdürüyor/.test(m.text));
  assert.equal((await call(banu.s, 'live:claim', { sourceId })).ok, true);
  const m = await meta;
  assert.equal(m.sharerId, m.users.find((u) => u.name === 'Banu').id);
  await msg;
});

test('yayıncı ayrılıp dönmezse video durdurulur; hemen dönerse (sayfa yenileme) durdurulmaz', async () => {
  const ali = await join('canli3', 'Ali');
  const banu = await join('canli3', 'Banu');
  await call(ali.s, 'source', { type: 'live', title: 'Film.mkv', size: 10, duration: 100 });
  await call(banu.s, 'play', { time: 0 });

  // Sayfa yenileme: hemen geri geliyor
  const quiet = none(banu.s, 'playback', 900);
  ali.s.disconnect();
  await new Promise((r) => setTimeout(r, 100));
  const ali2 = await join('canli3', 'Ali', 'live-Ali-canli3');
  await quiet;

  // Gerçekten ayrıldı
  const paused = next(banu.s, 'playback', (x) => x.action === 'livepause');
  const msg = next(banu.s, 'chat', (m) => m.system && /Ali ayrıldığı için yayın durduruldu/.test(m.text));
  ali2.s.disconnect();
  const pb = await paused;
  assert.equal(pb.playback.playing, false);
  assert.equal(pb.by, 'Ali');
  await msg;
});
