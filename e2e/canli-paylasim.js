'use strict';
// Canlı paylaşım tarayıcı testi: Ali (Chrome) dosyasını canlı paylaşır, Banu (Chrome) ve Cem (Firefox) dosyasız izler.
const path = require('node:path');
const { spawn } = require('node:child_process');
const { REPO, PORT, APP, MEDIA_DIR } = require('./lib');
const { chromium } = require('playwright');
const FILM = path.join(MEDIA_DIR, 'uzun.webm');
const SRT = path.join(MEDIA_DIR, 'replikler-uzun.srt');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (c, l, x = '') => {
  console.log(`${c ? 'PASS' : 'FAIL'}  ${l}${x !== '' ? `  (${x})` : ''}`);
  if (!c) failures++;
};
// İsteğe bağlı Firefox izleyicisi: FIREFOX=/yol/firefox PUPPETEER=/yol/puppeteer-core
const USE_FF = Boolean(process.env.FIREFOX && process.env.PUPPETEER);

function startApp() {
  const env = { ...process.env, PORT: String(PORT), RTC_STUN: '0' };
  delete env.OPENSUBTITLES_API_KEY;
  const p = spawn('node', ['server.js'], { cwd: REPO, env, stdio: ['ignore', 'ignore', 'pipe'] });
  p.stderr.on('data', (d) => process.stderr.write(`[sunucu] ${d}`));
  return p;
}

// İzleyicinin durumu
const viewerProbe = () => {
  const s = window.__wp.state;
  const p = s.player;
  const v = p && p.video;
  return {
    kind: p && p.kind,
    role: s.liveRole,
    linked: Boolean(p && p.linked),
    ready: Boolean(p && p.ready),
    w: v ? v.videoWidth : 0,
    h: v ? v.videoHeight : 0,
    paused: v ? v.paused : null,
    audioTracks: p && p.stream ? p.stream.getAudioTracks().length : null,
    frames: v && v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality().totalVideoFrames : null,
    notice: document.querySelector('#liveNotice').hidden ? '' : document.querySelector('#liveNoticeText').textContent,
    info: document.querySelector('#liveInfo').textContent,
    sub: p && p.subEl ? p.subEl.textContent : '',
    latency: p && p.latency,
    controls: !document.querySelector('#controls').hidden,
    time: document.querySelector('#cTime').textContent,
    status: s.statusSent && s.statusSent.status,
  };
};
const sharerProbe = () => {
  const s = window.__wp.state;
  const p = s.player;
  return {
    role: s.liveRole,
    kind: p && p.kind,
    t: p && p.video ? p.video.currentTime : null,
    paused: p && p.video ? p.video.paused : null,
    viewers: s.broadcaster ? s.broadcaster.viewerCount : null,
    info: document.querySelector('#liveInfo').textContent,
    prompt: !document.querySelector('#livePrompt').hidden,
    expected: window.__wp.expectedTime(),
  };
};

// Gelen görüntünün değişip değişmediği: iki an arasındaki piksel farkı
const frameHash = async () => {
  const v = window.__wp.state.player.video;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 36;
  const g = c.getContext('2d');
  g.drawImage(v, 0, 0, 64, 36);
  const d = g.getImageData(0, 0, 64, 36).data;
  let sum = 0;
  for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] * 3 + d[i + 2] * 7;
  return sum;
};

// Gelen sesin seviyesi (WebAudio ile akıştan)
const soundLevel = async () => {
  const p = window.__wp.state.player;
  const ctx = new AudioContext();
  await ctx.resume();
  const an = ctx.createAnalyser();
  an.fftSize = 2048;
  ctx.createMediaStreamSource(p.stream).connect(an);
  const buf = new Float32Array(an.fftSize);
  let max = 0;
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 100));
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const x of buf) sum += x * x;
    max = Math.max(max, Math.sqrt(sum / buf.length));
  }
  ctx.close();
  return max;
};

