'use strict';
// Duraklatılmış odada yavaş bağlantıyla sarma: senkron döngüsü kullanıcının sarmasını geri almamalı
const { spawn } = require('node:child_process');
const { REPO, PORT, MEDIA_PORT, APP, MEDIA, MEDIA_DIR } = require('./lib');
const { chromium } = require('playwright');
const express = require('express');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const m = express(); m.use(express.static(MEDIA_DIR)); const ms = m.listen(MEDIA_PORT);
  const env = { ...process.env, PORT: String(PORT) }; delete env.OPENSUBTITLES_API_KEY;
  const app = spawn('node', ['server.js'], { cwd: REPO, env, stdio: 'ignore' });
  await sleep(800);
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const mk = async () => (await browser.newContext({ viewport: { width: 1280, height: 760 } })).newPage();
  const join = async (p, n) => { await p.goto(`${APP}/r/sarma`); await p.fill('#nameInput', n); await p.click('#joinBtn'); await p.waitForFunction(() => window.__wp.state.me); };
  let ok = 0, lost = 0;
  try {
    const A = await mk(); const B = await mk();
    await join(A, 'Ali'); await join(B, 'Banu');
    const cdp = await A.context().newCDPSession(A);
    await cdp.send('Network.enable'); await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await A.fill('#sourceInput', `${MEDIA}/film.webm`); await A.click('#sourceForm button[type=submit]');
    await A.waitForFunction(() => window.__wp.state.player?.ready); await B.waitForFunction(() => window.__wp.state.player?.ready);
    // Ali'nin bağlantısı yavaş: indirilmemiş bir yere sarmak ~1 sn+ sürer
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 400, downloadThroughput: 200 * 1024, uploadThroughput: -1 });
    for (const target of [100, 20, 80, 40, 110]) {
      await A.evaluate((t) => { document.querySelector('#playerHost video').currentTime = t; }, target); // oda duraklatılmış
      try {
        await B.waitForFunction((t) => Math.abs(document.querySelector('#playerHost video').currentTime - t) < 0.5, target, { polling: 100, timeout: 6000 });
        ok++;
      } catch { lost++; }
      const a = await A.evaluate(() => document.querySelector('#playerHost video').currentTime);
      console.log(`  ${target}. saniyeye sarma: Banu ${lost && ok + lost === [100, 20, 80, 40, 110].indexOf(target) + 1 && Math.abs((await B.evaluate(() => document.querySelector('#playerHost video').currentTime)) - target) > 0.5 ? 'GİTMEDİ' : 'gitti'} · Ali şu an ${a.toFixed(1)} sn`);
    }
    // Kesin yarış: senkron (iç) sarması bitmeden kullanıcı da sarıyor -> kullanıcının sarması kaybolmamalı
    for (const target of [33, 66, 99]) {
      await A.evaluate((t) => { const pl = window.__wp.state.player; pl.seek(pl.getTime() + 7); pl.video.currentTime = t; }, target);
      try {
        await B.waitForFunction((t) => Math.abs(document.querySelector('#playerHost video').currentTime - t) < 0.5, target, { polling: 100, timeout: 6000 });
        ok++; console.log(`  iç sarma sürerken kullanıcı ${target}. saniyeye sardı: Banu gitti`);
      } catch { lost++; console.log(`  iç sarma sürerken kullanıcı ${target}. saniyeye sardı: Banu GİTMEDİ`); }
    }
  } finally { await browser.close(); app.kill(); ms.close(); }
  console.log(lost ? `SONUÇ: ${lost}/${ok + lost} sarma kayboldu` : `SONUÇ: ${ok}/${ok} sarma herkese ulaştı`);
  process.exit(lost ? 1 : 0);
})();
