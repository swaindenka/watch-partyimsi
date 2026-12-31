'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { createApp } = require('../src/app');
const { cleanSource, cleanName, normalizeRoomId } = require('../src/rooms');

let wp;
let url;
const sockets = [];

before(async () => {
  wp = createApp({ hostGraceMs: 150, emptyRoomTtlMs: 200 });
  const addr = await wp.listen(0, '127.0.0.1');
  url = `http://127.0.0.1:${addr.port}`;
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
const next = (s, event) => new Promise((resolve) => s.once(event, resolve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function joined(roomId, name, clientId) {
  const s = client();
  const res = await call(s, 'join', { roomId, name, clientId });
  assert.equal(res.ok, true, JSON.stringify(res));
  return { s, res };
}

test('doğrulama yardımcıları', () => {
  assert.equal(normalizeRoomId('  AbC123 '), 'abc123');
  assert.equal(normalizeRoomId('a b'), null);
  assert.equal(normalizeRoomId('../x'), null);
  assert.equal(cleanName('   '), 'Misafir');
  assert.equal(cleanName('a'.repeat(50)).length, 24);
  assert.equal(cleanSource({ type: 'url', url: 'javascript:alert(1)' }), null);
  assert.equal(cleanSource({ type: 'youtube', videoId: 'bad' }), null);
  assert.equal(cleanSource({ type: 'youtube', videoId: 'dQw4w9WgXcQ' }).type, 'youtube');
  assert.equal(cleanSource({ type: 'url', url: 'https://x.com/Film%20Adi.mp4' }).title, 'Film Adi.mp4');
  assert.equal(cleanSource({ type: 'file', title: 'film.mkv', size: 123 }).size, 123);
  assert.equal(cleanSource({ type: 'file' }), null);
});

test('saat senkronizasyonu sunucu zamanını döner', async () => {
  const s = client();
  const now = await new Promise((resolve) => s.emit('time', resolve));
  assert.ok(Math.abs(now - Date.now()) < 1000);
});

test('ilk katılan oda sahibi olur, diğerleri listeyi görür', async () => {
  const { s: a, res: ra } = await joined('test1', 'Ali', 'client-ali-1');
  assert.equal(ra.room.hostId, ra.you.id);
  assert.equal(ra.room.users.length, 1);

  const metaForA = next(a, 'room');
  const { res: rb } = await joined('test1', 'Banu', 'client-banu-1');
  assert.equal(rb.room.users.length, 2);
  assert.equal(rb.room.hostId, ra.you.id);
  const meta = await metaForA;
  assert.deepEqual(meta.users.map((u) => u.name).sort(), ['Ali', 'Banu']);
});

test('geçersiz oda kodu reddedilir', async () => {
  const s = client();
  const res = await call(s, 'join', { roomId: 'x', name: 'A' });
  assert.ok(res.error);
});

test('kaynak değişimi ve oynat/durdur/sar herkese yayılır', async () => {
  const { s: a } = await joined('test2', 'Ali', 'client-ali-2');
  const { s: b } = await joined('test2', 'Banu', 'client-banu-2');

  // video seçilmeden oynatılamaz
  assert.ok((await call(b, 'play', { time: 0 })).error);

  const srcForB = next(b, 'source');
  const r = await call(a, 'source', { type: 'youtube', videoId: 'dQw4w9WgXcQ' });
  assert.equal(r.ok, true);
  const src = await srcForB;
  assert.equal(src.source.videoId, 'dQw4w9WgXcQ');
  assert.equal(src.playback.playing, false);
  assert.equal(src.playback.time, 0);
  assert.equal(src.by, 'Ali');

  let pbForA = next(a, 'playback');
  assert.equal((await call(b, 'play', { time: 12.5 })).ok, true);
  let pb = await pbForA;
  assert.equal(pb.action, 'play');
  assert.equal(pb.by, 'Banu');
  assert.equal(pb.playback.playing, true);
  assert.equal(pb.playback.time, 12.5);

  // seek, oynatma durumunu korur
  pbForA = next(a, 'playback');
  await call(b, 'seek', { time: 100 });
  pb = await pbForA;
  assert.equal(pb.playback.playing, true);
  assert.equal(pb.playback.time, 100);

  pbForA = next(a, 'playback');
  await call(b, 'pause', { time: 101 });
  pb = await pbForA;
  assert.equal(pb.playback.playing, false);

  assert.ok((await call(a, 'seek', { time: -5 })).error);
  assert.ok((await call(a, 'seek', { time: 'abc' })).error);
});

test('yeni katılan, oynayan videonun güncel durumunu alır', async () => {
  const { s: a } = await joined('test3', 'Ali', 'client-ali-3');
  await call(a, 'source', { type: 'url', url: 'https://example.com/film.mp4' });
  await call(a, 'play', { time: 30 });
  await sleep(120);
  const { res } = await joined('test3', 'Cem', 'client-cem-3');
  const pb = res.room.playback;
  assert.equal(res.room.source.type, 'url');
  assert.equal(pb.playing, true);
  const expected = pb.time + (res.room.serverNow - pb.updatedAt) / 1000;
  assert.ok(expected >= 30.1 && expected < 31, `beklenen konum ${expected}`);
});

test('"sadece oda sahibi" modunda diğerleri kontrol edemez', async () => {
  const { s: a } = await joined('test4', 'Ali', 'client-ali-4');
  const { s: b, res: rb } = await joined('test4', 'Banu', 'client-banu-4');
  await call(a, 'source', { type: 'youtube', videoId: 'dQw4w9WgXcQ' });

  assert.ok((await call(b, 'mode', { mode: 'host' })).error, 'sahip olmayan modu değiştiremez');
  assert.equal((await call(a, 'mode', { mode: 'host' })).ok, true);

  const revert = next(b, 'playback');
  const denied = await call(b, 'play', { time: 5 });
  assert.ok(denied.error);
  const pb = await revert; // reddedilen kullanıcıya mevcut durum geri gönderilir
  assert.equal(pb.playback.playing, false);
  assert.ok((await call(b, 'source', { type: 'youtube', videoId: 'aaaaaaaaaaa' })).error);

  // sahiplik devri
  assert.equal((await call(a, 'transfer', { userId: rb.you.id })).ok, true);
  assert.equal((await call(b, 'play', { time: 5 })).ok, true);
  assert.ok((await call(a, 'pause', { time: 6 })).error);
});

test('sohbet ve tepkiler yayılır, girdi temizlenir ve hız sınırlanır', async () => {
  const { s: a } = await joined('test5', 'Ali', 'client-ali-5');
  const { s: b } = await joined('test5', 'Banu', 'client-banu-5');

  const msgForB = new Promise((resolve) => b.on('chat', (m) => !m.system && resolve(m)));
  await call(a, 'chat', { text: '  merhaba\u0007 <b>dünya</b>  ' });
  const msg = await msgForB;
  assert.equal(msg.text, 'merhaba <b>dünya</b>'); // HTML istemcide textContent ile basılır
  assert.equal(msg.name, 'Ali');

  assert.ok((await call(a, 'chat', { text: '   ' })).error);
  const long = await call(a, 'chat', { text: 'x'.repeat(2000) });
  assert.equal(long.ok, true);

  let limited = false;
  for (let i = 0; i < 10; i++) if ((await call(a, 'chat', { text: `spam ${i}` })).error) limited = true;
  assert.ok(limited, 'hız sınırı devreye girmeli');

  const reactForB = next(b, 'react');
  assert.equal((await call(a, 'react', { emoji: '🔥' })).ok, true);
  assert.equal((await reactForB).emoji, '🔥');
  assert.ok((await call(a, 'react', { emoji: '<script>' })).error);
});

test('oda sahibi ayrılınca yetki devredilir; sayfayı yenileyen sahip yetkisini korur', async () => {
  const { s: a, res: ra } = await joined('test6', 'Ali', 'client-ali-6');
  const { s: b, res: rb } = await joined('test6', 'Banu', 'client-banu-6');

  // Yenileme: aynı clientId ile hızlıca geri gelirse sahip kalır
  a.disconnect();
  await sleep(30);
  const { s: a2, res: ra2 } = await joined('test6', 'Ali', 'client-ali-6');
  assert.equal(ra2.room.hostId, ra2.you.id);
  assert.notEqual(ra2.you.id, ra.you.id);
  await sleep(250);
  const host = wp.rooms.get('test6').host;
  assert.equal(host.name, 'Ali');

  // Gerçekten ayrılırsa bekleme süresinden sonra devredilir
  const handover = new Promise((resolve) => b.on('room', (m) => m.hostId === rb.you.id && resolve(m)));
  a2.disconnect();
  const meta = await handover;
  assert.equal(meta.users.length, 1);
});

test('aynı sekme kimliğiyle ikinci bağlantı eskisini düşürür', async () => {
  const { s: a } = await joined('test7', 'Ali', 'client-ali-7');
  const replaced = next(a, 'replaced');
  const { res } = await joined('test7', 'Ali', 'client-ali-7');
  await replaced;
  assert.equal(res.room.users.length, 1);
  assert.ok((await call(a, 'chat', { text: 'hala burada mıyım?' })).error);
});

test('boşalan oda durdurulur ve süre dolunca silinir', async () => {
  const { s: a } = await joined('test8', 'Ali', 'client-ali-8');
  await call(a, 'source', { type: 'youtube', videoId: 'dQw4w9WgXcQ' });
  await call(a, 'play', { time: 10 });
  a.disconnect();
  await sleep(50);
  const room = wp.rooms.get('test8');
  assert.ok(room);
  assert.equal(room.playback.playing, false);
  assert.ok(room.playback.time >= 10);
  await sleep(250);
  assert.equal(wp.rooms.has('test8'), false);
});

test('HTTP: sayfa, davet linki ve sağlık kontrolü', async () => {
  const home = await fetch(`${url}/`);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /Watch Party/);
  const invite = await fetch(`${url}/r/abc123`);
  assert.equal(invite.status, 200);
  assert.match(await invite.text(), /Watch Party/);
  const health = await (await fetch(`${url}/healthz`)).json();
  assert.equal(health.ok, true);
});

test('altyazı odadaki herkese gider, geç katılana da verilir, video değişince silinir', async () => {
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nŞişeyi ığdır ğç\n';
  const { s: a } = await joined('test9', 'Ali', 'client-ali-9');
  const { s: b } = await joined('test9', 'Banu', 'client-banu-9');

  // video yokken eklenemez
  assert.ok((await call(a, 'subtitle', { label: 'film.srt', vtt })).error);

  await call(a, 'source', { type: 'url', url: 'https://example.com/film.mp4' });
  const subForB = next(b, 'subtitle');
  const subForA = next(a, 'subtitle');
  assert.equal((await call(a, 'subtitle', { label: 'film.srt', vtt })).ok, true);
  const got = await subForB;
  assert.equal(got.subtitle.vtt, vtt);
  assert.equal(got.subtitle.label, 'film.srt');
  assert.equal(got.by, 'Ali');
  assert.equal((await subForA).subtitle.id, got.subtitle.id, 'yükleyen de aynı altyazıyı alır');

  // sonradan katılan, odadaki altyazıyı katılırken alır
  const { res: rc } = await joined('test9', 'Cem', 'client-cem-9');
  assert.equal(rc.room.subtitle.id, got.subtitle.id);
  assert.equal(rc.room.subtitle.sourceId, rc.room.source.id);

  // yeni video açılınca altyazı sıfırlanır
  await call(a, 'source', { type: 'url', url: 'https://example.com/film2.mp4' });
  assert.equal(wp.rooms.get('test9').subtitle, null);
  const { res: rd } = await joined('test9', 'Deniz', 'client-deniz-9');
  assert.equal(rd.room.subtitle, null);
});

test('altyazı doğrulaması ve yetki kontrolü', async () => {
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nmerhaba\n';
  const { s: a } = await joined('test10', 'Ali', 'client-ali-10');
  const { s: b } = await joined('test10', 'Banu', 'client-banu-10');

  await call(a, 'source', { type: 'youtube', videoId: 'dQw4w9WgXcQ' });
  assert.match((await call(a, 'subtitle', { label: 'x.srt', vtt })).error, /YouTube/);

  await call(a, 'source', { type: 'file', title: 'film.mp4', size: 1000 });
  assert.ok((await call(a, 'subtitle', { label: 'x', vtt: '1\n00:00:01,000 --> 00:00:02,000\nsrt' })).error, 'VTT değil');
  assert.ok((await call(a, 'subtitle', { label: 'x', vtt: 'WEBVTT\n\nboş' })).error, 'satır yok');
  assert.ok((await call(a, 'subtitle', { label: 'x', vtt: 42 })).error);
  // 900 KB sınırının üstünde ama Socket.IO mesaj sınırının (sınır + 64 KB) altında: düzgün hata döner.
  // (Mesaj sınırını da aşan bir gönderimde Socket.IO bağlantıyı keser; istemci 900 KB'ı zaten kendisi engelliyor.)
  const huge = `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${'a'.repeat(920 * 1024)}`;
  assert.match((await call(a, 'subtitle', { label: 'x', vtt: huge })).error, /büyük/);

  // herkes kontrol edebiliyorken başkası da yükleyebilir; "sadece oda sahibi" modunda yükleyemez
  assert.equal((await call(b, 'subtitle', { label: 'banu.srt', vtt })).ok, true);
  await call(a, 'mode', { mode: 'host' });
  assert.match((await call(b, 'subtitle', { label: 'banu.srt', vtt })).error, /oda sahibi/);
  assert.equal((await call(a, 'subtitle', { label: 'ali.srt', vtt })).ok, true);
  assert.equal(wp.rooms.get('test10').subtitle.label, 'ali.srt');
});

test('altyazı zamanlaması herkese uygulanır, doğrulanır ve yeni altyazıda sıfırlanır', async () => {
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nmerhaba\n';
  const { s: a } = await joined('test11', 'Ali', 'client-ali-11');
  const { s: b } = await joined('test11', 'Banu', 'client-banu-11');
  await call(a, 'source', { type: 'url', url: 'https://example.com/film.mp4' });
  const subForB = next(b, 'subtitle');
  await call(a, 'subtitle', { label: 'a.srt', vtt });
  const { subtitle } = await subForB;
  assert.deepEqual(subtitle.sync, { offset: 0, ratio: 1, anchor: null });

  const syncForB = next(b, 'subtitleSync');
  const ok = await call(a, 'subtitle:sync', { subtitleId: subtitle.id, offset: 2.5004, ratio: 24000 / 1001 / 25, anchor: { video: 100, cue: 97.5 } });
  assert.equal(ok.ok, true);
  const got = await syncForB;
  assert.equal(got.subtitleId, subtitle.id);
  assert.equal(got.by, 'Ali');
  assert.equal(got.sync.offset, 2.5);
  assert.ok(Math.abs(got.sync.ratio - 0.959041) < 1e-6);
  assert.deepEqual(got.sync.anchor, { video: 100, cue: 97.5 });

  // geç katılan güncel zamanlamayı alır
  const { res } = await joined('test11', 'Cem', 'client-cem-11');
  assert.equal(res.room.subtitle.sync.offset, 2.5);

  // doğrulama
  assert.ok((await call(a, 'subtitle:sync', { subtitleId: 'yanlis', offset: 1 })).error);
  assert.ok((await call(a, 'subtitle:sync', { subtitleId: subtitle.id, offset: 99999 })).error);
  assert.ok((await call(a, 'subtitle:sync', { subtitleId: subtitle.id, offset: 1, ratio: 2 })).error);
  assert.ok((await call(a, 'subtitle:sync', { subtitleId: subtitle.id, offset: 'abc' })).error);

  // sadece oda sahibi modunda Banu ayarlayamaz
  await call(a, 'mode', { mode: 'host' });
  assert.match((await call(b, 'subtitle:sync', { subtitleId: subtitle.id, offset: 1 })).error, /oda sahibi/);

  // yeni altyazı yüklenince zamanlama sıfırlanır
  await call(a, 'subtitle', { label: 'b.srt', vtt });
  assert.deepEqual(wp.rooms.get('test11').subtitle.sync, { offset: 0, ratio: 1, anchor: null });
});
