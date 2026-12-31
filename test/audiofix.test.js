'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { io: connect } = require('socket.io-client');
const { createApp } = require('../src/app');
const { parseProbe, pickAudioStream, isPrivateAddress, cleanError, errorDetail, playlistSeconds, findFfmpeg, createAudioFixer } = require('../src/audiofix');
const { createGateway, describeProblem } = require('../src/gateway');

// ---------------------------------------------------------------- birim testleri

test('ffmpeg çıktısından ses parçaları ve süre okunur', () => {
  const mkv = `Input #0, matroska,webm, from 'https://x.com/f.mkv':
  Duration: 01:48:28.12, start: 0.000000, bitrate: 6000 kb/s
  Stream #0:0: Video: hevc (Main 10), yuv420p10le(tv, bt2020nc/bt2020/smpte2084), 1920x800, 23.98 fps (default)
  Stream #0:1(eng): Audio: eac3, 48000 Hz, 5.1(side), fltp, 640 kb/s (default)
  Stream #0:2(tur): Audio: aac (LC), 48000 Hz, stereo, fltp
  Stream #0:3(tur): Subtitle: subrip`;
  const info = parseProbe(mkv);
  assert.equal(Math.round(info.duration), 6508);
  assert.equal(info.videoCodec, 'hevc');
  assert.deepEqual(info.audio.map((a) => [a.index, a.codec, a.lang, a.isDefault]), [[1, 'eac3', 'eng', true], [2, 'aac', 'tur', false]]);
  assert.equal(pickAudioStream(info).codec, 'eac3', 'default işaretli parça seçilir');

  const ts = parseProbe('  Duration: 00:00:10.00, start: 1.4\n  Stream #0:0[0x100]: Video: h264\n  Stream #0:1[0x101](eng): Audio: ac3 ([129][0][0][0] / 0x0081), 48000 Hz, 5.1(side)');
  assert.equal(ts.audio[0].codec, 'ac3');
  const dts = parseProbe('  Stream #0:1: Audio: dts (DTS-HD MA), 48000 Hz, 5.1(side), s32p (24 bit)');
  assert.equal(pickAudioStream(dts).codec, 'dts', 'default yoksa ilk ses parçası');
  assert.equal(pickAudioStream(parseProbe('  Stream #0:0: Video: vp9')), null);
});

test('özel ağ adresleri tanınır', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '151.101.1.1', '2606:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('hata mesajından link (erişim anahtarı içerebilir) çıkarılır', () => {
  assert.doesNotMatch(cleanError('[https @ 0x1] https://cdn.x.com/f.mkv?token=GIZLI: Connection refused'), /GIZLI|https:/);
  assert.match(cleanError('Server returned 403 Forbidden (access denied)'), /403/);
  assert.equal(playlistSeconds('#EXTM3U\n#EXTINF:6.000000,\na\n#EXTINF:4.5,\nb\n'), 10.5);
  // ffmpeg hiçbir şey yazmadan çökerse bile sebep görünür ("bilinmeyen hata" değil)
  assert.match(cleanError('', { code: null, signal: 'SIGSEGV' }), /SIGSEGV/);
  assert.match(cleanError('Input #0, matroska\n  Duration: 00:01:00.00', { code: 1 }), /çıkış kodu 1/);
  assert.match(cleanError('[link]: Invalid data found when processing input'), /tanınan bir video dosyası değil/);
  assert.match(errorDetail('', { code: null, signal: 'SIGSEGV' }), /sinyal=SIGSEGV .*hiçbir şey yazmadı/);
  assert.doesNotMatch(errorDetail('Error opening https://x.com/f.mkv?t=GIZLI', { code: 1 }), /GIZLI/);
});

test('sunucunun cevabı anlaşılır mesaja çevrilir', () => {
  assert.match(describeProblem({ status: 403 }), /403/);
  assert.match(describeProblem({ status: 404 }), /bulunamadı/);
  assert.match(describeProblem({ status: 200, type: 'text/html; charset=utf-8' }), /web sayfasına gidiyor/);
  assert.match(describeProblem({ error: 'ENOTFOUND' }), /bulunamadı/);
  assert.match(describeProblem({ error: 'EPRIVATE' }), /özel bir ağ adresine/);
  assert.equal(describeProblem({ status: 206, type: 'video/x-matroska' }), null);
  assert.equal(describeProblem(null), null);
});

