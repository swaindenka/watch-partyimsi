'use strict';
// iPhone testi (Chromium'da iPhone taklidi): yerel tam ekranda altyazı, YouTube tam ekran düğmesi, ses kaydırıcısı.
const path = require('node:path');
const { spawn } = require('node:child_process');
const { REPO, PORT, MEDIA_PORT, APP, MEDIA, MEDIA_DIR } = require('./lib');
const { chromium, devices } = require('playwright');
const express = require('express');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (c, l, x = '') => {
  console.log(`${c ? 'PASS' : 'FAIL'}  ${l}${x !== '' ? `  (${x})` : ''}`);
  if (!c) failures++;
};
const W = { polling: 100, timeout: 10000 };

// YouTube'a bu ortamdan erişilemiyor: API'yi taklit edip oynatıcıya verilen ayarları kaydediyoruz
function fakeYouTube() {
  window.YT = {
    Player: function (el, opts) {
      window.__ytOpts = opts;
      setTimeout(() => opts.events.onReady(), 0);
      return {
        getCurrentTime: () => 0,
        getDuration: () => 100,
        playVideo() {},
        pauseVideo() {},
        seekTo() {},
        destroy() {},
        isMuted: () => false,
        mute() {},
        unMute() {},
      };
    },
  };
}
// iPhone Safari gibi: sayfa bölümü tam ekran olamaz, sadece video kendi (yerel) tam ekranına geçebilir
function fakeIphoneFullscreen() {
  Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false, configurable: true });
  Object.defineProperty(Document.prototype, 'webkitFullscreenEnabled', { get: () => false, configurable: true });
  Element.prototype.requestFullscreen = undefined;
  Element.prototype.webkitRequestFullscreen = undefined;
  HTMLVideoElement.prototype.webkitEnterFullscreen = function () {
    window.__nativeFs = (window.__nativeFs || 0) + 1;
    this.dispatchEvent(new Event('webkitbeginfullscreen'));
  };
}

