'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');
const { createApp } = require('../src/app');
const { RateLimiter, clientIp } = require('../src/limits');
const { IceProvider, iceOptionsFromEnv } = require('../src/ice');

/** Kendi sunucusuyla çalışan test: use(async ({ wp, url, join }) => ...) */
async function withApp(options, use) {
  const wp = createApp({ ice: { servers: [] }, ...options });
  const { port } = await wp.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${port}`;
  const sockets = [];
  const connect = (headers) => {
    const s = io(url, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: headers });
    s.log = [];
    s.onAny((event, data) => s.log.push({ event, data }));
    sockets.push(s);
    return s;
  };
  const join = async (name, roomId, extra = {}, headers) => {
    const s = connect(headers);
    s.clientId = extra.clientId || `istemci-${name}-0001`;
    s.res = await call(s, 'join', { roomId, name, clientId: s.clientId, ...extra });
    return s;
  };
  try {
    await use({ wp, url, join, connect });
  } finally {
    for (const s of sockets) s.disconnect();
    await wp.close();
  }
}
const call = (s, event, payload) => new Promise((resolve) => void s.emit(event, payload, resolve));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`beklenen olmadı: ${fn}`);
    await new Promise((r) => void setTimeout(r, 10));
  }
}
const last = (s, event) => s.log.filter((x) => x.event === event).at(-1)?.data;
const film = (n) => ({ type: 'url', url: `https://ornek.com/bolum-${n}.mp4` });

// ------------------------------------------------------------------ sınırlar

test('tek kişi sınırsız oda açamaz; odaya yeniden katılmak sınırları sıfırlamaz', () =>
  withApp({ roomsPerIp: 5 }, async ({ wp, join, connect }) => {
    const s = connect();
    const results = [];
    for (let i = 0; i < 8; i++) results.push(await call(s, 'join', { roomId: `oda${i}xx`, name: 'x' }));
    assert.equal(results.filter((r) => r.ok).length, 5);
    assert.match(results.at(-1).error, /çok fazla oda/);
    assert.equal(wp.rooms.size, 5);

    const ali = await join('Ali', 'oda1xx');
    let sent = 0;
    for (let i = 0; i < 12; i++) {
      if ((await call(ali, 'chat', { text: 'a' })).ok) sent++;
      else await call(ali, 'join', { roomId: 'oda1xx', name: 'Ali', clientId: ali.clientId });
    }
    assert.equal(sent, 6);
  }));

test('video değiştirme ve sunucudaki oda sayısı sınırlı; dolunca önce boş odalar silinir', () =>
  withApp({ maxRooms: 2 }, async ({ wp, join }) => {
    const ali = await join('Ali', 'birinci');
    let ok = 0;
    for (let i = 0; i < 20; i++) if ((await call(ali, 'source', film(i))).ok) ok++;
    assert.equal(ok, 8);
    const banu = await join('Banu', 'ikinci');
    assert.ok(banu.res.ok);
    assert.match((await join('Cem', 'ucuncu')).res.error, /dolu/);
    await new Promise((resolve) => void banu.emit('leave', resolve));
    assert.ok((await join('Cem', 'ucuncu', { clientId: 'istemci-cem-2' })).res.ok);
    assert.deepEqual([...wp.rooms.keys()], ['birinci', 'ucuncu']);
  }));

test('bir ağdan bağlantı sayısı sınırlı; IP başlığı sadece vekil sunucu arkasında kullanılır', async () => {
  await withApp({ socketsPerIp: 2 }, async ({ join, connect }) => {
    await join('Ali', 'baglanti');
    await join('Banu', 'baglanti');
    const s = connect();
    const err = await new Promise((resolve) => void s.on('connect_error', resolve));
    assert.match(err.message, /çok fazla bağlantı/);
  });
  const hs = { address: '10.0.0.1', headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' } };
  assert.equal(clientIp(hs, false), '10.0.0.1');
  assert.equal(clientIp(hs, true), '1.2.3.4');
  assert.equal(clientIp({ address: '10.0.0.1', headers: { ...hs.headers, 'cf-connecting-ip': '9.9.9.9' } }, true), '9.9.9.9');
});

test('sınır sayacı pencere geçince yeniden izin verir ve eskiyen kayıtları siler', () => {
  const l = new RateLimiter();
  assert.equal(l.allow('a', 1, 100, 1000), true);
  assert.equal(l.allow('a', 1, 100, 1050), false);
  assert.equal(l.allow('a', 1, 100, 1101), true);
  l.sweep(5000);
  assert.equal(l.hits.size, 0);
  l.close();
});

// ------------------------------------------------------------------ şifre ve çıkarma

test('şifreli oda: şifresiz ve yanlış şifreyle girilemez, denemeler sınırlı, içeridekiler yeniden bağlanabilir', () =>
  withApp({}, async ({ join }) => {
    const ali = await join('Ali', 'sifreli');
    const banu = await join('Banu', 'sifreli');
    assert.match((await call(banu, 'password', { password: 'x' })).error, /sahibi/);
    await call(ali, 'password', { password: 'patlamış mısır' });
    await until(() => last(banu, 'password'));
    assert.equal(last(banu, 'password').password, 'patlamış mısır'); // odadakiler davet edebilsin
    const cem = await join('Cem', 'sifreli');
    assert.deepEqual([cem.res.needPassword, cem.res.room], [true, undefined]);
    assert.match((await call(cem, 'join', { roomId: 'sifreli', name: 'Cem', clientId: cem.clientId, password: 'yanlis' })).error, /yanlış/);
    const ok = await call(cem, 'join', { roomId: 'sifreli', name: 'Cem', clientId: cem.clientId, password: 'patlamış mısır' });
    assert.ok(ok.ok);
    assert.equal(ok.room.hasPassword, true);
    // Oda sahibi sayfayı yenileyince şifre sorulmaz
    ali.disconnect();
    const ali2 = await join('Ali', 'sifreli', { clientId: ali.clientId });
    assert.ok(ali2.res.ok);
    // Kaba kuvvet denemesi durur
    const kotu = await join('Kotu', 'sifreli');
    const errors = [];
    for (let i = 0; i < 15; i++) errors.push((await call(kotu, 'join', { roomId: 'sifreli', name: 'K', password: `d${i}` })).error);
    assert.match(errors.at(-1), /Çok fazla şifre|Çok sık/);
  }));

test('oda sahibi birini çıkarır; çıkarılan geri giremez, sahip olmayan çıkaramaz', () =>
  withApp({ trustProxy: true }, async ({ join }) => {
    const ip = (n) => ({ 'x-forwarded-for': n });
    const ali = await join('Ali', 'cikarma', {}, ip('1.1.1.1'));
    const banu = await join('Banu', 'cikarma', {}, ip('1.1.1.1')); // Ali ile aynı evde
    const cem = await join('Cem', 'cikarma', {}, ip('2.2.2.2'));
    assert.match((await call(banu, 'kick', { userId: cem.res.you.id })).error, /sahibi/);
    assert.ok((await call(ali, 'kick', { userId: cem.res.you.id })).ok);
    await until(() => last(cem, 'kicked'));
    assert.match((await call(cem, 'chat', { text: 'hey' })).error, /Odada değilsin/);
    const yeniSekme = await join('Cem2', 'cikarma', { clientId: 'istemci-cem-yeni' }, ip('2.2.2.2'));
    assert.match(yeniSekme.res.error, /çıkardı/);
    // Aynı evden biri çıkarılınca ev ağı engellenmez
    assert.ok((await call(ali, 'kick', { userId: banu.res.you.id })).ok);
    assert.ok((await join('Deniz', 'cikarma', {}, ip('1.1.1.1'))).res.ok);
    assert.match((await join('Banu', 'cikarma', { clientId: banu.clientId }, ip('1.1.1.1'))).res.error, /çıkardı/);
  }));

// ------------------------------------------------------------------ geri yükleme

test('sunucu yeniden başlayınca kontrol kilidi, sahiplik, bekleme ayarı, şifre, liste ve sohbet geri gelir', async () => {
  let state;
  await withApp({}, async ({ join }) => {
    const ali = await join('Ali', 'gerigel');
    const banu = await join('Banu', 'gerigel');
    await call(ali, 'source', film(1));
    await call(ali, 'queue:add', { items: [film(2)] });
    await call(ali, 'mode', { mode: 'host' });
    await call(ali, 'waitmode', { on: false });
    await call(ali, 'password', { password: 'gizli' });
    await call(ali, 'chat', { text: 'merhaba' });
    await until(() => last(banu, 'chat')?.text === 'merhaba' && last(banu, 'room')?.hasPassword);
    const meta = last(banu, 'room');
    assert.match(meta.hostHash, /^[0-9a-f]{32}$/);
    assert.ok(!JSON.stringify(banu.log).includes(ali.clientId)); // gizli kimlik sızmaz
    state = {
      source: last(banu, 'source').source,
      playback: { playing: false, time: 42 },
      hostHash: meta.hostHash,
      controlMode: meta.controlMode,
      waitForAll: meta.waitForAll,
      password: 'gizli',
      queue: last(banu, 'queue').items,
      messages: banu.log.filter((x) => x.event === 'chat').map((x) => x.data),
    };
  });
  await withApp({ hostGraceMs: 150 }, async ({ wp, join }) => {
    const yabanci = await join('Yabanci', 'gerigel2');
    assert.ok(yabanci.res.created);
    // Önce Banu döner: odayı kurar ama sahibi olamaz ve kilitli odayı kontrol edemez
    const banu = await join('Banu', 'gerigel');
    const cem = await join('Cem', 'gerigel'); // şifreyi bilmeden araya girdi
    const r = await call(banu, 'restore', state);
    assert.ok(r.ok);
    await until(() => last(cem, 'kicked'));
    const room = wp.rooms.get('gerigel');
    assert.deepEqual([room.controlMode, room.waitForAll, room.password, room.queue.length], ['host', false, 'gizli', 1]);
    assert.ok(r.messages.some((m) => m.text === 'merhaba' && m.name === 'Ali'));
    assert.match((await call(banu, 'play', { time: 1 })).error, /sahibinde/);
    // Ali dönünce yeniden sahip
    const ali = await join('Ali', 'gerigel', { password: 'gizli' });
    assert.equal(ali.res.room.hostId, ali.res.you.id);
    assert.ok((await call(ali, 'play', { time: 1 })).ok);
    // İkinci kez geri yüklenemez
    assert.match((await call(banu, 'restore', state)).error, /geri yüklenemez/);
  });
  // Sahip hiç dönmezse yetki devredilir
  await withApp({ hostGraceMs: 60 }, async ({ join }) => {
    const banu = await join('Banu', 'gerigel');
    await call(banu, 'restore', state);
    await until(() => last(banu, 'room')?.hostId === banu.res.you.id);
  });
});

test('geri yüklenen canlı paylaşımda yayıncı dönmezse oda durur; dönerse kilitli odada bile sürdürebilir', () =>
  withApp({ liveGraceMs: 60 }, async ({ wp, join }) => {
    const live = { type: 'live', title: 'f.mkv', size: 10, duration: 100 };
    const banu = await join('Banu', 'canli1');
    await call(banu, 'restore', { source: live, playback: { playing: true, time: 5 } });
    assert.equal(wp.rooms.get('canli1').playback.playing, true);
    await until(() => !wp.rooms.get('canli1').playback.playing);
    assert.equal(last(banu, 'playback').action, 'livepause');

    const cem = await join('Cem', 'canli2');
    const hash = (id) => crypto.createHash('sha256').update(`canli2:${id}`).digest('hex').slice(0, 32);
    const r = await call(cem, 'restore', { source: live, controlMode: 'host', hostHash: hash(cem.clientId), sharerHash: hash('istemci-ali-0001') });
    const deniz = await join('Deniz', 'canli2');
    assert.match((await call(deniz, 'live:claim', { sourceId: r.room.source.id })).error, /sahibi/);
    const ali = await join('Ali', 'canli2', { clientId: 'istemci-ali-0001' });
    assert.ok((await call(ali, 'live:claim', { sourceId: r.room.source.id })).ok);
  }));

// ------------------------------------------------------------------ oynatma listesi

test('liste: ekle, sırala, çıkar; video bitince geri sayımla sıradaki açılır ve herkes hazır olunca başlar', () =>
  withApp({ upNextMs: 80 }, async ({ join }) => {
    const ali = await join('Ali', 'liste');
    const banu = await join('Banu', 'liste');
    await call(ali, 'queue:add', { items: [film(1), film(2), film(3), { type: 'bozuk' }] });
    await until(() => last(banu, 'source')); // boş odada ilk video hemen açılır
    assert.match(last(banu, 'source').source.title, /bolum-1/);
    const items = () => last(banu, 'queue').items.map((x) => x.source.title.match(/\d+/)[0]).join();
    await until(() => last(banu, 'queue').items.length === 2);
    await call(banu, 'queue:move', { id: last(banu, 'queue').items[1].id, dir: -1 });
    await until(() => items() === '3,2');

    const s1 = last(ali, 'source').source.id;
    ali.emit('ended', { sourceId: 'baskaid1' }); // eski videodan gelen bildirim yok sayılır
    ali.emit('ended', { sourceId: s1 });
    banu.emit('ended', { sourceId: s1 }); // ikisi de bildirir: bir kez geçilir
    const up = await until(() => last(banu, 'upnext'));
    assert.match(up.title, /bolum-3/);
    await until(() => /bolum-3/.test(last(banu, 'source').source.title));
    assert.equal(items(), '2');
    const id = last(banu, 'source').source.id;
    const resumed = () => last(ali, 'playback')?.action === 'autoresume';
    ali.emit('status', { status: 'ready', sourceId: s1 }); // önceki videonun durumu sayılmaz
    ali.emit('status', { status: 'ready', sourceId: id });
    await new Promise((r) => void setTimeout(r, 60));
    assert.ok(!resumed());
    banu.emit('status', { status: 'ready', sourceId: id });
    await until(resumed);
    assert.equal(last(ali, 'playback').playback.playing, true);

    // İptal edilirse geçilmez
    ali.emit('ended', { sourceId: id });
    await until(() => last(ali, 'upnext'));
    await call(ali, 'upnext:cancel', {});
    await new Promise((r) => void setTimeout(r, 120));
    assert.equal(last(ali, 'source').source.id, id);
    assert.equal(last(ali, 'upnext'), null);
    await call(ali, 'queue:remove', { id: last(ali, 'queue').items[0].id });
    await until(() => last(ali, 'queue').items.length === 0);
    assert.match((await call(ali, 'queue:next', {})).error, /yok/);
  }));

test('liste: kilitli odada sadece sahibi değiştirir; canlı dosyanın sahibi yoksa atlanır', () =>
  withApp({ upNextMs: 40 }, async ({ join }) => {
    const ali = await join('Ali', 'liste2');
    const banu = await join('Banu', 'liste2');
    await call(ali, 'source', film(1));
    await call(banu, 'queue:add', { items: [{ type: 'live', title: 'banu.mkv', size: 5, duration: 60 }, film(9)] });
    await call(ali, 'mode', { mode: 'host' });
    assert.match((await call(banu, 'queue:next', {})).error, /sahibi/);
    banu.emit('ended', { sourceId: last(ali, 'source').source.id });
    await new Promise((r) => void setTimeout(r, 80));
    assert.match(last(ali, 'source').source.title, /bolum-1/);
    banu.disconnect();
    await until(() => last(ali, 'room').users.length === 1);
    assert.match((await call(ali, 'queue:play', { id: last(ali, 'queue').items[0].id })).error, /odada değil/);
    assert.ok((await call(ali, 'queue:next', {})).ok);
    assert.match(last(ali, 'source').source.title, /bolum-9/);
    const banu2 = await join('Banu', 'liste2', { clientId: banu.clientId });
    assert.ok((await call(ali, 'queue:next', {})).ok);
    await until(() => last(banu2, 'room')?.sharerId === banu2.res.you.id);
  }));

// ------------------------------------------------------------------ sesli sohbet

test('sesli sohbet: katılan görünür, mesaj sadece sohbettekiler arasında aktarılır', () =>
  withApp({}, async ({ join }) => {
    const ali = await join('Ali', 'sesli');
    const banu = await join('Banu', 'sesli');
    const cem = await join('Cem', 'sesli');
    assert.deepEqual((await call(ali, 'voice:join', {})).peers, []);
    assert.deepEqual((await call(banu, 'voice:join', { muted: true })).peers, [ali.res.you.id]);
    await until(() => last(cem, 'room').users.map((u) => u.voice).join() === 'on,muted,');
    banu.emit('voice:rtc', { to: ali.res.you.id, data: { type: 'offer' } });
    await until(() => last(ali, 'voice:rtc'));
    assert.deepEqual(last(ali, 'voice:rtc'), { from: banu.res.you.id, data: { type: 'offer' } });
    cem.emit('voice:rtc', { to: ali.res.you.id, data: { type: 'sizma' } });
    banu.emit('voice:rtc', { to: cem.res.you.id, data: { type: 'sizma' } });
    banu.emit('voice:leave');
    await until(() => last(cem, 'room').users[1].voice === null);
    assert.ok(![ali, cem].some((s) => JSON.stringify(s.log).includes('sizma')));
  }));

// ------------------------------------------------------------------ TURN

test('TURN: ayarlar okunur, coturn için kısa ömürlü bilgi üretilir', () => {
  assert.deepEqual(iceOptionsFromEnv({ RTC_STUN: '0' }), { servers: [] });
  assert.equal(iceOptionsFromEnv({}).servers[0].urls.length, 2);
  const o = iceOptionsFromEnv({ RTC_STUN: '0', TURN_URL: 'turn:t.ornek.com', TURN_SECRET: 'gizli', TURN_CREDENTIAL: 'x' });
  const p = new IceProvider(o);
  const [t] = p.current(1_000_000_000);
  assert.equal(t.username, `${1_000_000 + 12 * 3600}:watchparty`);
  assert.equal(t.credential, crypto.createHmac('sha1', 'gizli').update(t.username).digest('base64'));
  assert.ok(!JSON.stringify(p.current()).includes('gizli'));
  assert.deepEqual(p.status(), { stun: 0, turn: true });
  p.close();
});

test('TURN: Cloudflare bilgisi alınır, 53 numaralı port elenir; hata olursa STUN ile devam edilir', async () => {
  let status = 201;
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push([req.method, req.url, req.headers.authorization]);
    req.resume();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ iceServers: [{ urls: ['stun:s:3478', 'stun:s:53'] }, { urls: ['turn:t:3478?transport=udp', 'turn:t:53?transport=udp'], username: 'u', credential: 'c' }] }));
  });
  await new Promise((r) => void srv.listen(0, '127.0.0.1', r));
  const cloudflare = { keyId: 'k1', apiToken: 'tok', apiUrl: `http://127.0.0.1:${srv.address().port}` };
  const good = new IceProvider({ servers: [{ urls: ['stun:a'] }], cloudflare });
  await good.ready;
  assert.deepEqual(seen[0], ['POST', '/k1/credentials/generate-ice-servers', 'Bearer tok']);
  assert.deepEqual(good.current().at(-1), { urls: ['turn:t:3478?transport=udp'], username: 'u', credential: 'c' });
  good.close();
  status = 403;
  const bad = new IceProvider({ servers: [{ urls: ['stun:a'] }], cloudflare });
  await bad.ready;
  assert.deepEqual(bad.current(), [{ urls: ['stun:a'] }]);
  assert.deepEqual(bad.status(), { stun: 1, turn: false, lastError: 'HTTP 403' });
  bad.close();
  srv.close();
});