(async () => {
  let app = startApp();
  await sleep(1200);
  const cr = await chromium.launch({
    args: ['--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  let ff = null;
  let C = null;
  const errors = [];
  const consoleErr = [];
  const crPage = async (n, ctx) => {
    const c = ctx || (await cr.newContext({ viewport: { width: 1280, height: 760 } }));
    const p = await c.newPage();
    p.on('pageerror', (e) => errors.push(`${n}: ${e.message}`));
    p.on('console', (m) => m.type() === 'error' && consoleErr.push(`${n}: ${m.text()}`));
    return p;
  };
  const joinCr = async (p, n, room) => {
    await p.goto(`${APP}/r/${room}`);
    await p.fill('#nameInput', n);
    await p.click('#joinBtn');
    await p.waitForFunction(() => window.__wp.state.me, null, { polling: 100 });
  };
  const wf = (p, fn, arg, timeout = 20000) =>
    p === C ? C.waitForFunction(fn, { polling: 100, timeout }, arg) : p.waitForFunction(fn, arg, { polling: 100, timeout });
  const ev = (p, fn, arg) => p.evaluate(fn, arg);

  try {
    const ROOM = 'canlitest';
    const A = await crPage('Ali');
    const B = await crPage('Banu');
    await joinCr(A, 'Ali', ROOM);
    await joinCr(B, 'Banu', ROOM);
    if (USE_FF) {
      ff = await require(process.env.PUPPETEER).launch({
        browser: 'firefox',
        executablePath: process.env.FIREFOX,
        headless: true,
        extraPrefsFirefox: {
          'media.autoplay.default': 0,
          'media.autoplay.blocking_policy': 0,
          'media.peerconnection.ice.obfuscate_host_addresses': false,
        },
      });
      C = (await ff.pages())[0];
      await C.setViewport({ width: 1280, height: 760 });
        C.on('pageerror', (e) => !/can.t establish a connection to the server/.test(e.message) && errors.push(`Cem: ${e.message}`));
      await C.goto(`${APP}/r/${ROOM}`);
      await C.type('#nameInput', 'Cem');
      await C.click('#joinBtn');
      await C.waitForFunction(() => window.__wp.state.me, { polling: 100 });
    }
    const viewers = USE_FF ? [B, C] : [B];

    check(await A.isVisible('#liveBtn'), '"📡 Canlı paylaş" düğmesi görünüyor');
    // ---- 1) Ali dosyayı canlı paylaşır
    await A.setInputFiles('#liveInput', FILM);
    await wf(A, () => window.__wp.state.broadcaster && window.__wp.state.liveRole === 'sharer');
    check(true, 'Ali yayıncı oldu, yayın başladı');
    const t0 = Date.now();
    for (const V of viewers) {
      await wf(V, () => {
        const p = window.__wp.state.player;
        return p && p.kind === 'live' && p.linked && p.ready && p.video.videoWidth > 0;
      });
    }
    check(true, `izleyiciler dosya seçmeden görüntüyü aldı (video durmuşken de ilk kare geldi)`, `${Date.now() - t0} ms`);
    // İşlemci doluyken WebRTC görüntüyü kısa süre küçültür (oran korunur); tam boyuta çıkmasını bekle
    await wf(B, () => window.__wp.state.player.video.videoWidth === 480).catch(() => {});
    let b = await ev(B, viewerProbe);
    check(b.w === 480 && b.h === 270, 'Banu: görüntü boyutu doğru', `${b.w}x${b.h}`);
    check(b.audioTracks === 1, 'Banu: ses parçası geldi', b.audioTracks);
    check(b.controls, 'Banu: oynatıcı kontrolleri görünüyor');
    check(/10:00/.test(b.time), 'Banu: toplam süre biliniyor (10:00)', b.time);
    const usersB = await B.textContent('#userList');
    check(/📡 yayıncı/.test(usersB), 'izleyenler listesinde Ali "📡 yayıncı" olarak görünüyor');
    let a = await ev(A, sharerProbe);
    check(a.viewers === viewers.length, `Ali: ${viewers.length} izleyici bağlı`, a.info);
    const chatB = await B.textContent('#messages');
    check(/Ali canlı paylaşım başlattı: uzun\.webm/.test(chatB), 'sohbette "canlı paylaşım başlattı" mesajı');

    // ---- 2) Oynat: görüntü ilerliyor, ses geliyor
    await A.click('#cPlay');
    await sleep(2500);
    const h1 = await ev(B, frameHash);
    const f1 = (await ev(B, viewerProbe)).frames;
    await sleep(1500);
    const h2 = await ev(B, frameHash);
    b = await ev(B, viewerProbe);
    check(h1 !== h2 && b.frames > f1, 'Banu: oynatınca görüntü akıyor', `kare ${f1} → ${b.frames}`);
    const level = await ev(B, soundLevel);
    check(level > 0.01, 'Banu: ses geliyor (akıştaki ses seviyesi)', level.toFixed(3));
    if (USE_FF) {
      const c1 = await ev(C, frameHash);
      await sleep(1500);
      const c2 = await ev(C, frameHash);
      const cp = await ev(C, viewerProbe);
      const painted = await ev(C, () => window.__wp.state.player.video.mozPaintedFrames);
      check(c1 !== c2 && cp.w === 480, 'Cem (Firefox): görüntü akıyor', `boyut ${cp.w}x${cp.h}, çizilen kare ${painted}`);
      check(cp.audioTracks === 1, 'Cem (Firefox): ses parçası geldi', cp.audioTracks);
    }

    // Yayıncı sesini kapatınca izleyicilere giden ses kesilmemeli
    await A.click('#cMute');
    await sleep(800);
    const levelMuted = await ev(B, soundLevel);
    check(levelMuted > 0.01, 'Ali kendi sesini kapatınca Banu hâlâ duyuyor', levelMuted.toFixed(3));
    await A.click('#cMute');

    // ---- 3) İzleyici kontrolü: durdur / ileri sar → yayıncının oynatıcısı uygular
    await B.click('#playerHost'); // videoya tıklayınca durdur
    await wf(A, () => window.__wp.state.player.video.paused, null, 5000);
    check(true, 'Banu durdurunca Ali\'nin videosu durdu');
    a = await ev(A, sharerProbe);
    const before = a.t;
    await B.click('#cFwd');
    await wf(A, (t) => Math.abs(window.__wp.state.player.video.currentTime - (t + 10)) < 1, before, 5000);
    check(true, 'Banu 10 sn ileri sarınca Ali\'nin videosu da sarıldı');
    // Durmuşken sarınca yeni kare izleyiciye gelir
    await sleep(800);
    const hp1 = await ev(B, frameHash);
    await B.click('#cFwd');
    await sleep(1200);
    const hp2 = await ev(B, frameHash);
    check(hp1 !== hp2, 'durmuşken sarma: izleyici yeni kareyi görüyor');
    await B.click('#cPlay');
    await wf(A, () => !window.__wp.state.player.video.paused, null, 5000);
    check(true, 'Banu oynatınca Ali\'nin videosu devam etti');

    // Zaman çubuğu: tıklanan yere gider
    const box = await B.locator('#seekBar').boundingBox();
    await B.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await B.mouse.down();
    await B.mouse.up();
    await wf(A, () => Math.abs(window.__wp.state.player.video.currentTime - 300) < 3, null, 5000);
    check(true, 'Banu zaman çubuğunun ortasına tıklayınca Ali 5:00\'a atladı');

    // ---- 4) Altyazı: izleyicide yayın gecikmesi hesaba katılarak çizilir
    await A.setInputFiles('#subInput', SRT);
    await wf(B, () => /Replik/.test(window.__wp.state.player.subEl.textContent), null, 12000);
    b = await ev(B, viewerProbe);
    a = await ev(A, sharerProbe);
    check(/Replik \d+/.test(b.sub), 'Banu: altyazı görünüyor', `${b.sub} @ ${a.t.toFixed(1)} sn`);
    // replikler: her 10 sn'de bir, 4 sn ekranda → şu anki satırın numarası
    const expectN = Math.floor(a.t / 10);
    check(b.sub.includes(`Replik ${expectN}`) || b.sub.includes(`Replik ${expectN - 1}`) || !b.sub, 'Banu: doğru satır', b.sub);
    await sleep(3500);
    b = await ev(B, viewerProbe);
    check(b.latency > 0.03 && b.latency < 1, 'Banu: yayın gecikmesi ölçüldü', `${(b.latency * 1000).toFixed(0)} ms · ${b.info}`);

    // ---- 5) Ali sayfayı yeniler: dosyayı tekrar seçince yayın devam eder
    await A.reload();
    await A.click('#joinBtn'); // yenilenen sayfa önce "Katıl" ekranını gösterir (ad kayıtlı)
    await wf(A, () => window.__wp.state.me && !document.querySelector('#livePrompt').hidden);
    check(true, 'Ali sayfayı yenileyince "dosyayı tekrar seç" ekranı çıktı');
    await wf(B, () => !document.querySelector('#liveNotice').hidden || !window.__wp.state.player.linked, null, 15000).catch(() => {});
    await A.setInputFiles('#liveJoinInput', FILM);
    await wf(A, () => window.__wp.state.broadcaster && window.__wp.state.broadcaster.viewerCount >= 1, null, 25000);
    for (const V of viewers) {
      await wf(V, () => window.__wp.state.player.linked && document.querySelector('#liveNotice').hidden, null, 25000);
    }
    const r1 = await ev(B, frameHash);
    await sleep(1500);
    const r2 = await ev(B, frameHash);
    check(r1 !== r2, 'yayın yeniden bağlandı, görüntü akıyor');
    a = await ev(A, sharerProbe);
    check(Math.abs(a.t - a.expected) < 1.5, 'Ali kaldığı yerden (odanın saatine göre) devam ediyor', `${a.t.toFixed(1)} / ${a.expected.toFixed(1)}`);

    // ---- 6) Sunucu yeniden başlar: yayın kopmaz, Ali yayıncı olarak tanınır
    const oldA = await ev(A, () => window.__wp.state.me.id);
    app.kill('SIGTERM');
    await sleep(500);
    app = startApp();
    await wf(
      A,
      (old) => {
        const s = window.__wp.state;
        return s.me && s.me.id !== old && s.liveRole === 'sharer' && s.sharerId === s.me.id;
      },
      oldA,
      25000
    );
    await wf(B, (old) => window.__wp.state.sharerId && window.__wp.state.sharerId !== old, oldA, 25000);
    const s1 = await ev(B, frameHash);
    await sleep(1500);
    const s2 = await ev(B, frameHash);
    b = await ev(B, viewerProbe);
    check(s1 !== s2 && b.linked, 'sunucu yeniden başladı: yayın kesilmedi, Ali yeniden yayıncı', b.info);

    // ---- 7) Ali ayrılır: izleyiciler bilgilendirilir, oda durur; Banu (dosyası var) yayını devralır
    await A.close();
    await wf(B, () => /odada değil/.test(document.querySelector('#liveNoticeText').textContent) && !document.querySelector('#liveNotice').hidden, null, 15000);
    check(true, 'Ali ayrılınca Banu "paylaşan kişi odada değil" uyarısını görüyor');
    await wf(B, () => window.__wp.state.pb && !window.__wp.state.pb.playing, null, 15000);
    check(true, 'yayıncı dönmeyince oda durduruldu');
    check(await B.isVisible('#liveTakeBtn'), '"Dosya bende, ben paylaşayım" düğmesi görünüyor');
    await B.setInputFiles('#liveTakeInput', FILM);
    await wf(B, () => window.__wp.state.liveRole === 'sharer' && window.__wp.state.broadcaster, null, 15000);
    check(true, 'Banu yayını devraldı');
    if (USE_FF) {
      await wf(C, () => window.__wp.state.player.linked && window.__wp.state.player.video.videoWidth > 0, null, 25000);
      check(true, 'Cem (Firefox) yeni yayıncıya (Banu) bağlandı');
    }

    // ---- 8) Başka video açılınca canlı paylaşım biter
    await B.fill('#sourceInput', 'https://example.com/film.mp4');
    await B.click('#sourceForm button[type=submit]');
    await wf(B, () => window.__wp.state.source.type === 'url' && !window.__wp.state.broadcaster && !window.__wp.state.liveRole);
    if (USE_FF) await wf(C, () => window.__wp.state.source.type === 'url' && !window.__wp.state.receiver);
    check(true, 'başka video açılınca yayın ve bağlantılar kapandı');
  } catch (err) {
    check(false, 'beklenmeyen hata', err.message.split('\n')[0]);
  } finally {
    check(errors.length === 0, 'sayfalarda JS hatası yok', errors.join(' | '));
    if (consoleErr.length) console.log('INFO  konsol hataları:', consoleErr.slice(0, 5).join(' | '));
    await cr.close();
    if (ff) await ff.close();
    app.kill('SIGTERM');
    console.log(failures ? `\n${failures} HATA` : '\nTÜMÜ GEÇTİ');
    process.exit(failures ? 1 : 0);
  }
})();
