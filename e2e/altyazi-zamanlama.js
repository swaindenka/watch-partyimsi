'use strict';
const path = require('node:path');
const { spawn } = require('node:child_process');
const { REPO, PORT, MEDIA_PORT, APP, MEDIA, MEDIA_DIR, OUT_DIR } = require('./lib');
const { chromium } = require('playwright');
const express = require('express');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (c, l, x = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${l}${x ? `  (${x})` : ''}`); if (!c) failures++; };
const cueStart = (p, text) => p.evaluate((t) => {
  const c = window.__wp.state.player?.scheduledCues().find((x) => x.text === t);
  return c ? Math.round(c.start * 1000) / 1000 : null;
}, text);
const waitStart = (p, text, value) => p.waitForFunction(([t, v]) => {
  const c = window.__wp.state.player?.scheduledCues().find((x) => x.text === t);
  return c && Math.abs(c.start - v) < 0.05;
}, [text, value], { timeout: 5000, polling: 100 });

(async () => {
  const m = express(); m.use(express.static(MEDIA_DIR)); const ms = m.listen(MEDIA_PORT);
  const env = { ...process.env, PORT: String(PORT) }; delete env.OPENSUBTITLES_API_KEY;
  const app = spawn('node', ['server.js'], { cwd: REPO, env });
  await sleep(800);
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const mk = async (dpr = 1) => {
    const p = await (await browser.newContext({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: dpr })).newPage();
    p.on('pageerror', (e) => { console.log('PAGEERROR', e.message); failures++; });
    return p;
  };
  const join = async (p, name) => {
    await p.goto(`${APP}/r/zamanlama`); await p.fill('#nameInput', name); await p.click('#joinBtn');
    await p.waitForFunction(() => window.__wp.state.me);
  };
  try {
    const A = await mk(2); const B = await mk();
    await join(A, 'Ali'); await join(B, 'Banu');
    await A.fill('#sourceInput', `${MEDIA}/film.webm`); await A.click('#sourceForm button[type=submit]');
    await A.waitForFunction(() => window.__wp.state.player?.ready); await B.waitForFunction(() => window.__wp.state.player?.ready);
    check(await A.isHidden('#subSyncBtn'), 'altyazı yokken Zamanlama düğmesi gizli');
    await A.setInputFiles('#subInput', path.join(MEDIA_DIR, 'replikler.srt'));
    await waitStart(B, 'Replik 3', 30);
    check(await A.isVisible('#subSyncBtn'), 'altyazı gelince Zamanlama düğmesi görünüyor');

    await A.click('#subSyncBtn');
    check((await A.textContent('#syncStatus')).includes('kaydırma yok'), 'başlangıçta kaydırma yok');
    await A.click('#syncDialog [data-nudge="5"]');
    await waitStart(B, 'Replik 3', 35);
    check(true, '+5 sn Banu\'da uygulandı (Replik 3: 30 → 35)');
    check((await A.textContent('#syncStatus')).includes('+5.00 sn (geciktirildi)'), 'durum metni +5.00 sn', await A.textContent('#syncStatus'));
    check(await B.locator('#toasts .toast', { hasText: 'zamanlamasını ayarladı' }).count() > 0, 'Banu bildirimi gördü');
    await A.click('#syncDialog [data-nudge="-0.5"]');
    await A.click('#syncDialog [data-nudge="-0.5"]');
    await waitStart(B, 'Replik 3', 34);
    check(true, 'art arda iki −0.5 kaybolmadı (35 → 34)');

    // Replik seçerek eşitleme: video 47. saniyede durdurulur, "Replik 4" (dosyada 40. sn) seçilir -> kaydırma +7
    await A.evaluate(() => { const v = document.querySelector('#playerHost video'); v.currentTime = 47; v.pause(); });
    await B.waitForFunction(() => Math.abs(document.querySelector('#playerHost video').currentTime - 47) < 0.3, null, { polling: 100 });
    await A.waitForFunction(() => Array.from(document.querySelectorAll('#syncCues .cue-text')).some((e) => e.textContent === 'Replik 4'), null, { polling: 100, timeout: 5000 });
    const items = await A.$$eval('#syncCues button', (bs) => bs.map((b) => b.textContent));
    check(items.length > 3, 'o ana yakın replikler listelendi', items.slice(0, 3).join(' | '));
    await A.screenshot({ path: path.join(OUT_DIR, 'zamanlama.png') });
    await A.locator('#syncCues button', { hasText: 'Replik 4' }).click();
    await waitStart(B, 'Replik 4', 47);
    check(true, 'repliğe tıklayınca Banu\'da Replik 4 tam 47. saniyeye oturdu');
    check((await A.textContent('#syncStatus')).includes('+7.00 sn'), 'durum +7.00 sn', await A.textContent('#syncStatus'));

    // FPS oranı (sunucu üzerinden doğrudan): 24 → 25 fps, +1 sn
    await A.evaluate(() => {
      const s = window.__wp.state.subtitle;
      window.__wp.socket.emit('subtitle:sync', { subtitleId: s.id, offset: 1, ratio: 24 / 25, anchor: null });
    });
    await waitStart(B, 'Replik 10', 97);
    check(true, 'FPS oranı uygulandı (Replik 10: 100 × 0.96 + 1 = 97)');
    await A.waitForFunction(() => document.querySelector('#syncStatus').textContent.includes('24 → 25 fps'), null, { polling: 100, timeout: 5000 });
    check(true, 'durumda "hız düzeltmesi: 24 → 25 fps" görünüyor');

    // Geç katılan güncel zamanlamayla başlar
    const C = await mk(); await join(C, 'Cem');
    await C.waitForFunction(() => window.__wp.state.player?.ready);
    await waitStart(C, 'Replik 10', 97);
    check(true, 'geç katılan Cem aynı zamanlamayı aldı');

    // Gizleme ayarı zamanlamadan etkilenmez
    await B.click('#subToggleBtn');
    await A.click('#syncDialog [data-nudge="0.5"]');
    await waitStart(B, 'Replik 10', 97.5);
    check((await B.evaluate(() => window.__wp.state.player.subEl.hidden)) === true, 'Banu gizlediyse zamanlama değişince de gizli kalıyor');

    // Sıfırla
    await A.click('#syncResetBtn');
    await waitStart(B, 'Replik 10', 100);
    check(true, 'Sıfırla herkeste orijinal zamana döndürdü');

    // Sadece oda sahibi modu
    await A.click('#syncCloseBtn');
    await A.check('#hostOnlyToggle');
    await B.waitForSelector('#modeBadge:not([hidden])');
    check(await B.isDisabled('#subSyncBtn'), 'yetkisi olmayan Banu için Zamanlama kilitli');
  } finally {
    await browser.close(); app.kill(); ms.close();
  }
  console.log(failures ? `\n${failures} HATA` : '\nTÜM KONTROLLER GEÇTİ');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
