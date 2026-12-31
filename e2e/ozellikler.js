'use strict';
// Yeni özelliklerin tarayıcı testi: izleyen durumu, yavaş olanı bekle (gerçek ağ kısıtlamasıyla),
// ses uyarısı, kaldığın yerden devam, sunucu yeniden başlayınca geri yükleme, ayarlar ve kısayollar.
const path = require('node:path');
const { spawn } = require('node:child_process');
const { REPO, PORT, MEDIA_PORT, APP, MEDIA, MEDIA_DIR } = require('./lib');
const { chromium } = require('playwright');
const express = require('express');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (c, l, x = '') => {
  console.log(`${c ? 'PASS' : 'FAIL'}  ${l}${x !== '' ? `  (${x})` : ''}`);
  if (!c) failures++;
};
const W = { polling: 100, timeout: 15000 };

function startApp() {
  const env = { ...process.env, PORT: String(PORT) };
  delete env.OPENSUBTITLES_API_KEY;
  return spawn('node', ['server.js'], { cwd: REPO, env, stdio: 'ignore' });
}

(async () => {
  const m = express();
  m.use(express.static(MEDIA_DIR));
  const ms = m.listen(MEDIA_PORT);
  let app = startApp();
  await sleep(800);
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const mk = async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 760 } });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => {
      console.log('PAGEERROR', e.message);
      failures++;
    });
    return p;
  };
  const join = async (p, name, room) => {
    await p.goto(`${APP}/r/${room}`);
    await p.fill('#nameInput', name);
    await p.click('#joinBtn');
    await p.waitForFunction(() => window.__wp.state.me, null, W);
  };
  const open = async (p, url) => {
    await p.fill('#sourceInput', url);
    await p.click('#sourceForm button[type=submit]');
  };
  const vt = (p) =>
    p.evaluate(() => {
      const v = document.querySelector('#playerHost video');
      return v ? { t: v.currentTime, paused: v.paused, vol: v.volume } : null;
    });
  const statusOf = (p, name) =>
    p.evaluate((n) => {
      const li = [...document.querySelectorAll('#userList li')].find((x) => x.querySelector('.uname').textContent.startsWith(n));
      return li ? li.querySelector('.ustatus').textContent : null;
    }, name);
  const ready = (p) => p.waitForFunction(() => window.__wp.state.player && window.__wp.state.player.ready, null, W);

  try {
    // ------------------------------------------------ 1) izleyen durumu
    const A = await mk();
    const B = await mk();
    await join(A, 'Ali', 'yenilik');
    await join(B, 'Banu', 'yenilik');
    await open(A, `${MEDIA}/film.webm`);
    await Promise.all([ready(A), ready(B)]);
    await A.waitForFunction(() => document.querySelector('#userList').textContent.includes('✓ hazır'), null, W);
    check((await statusOf(A, 'Banu')).includes('✓ hazır'), 'Ali, Banu\'yu "✓ hazır" görüyor', await statusOf(A, 'Banu'));

    // ------------------------------------------------ 2) kişisel ses seviyesi + altyazı boyutu
    await B.evaluate(() => (document.querySelector('#playerHost video').volume = 0.3));
    await B.click('#settingsBtn');
    await B.selectOption('#subSize', 'xl');
    check(await B.evaluate(() => document.querySelector('#playerWrap').classList.contains('sub-xl')), 'altyazı boyutu "Çok büyük" uygulandı');
    check(await B.isHidden('#waitWrap'), 'oda sahibi olmayan Banu "yavaş olanı bekle" ayarını görmüyor');
    await B.click('#settingsCloseBtn');
    await A.click('#settingsBtn');
    check(await A.isVisible('#waitWrap') && (await A.isChecked('#waitToggle')), 'oda sahibi ayarı görüyor, varsayılan açık');
    await A.click('#settingsCloseBtn');

    // ------------------------------------------------ 3) klavye kısayolları
    await A.click('#roomCode'); // odak sayfada, giriş kutusunda değil
    await A.keyboard.press('k');
    await B.waitForFunction(() => !document.querySelector('#playerHost video').paused, null, W);
    check(true, 'K tuşu herkes için oynattı');
    await sleep(1500);
    const before = (await vt(B)).t;
    await A.keyboard.press('ArrowRight');
    await B.waitForFunction((b) => document.querySelector('#playerHost video').currentTime > b + 8, before, W);
    check(true, '→ tuşu herkesi 10 sn ileri aldı', `${before.toFixed(1)} → ${(await vt(B)).t.toFixed(1)}`);
    await A.keyboard.press(' ');
    await B.waitForFunction(() => document.querySelector('#playerHost video').paused, null, W);
    check(true, 'Boşluk herkes için durdurdu');

    // ------------------------------------------------ 4) ses uyarısı (sessiz video) + yeni oynatıcıda ses seviyesi
    await open(A, `${MEDIA}/sessiz.webm`);
    await Promise.all([ready(A), ready(B)]);
    check(Math.abs((await vt(B)).vol - 0.3) < 0.01, 'Banu\'nun ses seviyesi yeni videoda da 0.3', (await vt(B)).vol);
    await A.evaluate(() => document.querySelector('#playerHost video').play());
    await A.waitForSelector('#audioWarn:not([hidden])', { timeout: 10000 });
    check(true, 'sesi olmayan videoda Ali\'ye "ses çalınamıyor" uyarısı çıktı');
    await B.waitForFunction(() => document.querySelector('#userList').textContent.includes('🔇'), null, W);
    check(true, 'Banu, listede Ali\'nin yanında 🔇 görüyor', await statusOf(B, 'Ali'));
    await A.evaluate(() => document.querySelector('#playerHost video').pause());

    // AC3 sesli MKV: Chromium ne yapıyor? (bilgi amaçlı)
    await open(A, `${MEDIA}/ac3-sesli.mkv`);
    await sleep(3000);
    const ac3 = await A.evaluate(() => ({
      error: window.__wp.state.playerError,
      warn: !document.querySelector('#audioWarn').hidden,
      ready: Boolean(window.__wp.state.player && window.__wp.state.player.ready),
    }));
    if (ac3.ready && !ac3.error) {
      await A.evaluate(() => document.querySelector('#playerHost video').play());
      await sleep(5000);
      ac3.warn = await A.evaluate(() => !document.querySelector('#audioWarn').hidden);
    }
    console.log('INFO  AC3 sesli MKV (Chromium):', JSON.stringify(ac3));
    check(Boolean(ac3.error) || ac3.warn, 'AC3 sesli MKV: ya açık bir hata ya da ses uyarısı gösteriliyor');

    // sesli videoda uyarı yok
    await open(A, `${MEDIA}/film.webm`);
    await Promise.all([ready(A), ready(B)]);
    check(await A.isHidden('#audioWarn'), 'yeni video açılınca uyarı kalktı');

    // ------------------------------------------------ 5) kaldığın yerden devam
    await A.evaluate(() => {
      const v = document.querySelector('#playerHost video');
      v.currentTime = 65;
      v.play();
    });
    await sleep(6500); // konum 5 sn'de bir kaydedilir
    check(await A.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('wp:pos:url:') && k.includes('film.webm'))), 'izleme konumu kaydedildi');
    check(await B.evaluate(() => Object.keys(localStorage).some((k) => k.includes('film.webm'))), 'Banu tarafında da kaydedildi');
    await open(A, `${MEDIA}/sessiz.webm`);
    await ready(A);
    await open(A, `${MEDIA}/film.webm`);
    await ready(A);
    await A.waitForSelector('#toasts .toast.action', { timeout: 5000 });
    check((await A.textContent('#toasts .toast.action')).includes('Kaldığın yer: 1:'), 'Ali\'ye "kaldığın yerden devam" önerildi', await A.textContent('#toasts .toast.action'));
    await A.click('#toasts .toast.action button');
    await B.waitForFunction(() => document.querySelector('#playerHost video').currentTime > 60, null, W);
    check(true, 'tıklayınca herkes kaldığı yere (~1:10) atladı', (await vt(B)).t.toFixed(1));

    // ------------------------------------------------ 6) yavaş olanı bekle (gerçek ağ kısıtlaması)
    const C = await mk();
    const cdp = await C.context().newCDPSession(C);
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 50, downloadThroughput: 12 * 1024, uploadThroughput: -1 });
    await join(C, 'Cem', 'yenilik');
    await A.evaluate(() => document.querySelector('#playerHost video').play());
    await A.waitForFunction(() => window.__wp.state.users.some((u) => u.name === 'Cem' && (u.status === 'buffering' || u.status === 'loading')), null, W);
    check(true, 'Cem\'in yavaş bağlantısı listede görünüyor', await statusOf(A, 'Cem'));
    await A.waitForFunction(() => document.querySelector('#toasts').textContent.includes('bekleniyor'), null, { polling: 100, timeout: 25000 });
    check(true, 'oda Cem için otomatik durdu ("Cem yükleniyor, bekleniyor…")');
    check((await vt(A)).paused && (await vt(B)).paused, 'Ali ve Banu\'nun videosu durdu');
    // kısıtlamayı kaldır -> Cem yüklenir -> otomatik devam
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await A.waitForFunction(() => document.querySelector('#toasts').textContent.includes('devam'), null, { polling: 100, timeout: 25000 });
    await sleep(2500);
    const [a6, b6, c6] = await Promise.all([vt(A), vt(B), vt(C)]);
    check(!a6.paused && !b6.paused && !c6.paused, 'Cem yüklenince herkes kaldığı yerden devam etti');
    check(Math.abs(a6.t - c6.t) < 0.5 && Math.abs(a6.t - b6.t) < 0.5, 'üçü senkron', `A=${a6.t.toFixed(2)} B=${b6.t.toFixed(2)} C=${c6.t.toFixed(2)}`);
    await C.close();

    // ------------------------------------------------ 7) sunucu yeniden başlarsa oda geri yüklenir
    await A.setInputFiles('#subInput', path.join(MEDIA_DIR, 'replikler.srt'));
    await B.waitForFunction(() => window.__wp.state.player?.subCues?.length > 0, null, W);
    await A.click('#subSyncBtn');
    await A.click('#syncDialog [data-nudge="5"]');
    await A.click('#syncCloseBtn');
    await B.waitForFunction(() => window.__wp.state.subtitle?.sync?.offset === 5, null, W);
    await B.evaluate(() => (window.__marker = document.querySelector('#playerHost video')));
    const sourceId = await B.evaluate(() => window.__wp.state.source.id);
    app.kill();
    await sleep(1500);
    check(await B.evaluate(() => !window.__wp.socket.connected), 'sunucu kapandı, bağlantı koptu');
    const tDuring = (await vt(B)).t;
    await sleep(2000);
    check((await vt(B)).t > tDuring + 1, 'sunucu yokken video oynamaya devam etti');
    app = startApp();
    await B.waitForFunction(() => window.__wp.socket.connected && window.__wp.state.me, null, { polling: 200, timeout: 30000 });
    await A.waitForFunction(() => window.__wp.socket.connected, null, { polling: 200, timeout: 30000 });
    await sleep(2500);
    const after = await B.evaluate(() => ({
      sameVideo: document.querySelector('#playerHost video') === window.__marker,
      sourceId: window.__wp.state.source && window.__wp.state.source.id,
      playing: window.__wp.state.pb && window.__wp.state.pb.playing,
      offset: window.__wp.state.subtitle && window.__wp.state.subtitle.sync.offset,
      cues: (window.__wp.state.player.subCues || []).length,
    }));
    check(after.sourceId === sourceId, 'oda aynı videoyla geri yüklendi');
    check(after.sameVideo, 'oynatıcı yeniden yüklenmedi (kesintisiz)');
    check(after.playing, 'oynamaya devam ediyor');
    check(after.offset === 5 && after.cues > 0, 'altyazı ve zamanlaması (+5 sn) korundu', JSON.stringify(after));
    const [a7, b7] = await Promise.all([vt(A), vt(B)]);
    check(Math.abs(a7.t - b7.t) < 0.5 && !a7.paused, 'geri yüklemeden sonra senkron', `A=${a7.t.toFixed(2)} B=${b7.t.toFixed(2)}`);
    const notes = (await A.textContent('#toasts')) + (await B.textContent('#toasts')) + (await A.textContent('#messages'));
    check(notes.includes('geri yüklendi'), '"oda geri yüklendi" bildirimi gösterildi');

    // ------------------------------------------------ 8) ayarlar sayfa yenilemesinde korunur
    await B.reload();
    check(await B.evaluate(() => document.querySelector('#playerWrap').classList.contains('sub-xl')), 'altyazı boyutu sayfa yenilense de korunuyor');
  } finally {
    await browser.close();
    app.kill();
    ms.close();
  }
  console.log(failures ? `\n${failures} HATA` : '\nTÜM KONTROLLER GEÇTİ');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