// ------------------------------------------------------------------ web

test('güvenlik başlıkları, sıkıştırma ve dış paket dosyaları', () =>
  withApp({}, async ({ url }) => {
    const page = await fetch(`${url}/r/abcd`);
    const csp = page.headers.get('content-security-policy');
    assert.match(csp, /frame-ancestors 'none'/);
    assert.ok(!/script-src[^;]*unsafe-inline/.test(csp));
    assert.ok(!/<script>|\son\w+=/.test(await page.text())); // CSP'nin engelleyeceği satır içi betik yok
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    const get = (p, enc = 'gzip') => fetch(url + p, { headers: { 'accept-encoding': enc } });
    assert.equal((await get('/player.js')).headers.get('content-encoding'), 'gzip');
    const hls = await get('/vendor/hls.min.js');
    assert.equal(hls.headers.get('content-encoding'), 'gzip');
    assert.match(await hls.text(), /Hls/);
    assert.equal((await get('/vendor/hls.min.js', 'identity')).headers.get('content-encoding'), null);
    const wrapper = await get('/vendor/ffmpeg/ffmpeg.js');
    assert.equal(wrapper.status, 200);
    assert.match(wrapper.headers.get('content-type'), /javascript/);
    for (const p of ['/vendor/yok.js', '/vendor/../package.json', '/vendor/%2e%2e/package.json', '/vendor/constructor']) assert.equal((await get(p)).status, 404, p);
  }));