test('link geçidi: özel ağ adresine (alan adıyla da) bağlanmaz, bilinmeyen adresi açmaz', async () => {
  const target = http.createServer((req, res) => res.end('iç ağ'));
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const port = target.address().port;
  const gw = createGateway({ allowPrivate: false });
  try {
    for (const link of [`http://127.0.0.1:${port}/x`, `http://localhost:${port}/x`, 'ftp://example.com/film.mkv']) {
      const g = await gw.open(link);
      const res = await fetch(g.inputUrl);
      assert.equal(res.status, 502, link);
      assert.match(g.problem(), link.startsWith('ftp') ? /http\/https olmayan/ : /özel bir ağ adresine/, link);
      g.close();
    }
    const g = await gw.open('https://example.com/f.mkv');
    const base = g.inputUrl.replace(/\/g\/.*/, '');
    g.close();
    assert.equal((await fetch(g.inputUrl)).status, 404, 'kapatılan anahtar');
    assert.equal((await fetch(`${base}/g/${'0'.repeat(32)}`)).status, 404, 'bilinmeyen anahtar');
    assert.equal((await fetch(`${base}/`)).status, 404);
    assert.equal(gw.size, 0);
  } finally {
    gw.close();
    target.close();
  }
});

test('link geçidi: aralık (Range) isteğini ve yönlendirmeyi iletir', async () => {
  const body = Buffer.alloc(1000, 7);
  const target = http.createServer((req, res) => {
    if (req.url === '/git') return res.writeHead(302, { Location: '/film.mkv' }).end();
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (!m) return res.writeHead(200, { 'Content-Type': 'video/x-matroska', 'Content-Length': body.length }).end(body);
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : body.length - 1;
    res.writeHead(206, { 'Content-Type': 'video/x-matroska', 'Content-Range': `bytes ${a}-${b}/${body.length}`, 'Content-Length': b - a + 1 });
    res.end(body.subarray(a, b + 1));
  });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const gw = createGateway({ allowPrivate: true });
  try {
    const g = await gw.open(`http://localhost:${target.address().port}/git`);
    const res = await fetch(g.inputUrl, { headers: { Range: 'bytes=100-199' } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 100-199/1000');
    assert.equal((await res.arrayBuffer()).byteLength, 100);
    assert.equal(g.problem(), null);
    g.close();
  } finally {
    gw.close();
    target.close();
  }
});

// ---------------------------------------------------------------- gerçek ffmpeg ile entegrasyon

// Sunucuyla (Render) aynı ffmpeg: npm'deki hazır paket. Bu paket alan adı çözemez; testler bu yüzden linkleri
// "localhost" adıyla verir (127.0.0.1 ile verilince sorun görünmüyordu).
const FFMPEG = findFfmpeg();
const hasFfmpeg = spawnSync(FFMPEG, ['-hide_banner', '-version']).status === 0;
let media;
let mediaUrl;
let mediaServer;
let wp;
let url;
const sockets = [];

before(async () => {
  if (!hasFfmpeg) return;
  media = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-ses-test-'));
  const gen = (out, acodec) =>
    spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=20:r=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=20', '-c:v', 'mpeg4', '-c:a', acodec, '-shortest', path.join(media, out)]);
  assert.equal(gen('film-eac3.mkv', 'eac3').status, 0);
  assert.equal(gen('film-opus.mkv', 'libopus').status, 0);
  mediaServer = http.createServer((req, res) => {
    if (req.url === '/sayfa') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Giriş yapın</html>');
    if (req.url === '/yonlendir') return res.writeHead(302, { Location: '/film-eac3.mkv' }).end();
    const file = path.join(media, path.basename(decodeURIComponent(req.url)));
    if (!fs.existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'video/x-matroska' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => mediaServer.listen(0, '127.0.0.1', r));
  mediaUrl = `http://localhost:${mediaServer.address().port}`;
  wp = createApp({ audioFix: { ffmpegPath: FFMPEG, allowPrivate: true, baseDir: path.join(media, 'ses') } });
  url = `http://127.0.0.1:${(await wp.listen(0, '127.0.0.1')).port}`;
  await wp.ready;
});

after(async () => {
  sockets.forEach((s) => s.disconnect());
  if (wp) await wp.close();
  if (mediaServer) mediaServer.close();
  if (media) fs.rmSync(media, { recursive: true, force: true });
});

function client(target) {
  const s = connect(target, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(s);
  return s;
}
const call = (s, ev, p) => new Promise((r) => s.emit(ev, p, r));
const untilAudio = (s, pred, ms = 30_000) =>
  new Promise((resolve, reject) => {
    const seen = [];
    const t = setTimeout(() => reject(new Error(`beklenen ses durumu gelmedi: ${seen.join(' → ')}`)), ms);
    s.on('audiofix', ({ audio }) => {
      seen.push(audio.state);
      if (pred(audio)) {
        clearTimeout(t);
        resolve({ audio, seen });
      }
    });
  });

test('E-AC3 sesli link: ses sunucuda AAC\'ye çevrilip parça parça yayınlanır', { skip: !hasFfmpeg && 'ffmpeg yok' }, async () => {
  const a = client(url);
  const b = client(url);
  await call(a, 'join', { roomId: 'sestest1', name: 'Ali', clientId: 'ses-ali-1' });
  await call(b, 'join', { roomId: 'sestest1', name: 'Banu', clientId: 'ses-banu-1' });
  const done = untilAudio(b, (x) => x.state === 'ready' || x.state === 'failed');
  const msg = new Promise((r) => b.on('chat', (m) => m.system && /tarayıcılarda çalmıyor/.test(m.text) && r(m.text)));
  await call(a, 'source', { type: 'url', url: `${mediaUrl}/film-eac3.mkv` });
  const { audio, seen } = await done;
  assert.equal(audio.state, 'ready', audio.error);
  assert.equal(seen[0], 'probing');
  assert.equal(audio.codec, 'eac3');
  assert.ok(Math.abs(audio.readySec - 20) < 1, `hazır süre ${audio.readySec}`);
  assert.match(await msg, /EAC3/);

  const list = await fetch(url + audio.url);
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('cache-control'), 'no-cache');
  const text = await list.text();
  assert.match(text, /#EXT-X-ENDLIST/);
  assert.match(text, /#EXT-X-MAP:URI="init\.mp4"/);
  const seg = text.match(/^(seg\d+\.m4s)$/m)[1];
  const segRes = await fetch(url + audio.url.replace('audio.m3u8', seg));
  assert.equal(segRes.status, 200);
  assert.ok((await segRes.arrayBuffer()).byteLength > 1000);
  // geç katılan güncel durumu alır
  const c = client(url);
  const jc = await call(c, 'join', { roomId: 'sestest1', name: 'Cem', clientId: 'ses-cem-1' });
  assert.equal(jc.room.source.audio.state, 'ready');
  // aynı linki başka oda açarsa yeniden çevrilmez
  const d = client(url);
  await call(d, 'join', { roomId: 'sestest2', name: 'Deniz', clientId: 'ses-deniz-1' });
  const again = untilAudio(d, (x) => x.state === 'ready');
  await call(d, 'source', { type: 'url', url: `${mediaUrl}/film-eac3.mkv` });
  assert.equal((await again).audio.key, audio.key);
  assert.equal(wp.audioFixer.jobs.size, 1);
  // dizin dışına çıkılamaz
  assert.equal((await fetch(`${url}/ses/..%2f..%2fpackage.json`)).status, 404);
  const health = await (await fetch(`${url}/healthz`)).json();
  assert.equal(health.audioFix.enabled, true);
  assert.equal(health.audioFix.lastCheck.codec, 'eac3');
  assert.equal(health.audioFix.lastCheck.result, 'çevriliyor');
});

test('yönlendiren link takip edilir; web sayfası açan link için anlaşılır mesaj', { skip: !hasFfmpeg && 'ffmpeg yok' }, async () => {
  const info = await wp.audioFixer.probe(`${mediaUrl}/yonlendir`);
  assert.equal(info.stream.codec, 'eac3');
  assert.equal(info.needsFix, true);

  const a = client(url);
  await call(a, 'join', { roomId: 'sestest6', name: 'Ali', clientId: 'ses-ali-6' });
  const done = untilAudio(a, (x) => x.state !== 'probing');
  const msg = new Promise((r) => a.on('chat', (m) => m.system && /kontrol edemedi/.test(m.text) && r(m.text)));
  await call(a, 'source', { type: 'url', url: `${mediaUrl}/sayfa` });
  const { audio } = await done;
  assert.equal(audio.state, 'failed');
  assert.match(await msg, /web sayfasına gidiyor/);
  const h = await (await fetch(`${url}/healthz`)).json();
  assert.equal(h.audioFix.lastCheck.result, 'kontrol edilemedi');
  assert.match(h.audioFix.lastCheck.detail, /kod=/);
  assert.doesNotMatch(JSON.stringify(h), /localhost:\d+\/sayfa/, 'healthz link içermez');
});

test('video değişince izlenmeyen yarım çeviri durur, yeni videonun sesi sırada beklemez', { skip: !hasFfmpeg && 'ffmpeg yok' }, async () => {
  // Gerçek zamanlı okuma: 20 sn'lik ses ~20 sn'de çevrilir, test boyunca "çalışıyor" kalır
  const slow = createApp({ audioFix: { ffmpegPath: FFMPEG, allowPrivate: true, readrate: 1, baseDir: path.join(media, 'ses-yavas') } });
  const sUrl = `http://127.0.0.1:${(await slow.listen(0, '127.0.0.1')).port}`;
  await slow.ready;
  try {
    const a = client(sUrl);
    const b = client(sUrl);
    await call(a, 'join', { roomId: 'sestest7', name: 'Ali', clientId: 'ses-ali-7' });
    await call(b, 'join', { roomId: 'sestest8', name: 'Banu', clientId: 'ses-banu-8' });
    const first = untilAudio(a, (x) => x.state === 'working');
    await call(a, 'source', { type: 'url', url: `${mediaUrl}/film-eac3.mkv` });
    const { audio: a1 } = await first;

    // Başka oda aynı filmi açıp sonra vazgeçerse, ilk odanın çevirisi devam eder
    const shared = untilAudio(b, (x) => x.state === 'working');
    await call(b, 'source', { type: 'url', url: `${mediaUrl}/film-eac3.mkv` });
    assert.equal((await shared).audio.key, a1.key);
    const bOk = untilAudio(b, (x) => x.state === 'ok');
    await call(b, 'source', { type: 'url', url: `${mediaUrl}/film-opus.mkv` });
    await bOk;
    assert.equal(slow.audioFixer.jobs.get(a1.key).state, 'working', 'hâlâ izlenen çeviri sürüyor');

    // Aynı oda başka bir (yine çevrilmesi gereken) video açınca: eskisi durur, yenisi hemen başlar
    const second = untilAudio(a, (x) => x.state !== 'probing');
    await call(a, 'source', { type: 'url', url: `${mediaUrl}/yonlendir` });
    const { audio: a2, seen } = await second;
    assert.notEqual(a2.key, a1.key);
    assert.equal(a2.state, 'working', `sırada beklememeli: ${seen.join(' → ')}`);
    assert.equal(slow.audioFixer.jobs.has(a1.key), false, 'izlenmeyen çeviri silindi');

    // Çevrilmesi gerekmeyen videoya geçince o da durur
    const third = untilAudio(a, (x) => x.state === 'ok');
    await call(a, 'source', { type: 'url', url: `${mediaUrl}/film-opus.mkv` });
    await third;
    assert.equal(slow.audioFixer.jobs.size, 0);
    a.disconnect();
    b.disconnect();
  } finally {
    await slow.close();
  }
});

test('durdurulan çeviri hemen yeniden başlatılınca klasörü silinmez', { skip: !hasFfmpeg && 'ffmpeg yok' }, async () => {
  const fixer = createAudioFixer({ ffmpegPath: FFMPEG, allowPrivate: true, baseDir: path.join(media, 'ses2'), readrate: 1 });
  try {
    const link = `${mediaUrl}/film-eac3.mkv`;
    const info = await fixer.probe(link);
    const first = fixer.ensureJob(link, info);
    for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(first.dir, `eski${i}`), 'x'); // silme uzun sürsün
    fixer.release(new Set());
    const second = fixer.ensureJob(link, info);
    fs.writeFileSync(path.join(second.dir, 'yeni'), 'x');
    await new Promise((r) => void setTimeout(r, 400));
    assert.ok(fs.existsSync(path.join(second.dir, 'yeni')), 'yeni çevirinin dosyaları duruyor');
    assert.equal(fs.readdirSync(second.dir).some((f) => f.startsWith('eski')), false);
    assert.equal(fs.readdirSync(path.join(media, 'ses2')).some((f) => f.includes('.sil-')), false, 'eski klasör temizlendi');
  } finally {
    fixer.shutdown();
  }
});

test('sesi zaten çalınabilen (Opus) link çevrilmez', { skip: !hasFfmpeg && 'ffmpeg yok' }, async () => {
  const a = client(url);
  await call(a, 'join', { roomId: 'sestest3', name: 'Ali', clientId: 'ses-ali-3' });
  const done = untilAudio(a, (x) => x.state !== 'probing');
  await call(a, 'source', { type: 'url', url: `${mediaUrl}/film-opus.mkv` });
  const { audio } = await done;
  assert.equal(audio.state, 'ok');
  assert.equal(audio.codec, 'opus');
});

test('özel ağ adresine giden link sunucuda açılmaz', { skip: !hasFfmpeg && 'ffmpeg yok' }, async () => {
  const strict = createApp({ audioFix: { ffmpegPath: FFMPEG, baseDir: path.join(media, 'ses-strict') } });
  const sUrl = `http://127.0.0.1:${(await strict.listen(0, '127.0.0.1')).port}`;
  await strict.ready;
  const a = client(sUrl);
  await call(a, 'join', { roomId: 'sestest4', name: 'Ali', clientId: 'ses-ali-4' });
  const done = untilAudio(a, (x) => x.state !== 'probing');
  const msg = new Promise((r) => a.on('chat', (m) => m.system && /kontrol edemedi/.test(m.text) && r(m.text)));
  await call(a, 'source', { type: 'url', url: `${mediaUrl}/film-eac3.mkv` });
  const { audio } = await done;
  assert.equal(audio.state, 'failed');
  assert.match(audio.error, /özel bir ağ adresine/);
  assert.equal(strict.audioFixer.jobs.size, 0);
  assert.match(await msg, /sesini kontrol edemedi: Bu link özel bir ağ adresine/, 'sebep sohbete yazılır');
  const h = await (await fetch(`${sUrl}/healthz`)).json();
  assert.equal(h.audioFix.lastCheck.result, 'kontrol edilemedi');
  assert.doesNotMatch(JSON.stringify(h), /localhost:\d+\/film/, 'healthz link içermez');
  a.disconnect();
  await strict.close();
});

test('ffmpeg yoksa ses düzeltici kapalıdır, uygulama normal çalışır', async () => {
  const off = createApp({ audioFix: { ffmpegPath: '/yok/boyle/bir/ffmpeg', baseDir: path.join(os.tmpdir(), 'wp-ses-yok') } });
  const oUrl = `http://127.0.0.1:${(await off.listen(0, '127.0.0.1')).port}`;
  assert.equal(await off.ready, false);
  const a = client(oUrl);
  await call(a, 'join', { roomId: 'sestest5', name: 'Ali', clientId: 'ses-ali-5' });
  let got = false;
  a.on('audiofix', () => (got = true));
  assert.equal((await call(a, 'source', { type: 'url', url: 'https://example.com/film.mkv' })).ok, true);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(got, false);
  assert.equal((await (await fetch(`${oUrl}/healthz`)).json()).audioFix.enabled, false);
  a.disconnect();
  await off.close();
});