(async () => {
  const m = express();
  m.use(express.static(MEDIA_DIR));
  const ms = m.listen(MEDIA_PORT);
  const env = { ...process.env, PORT: String(PORT) };
  delete env.OPENSUBTITLES_API_KEY;
  const app = spawn('node', ['server.js'], { cwd: REPO, env, stdio: 'ignore' });
  await sleep(800);
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const errors = [];
  const mk = async (opts, iphone) => {
    const ctx = await browser.newContext(opts);
    await ctx.addInitScript(fakeYouTube);
    if (iphone) await ctx.addInitScript(fakeIphoneFullscreen);
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    return p;
  };
  const join = async (p, n) => {
    await p.goto(`${APP}/r/iphone`);
    await p.fill('#nameInput', n);
    await p.click('#joinBtn');
    await p.waitForFunction(() => window.__wp.state.me, null, W);
  };
  const track = (p) =>
    p.evaluate(() => {
      const v = document.querySelector('#playerHost video');
      const t = v && v.textTracks[0];
      if (!t) return { n: v ? v.textTracks.length : -1 };
      const prev = t.mode;
      if (t.mode === 'disabled') t.mode = 'hidden';
      const cues = Array.from(t.cues || []);
      const r3 = cues.find((c) => c.text === 'Replik 3');
      return { n: v.textTracks.length, mode: prev, cues: cues.length, r3: r3 ? Math.round(r3.startTime * 100) / 100 : null, first: cues[0] && cues[0].text };
    });
  const fire = (p, ev) => p.evaluate((e) => document.querySelector('#playerHost video').dispatchEvent(new Event(e)), ev);

  try {
    const A = await mk({ viewport: { width: 1280, height: 760 } }, false);
    const B = await mk({ viewport: { width: 1280, height: 760 } }, false);
    await join(A, 'Ali');
    await join(B, 'Banu');
    await A.fill('#sourceInput', `${MEDIA}/film.webm`);
    await A.click('#sourceForm button[type=submit]');
    await B.waitForFunction(() => window.__wp.state.player && window.__wp.state.player.ready, null, W);
    await A.setInputFiles('#subInput', path.join(MEDIA_DIR, 'replikler.srt'));
    await B.waitForFunction(() => window.__wp.state.player.subCues && window.__wp.state.player.subCues.length === 12, null, W);

    // ------------------------------------------------ yerel altyazı kopyası
    let t = await track(B);
    check(t.n === 1 && t.cues === 12 && t.r3 === 30, 'altyazının tarayıcı kopyası hazır (12 satır, Replik 3 → 0:30)', JSON.stringify(t));
    check(t.mode === 'hidden', 'normal görünümde tarayıcı kopyası gizli (ekranda sadece bizim katmanımız)', t.mode);
    await fire(B, 'webkitbeginfullscreen');
    check((await track(B)).mode === 'showing', 'iPhone tam ekranına geçince tarayıcı altyazısı açılıyor');
    await B.click('#subToggleBtn');
    check((await track(B)).mode === 'hidden', 'altyazıyı gizlerse tam ekranda da gizleniyor');
    await B.click('#subToggleBtn');
    check((await track(B)).mode === 'showing', 'tekrar gösterince tam ekranda geri geliyor');
    // zamanlama tam ekrandayken de uygulanıyor
    await A.click('#subSyncBtn');
    await A.click('#syncDialog [data-nudge="5"]');
    await A.click('#syncCloseBtn');
    await B.waitForFunction(() => {
      const c = Array.from(document.querySelector('#playerHost video').textTracks[0].cues).find((x) => x.text === 'Replik 3');
      return c && Math.abs(c.startTime - 35) < 0.01;
    }, null, W);
    check((await track(B)).mode === 'showing', '⏱ Zamanlama +5 sn tam ekrandaki altyazıya da uygulandı ve açık kaldı');
    await fire(B, 'webkitendfullscreen');
    check((await track(B)).mode === 'hidden', 'tam ekrandan çıkınca tarayıcı kopyası tekrar gizli (çift altyazı yok)');
    await fire(B, 'enterpictureinpicture');
    check((await track(B)).mode === 'showing', 'resim-içinde-resim modunda da altyazı gösteriliyor');
    await fire(B, 'leavepictureinpicture');
    check((await track(B)).mode === 'hidden', 'resim-içinde-resimden çıkınca gizli');
    // {\an8} gibi etiketler tarayıcı kopyasında görünmesin
    await A.setInputFiles('#subInput', path.join(MEDIA_DIR, 'etiketli.srt'));
    await B.waitForFunction(() => window.__wp.state.player.subCues && window.__wp.state.player.subCues.length === 1, null, W);
    t = await track(B);
    check(
      t.cues === 1 && !t.first.includes('an8') && t.first.startsWith('<i>italik</i>') && !/<font|<script/i.test(t.first),
      'tarayıcı kopyasında {\\an8}, <font>, <script> temizlendi; <i> korundu',
      t.first.replace(/\n/g, ' / ')
    );
    await A.setInputFiles('#subInput', path.join(MEDIA_DIR, 'replikler.srt'));
    await B.waitForFunction(() => window.__wp.state.player.subCues && window.__wp.state.player.subCues.length === 12, null, W);

    // ------------------------------------------------ iPhone taklidi
    const C = await mk({ ...devices['iPhone 13'] }, true);
    await join(C, 'Cem');
    await C.waitForFunction(() => window.__wp.state.player && window.__wp.state.player.ready && window.__wp.state.player.subCues, null, W);
    check(!(await C.evaluate(() => document.fullscreenEnabled)), 'iPhone taklidi: sayfa bölümü tam ekran olamıyor');
    check(
      (await C.evaluate(() => getComputedStyle(document.querySelector('#cVol')).display)) === 'none' && (await C.isVisible('#cMute')),
      'iPhone\'da ses kaydırıcısı gizli (ses tuşlarla), sessize alma düğmesi var'
    );
    await C.tap('#cFull');
    await C.waitForFunction(() => window.__nativeFs === 1, null, W);
    check(true, 'iPhone\'da tam ekran düğmesi videonun kendi tam ekranını açtı');
    t = await track(C);
    check(t.mode === 'showing' && t.cues === 12, 'iPhone tam ekranında altyazı görünür durumda', JSON.stringify(t));
    await fire(C, 'webkitendfullscreen');
    check((await track(C)).mode === 'hidden', 'çıkınca yine bizim katmanımız gösteriyor');

    // ------------------------------------------------ YouTube tam ekranı
    await A.fill('#sourceInput', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    await A.click('#sourceForm button[type=submit]');
    await A.waitForFunction(() => window.__ytOpts, null, W);
    await C.waitForFunction(() => window.__ytOpts, null, W);
    const fsA = await A.evaluate(() => window.__ytOpts.playerVars.fs);
    const fsC = await C.evaluate(() => window.__ytOpts.playerVars.fs);
    check(fsA === 0 && fsC === 1, 'YouTube: bilgisayarda bizim tam ekran düğmemiz, iPhone\'da YouTube\'un kendi düğmesi', `bilgisayar fs=${fsA}, iPhone fs=${fsC}`);
    await A.waitForSelector('#fullscreenBtn:not([hidden])', { timeout: 5000 });
    check(true, 'bilgisayarda YouTube için köşedeki tam ekran düğmesi görünüyor');
    await sleep(500);
    check(await C.evaluate(() => document.querySelector('#fullscreenBtn').hidden), 'iPhone\'da işe yaramayan köşe düğmesi gizli');
  } catch (e) {
    console.log('HATA (test durdu):', e.message.split('\n')[0]);
    failures++;
  } finally {
    check(errors.length === 0, 'sayfada JavaScript hatası yok', errors.slice(0, 3).join(' | '));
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
