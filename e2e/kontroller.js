'use strict';
// Kendi oynatıcı kontrollerimizin tarayıcı testi
const path = require('node:path');
const { spawn } = require('node:child_process');
const { REPO, PORT, MEDIA_PORT, APP, MEDIA, MEDIA_DIR } = require('./lib');
const { chromium } = require('playwright');
const express = require('express');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (c, l, x = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${l}${x !== '' ? `  (${x})` : ''}`); if (!c) failures++; };
const W = { polling: 100, timeout: 10000 };

(async () => {
  const m = express(); m.use(express.static(MEDIA_DIR)); const ms = m.listen(MEDIA_PORT);
  const env = { ...process.env, PORT: String(PORT) }; delete env.OPENSUBTITLES_API_KEY;
  const app = spawn('node', ['server.js'], { cwd: REPO, env, stdio: 'ignore' });
  await sleep(800);
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const mk = async () => {
    const p = await (await browser.newContext({ viewport: { width: 1280, height: 760 } })).newPage();
    p.on('pageerror', (e) => { console.log('PAGEERROR', e.message); failures++; });
    return p;
  };
  const join = async (p, n) => { await p.goto(`${APP}/r/kontrol`); await p.fill('#nameInput', n); await p.click('#joinBtn'); await p.waitForFunction(() => window.__wp.state.me, null, W); };
  const vt = (p) => p.evaluate(() => { const v = document.querySelector('#playerHost video'); return { t: v.currentTime, paused: v.paused, muted: v.muted, vol: v.volume }; });
  const box = (p, sel) => p.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, bottom: r.bottom, top: r.top }; }, sel);
  const hasClass = (p, sel, c) => p.evaluate(([s, k]) => document.querySelector(s).classList.contains(k), [sel, c]);

  try {
    const A = await mk(); const B = await mk();
    await join(A, 'Ali'); await join(B, 'Banu');
    check(await A.isHidden('#controls'), 'video yokken kontrol çubuğu gizli');
    await A.fill('#sourceInput', `${MEDIA}/film.webm`); await A.click('#sourceForm button[type=submit]');
    await A.waitForFunction(() => window.__wp.state.player?.ready, null, W); await B.waitForFunction(() => window.__wp.state.player?.ready, null, W);
    await A.waitForSelector('#controls:not([hidden])', W);
    check(true, 'video açılınca kontrol çubuğu geldi');
    check(!(await A.evaluate(() => document.querySelector('#playerHost video').controls)), 'tarayıcının kendi kontrolleri kapalı');
    check(await A.isHidden('#fullscreenBtn'), 'köşedeki eski tam ekran düğmesi gizli (çubukta var)');
    check(await hasClass(A, '#playerWrap', 'show-controls'), 'duraklatılmışken kontroller görünür');
    check((await A.textContent('#cTime')).trim() === '0:00 / 2:00', 'süre gösteriliyor', await A.textContent('#cTime'));

    // Oynat düğmesi
    await A.click('#cPlay');
    await B.waitForFunction(() => !document.querySelector('#playerHost video').paused, null, W);
    check(true, 'Oynat düğmesi herkesi oynattı');
    check((await A.getAttribute('#cPlay', 'data-icon')) === 'pause', 'düğme "durdur" simgesine döndü');

    // Otomatik gizleme
    await A.mouse.move(640, 300);
    await sleep(3200);
    check(await hasClass(A, '#playerWrap', 'idle') && !(await hasClass(A, '#playerWrap', 'show-controls')), 'fare durunca kontroller gizlendi');
    await A.mouse.move(600, 320);
    await A.waitForFunction(() => document.querySelector('#playerWrap').classList.contains('show-controls'), null, W);
    check(true, 'fare kıpırdayınca kontroller geri geldi');

    // ±10 sn
    let t0 = (await vt(B)).t;
    await A.click('#cFwd');
    await B.waitForFunction((x) => document.querySelector('#playerHost video').currentTime > x + 8, t0, W);
    check(true, '+10 sn düğmesi herkesi ileri aldı');
    t0 = (await vt(B)).t;
    await A.click('#cBack');
    await B.waitForFunction((x) => document.querySelector('#playerHost video').currentTime < x - 8, t0, W);
    check(true, '−10 sn düğmesi herkesi geri aldı');

    // Zaman çubuğu: %75'e tıkla -> ~90 sn
    const sb = await box(A, '#seekBar');
    await A.mouse.move(sb.x + sb.w * 0.75, sb.y + sb.h / 2);
    check(!(await A.isHidden('#seekTip')) && (await A.textContent('#seekTip')).startsWith('1:3'), 'üzerine gelince saat görünüyor', await A.textContent('#seekTip'));
    await A.mouse.down(); await A.mouse.up();
    await B.waitForFunction(() => Math.abs(document.querySelector('#playerHost video').currentTime - 90) < 2, null, W);
    check(true, 'zaman çubuğunda %75\'e tıklayınca herkes ~1:30\'a atladı', (await vt(B)).t.toFixed(1));
    // sürükle
    await A.mouse.move(sb.x + sb.w * 0.2, sb.y + sb.h / 2); await A.mouse.down();
    await A.mouse.move(sb.x + sb.w * 0.3, sb.y + sb.h / 2, { steps: 5 });
    await A.mouse.move(sb.x + sb.w * 0.4, sb.y + sb.h / 2, { steps: 5 });
    check(await hasClass(A, '#playerWrap', 'dragging'), 'sürüklerken çubuk sürükleme modunda');
    await A.mouse.up();
    await B.waitForFunction(() => Math.abs(document.querySelector('#playerHost video').currentTime - 48) < 2, null, W);
    check(true, 'sürükleyip bırakınca herkes ~0:48\'e atladı', (await vt(B)).t.toFixed(1));

    // Videoya tıkla: durdur / oynat
    await A.mouse.click(640, 250);
    await B.waitForFunction(() => document.querySelector('#playerHost video').paused, null, W);
    check(true, 'videoya tıklayınca herkes durdu');
    await A.mouse.click(640, 250);
    await B.waitForFunction(() => !document.querySelector('#playerHost video').paused, null, W);
    check(true, 'tekrar tıklayınca herkes oynadı');

    // Ses
    await A.mouse.move(600, 320);
    await A.click('#cMute');
    await A.waitForFunction(() => localStorage.getItem('wp:muted') === '1', null, W);
    check((await vt(A)).muted, 'sessize alma çalışıyor ve hatırlanıyor');
    check((await A.getAttribute('#cMute', 'data-icon')) === 'muted', 'ses simgesi "kapalı" oldu');
    check(!(await vt(B)).muted, 'Banu etkilenmedi (ses kişisel)');
    await A.click('#cMute');
    await A.hover('#cMute');
    await A.evaluate(() => { const r = document.querySelector('#cVol'); r.value = '0.4'; r.dispatchEvent(new Event('input', { bubbles: true })); });
    check(Math.abs((await vt(A)).vol - 0.4) < 0.01, 'ses kaydırıcısı çalışıyor', (await vt(A)).vol);

    // Altyazı katmanı
    await A.click('#cPlay'); // durdur
    await B.waitForFunction(() => document.querySelector('#playerHost video').paused, null, W);
    await A.setInputFiles('#subInput', path.join(MEDIA_DIR, 'replikler.srt'));
    await B.waitForFunction(() => window.__wp.state.player?.subCues?.length === 12, null, W);
    await A.evaluate(() => { document.querySelector('#playerHost video').currentTime = 31; });
    await B.waitForFunction(() => document.querySelector('.sub-overlay').textContent === 'Replik 3', null, W);
    check(true, 'Banu\'nun ekranında 0:31\'de "Replik 3" görünüyor (kendi altyazı katmanımız)');
    check(!(await B.isHidden('#cSubs')) && (await hasClass(B, '#cSubs', 'on')), 'CC düğmesi görünür ve açık');
    const sub = await box(B, '.sub-overlay .sub-cue');
    const bar = await box(B, '.ctrl-row');
    check(sub.bottom <= bar.top, 'kontroller görünürken altyazı çubuğun üstünde', `altyazı alt=${sub.bottom.toFixed(0)} çubuk üst=${bar.top.toFixed(0)}`);
    await B.click('#cSubs');
    check(await B.evaluate(() => window.__wp.state.player.subEl.hidden) && !(await hasClass(B, '#cSubs', 'on')), 'CC ile altyazı gizlendi');
    check(!(await A.evaluate(() => window.__wp.state.player.subEl.hidden)), 'Ali\'nin altyazısı etkilenmedi');
    await B.click('#cSubs');

    // Altyazı boyutu katmana uygulanıyor
    const fsM = await B.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.sub-overlay')).fontSize));
    await B.evaluate(() => { localStorage.setItem('wp:subSize', 'xl'); });
    await B.click('#settingsBtn'); await B.selectOption('#subSize', 'xl'); await B.click('#settingsCloseBtn');
    const fsXl = await B.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.sub-overlay')).fontSize));
    check(fsXl > fsM * 1.4, '"Çok büyük" altyazı boyutu katmana uygulandı', `${fsM}px → ${fsXl}px`);

    // Etiketler güvenli işleniyor
    await A.setInputFiles('#subInput', path.join(MEDIA_DIR, 'etiketli.srt'));
    await B.waitForFunction(() => document.querySelector('.sub-overlay').textContent.includes('italik'), null, W);
    const html = await B.evaluate(() => document.querySelector('.sub-overlay').innerHTML);
    check(html.includes('<i>italik</i>') && !html.includes('<font') && !html.includes('<script') && !html.includes('an8'),
      'sadece <i>/<b>/<u> korunuyor; <font>, <script>, {\\an8} atılıyor', html.replace(/\s+/g, ' ').slice(0, 160));
    check(html.includes('&amp;') && html.includes('<br>') && html.includes('ikinci satır'), '& işareti ve satır sonu doğru');
    check(!(await B.evaluate(() => typeof window.__xss !== 'undefined')), 'betik çalışmadı');

    // Tam ekran + sohbet
    await A.click('#cFull');
    await A.waitForFunction(() => document.fullscreenElement === document.querySelector('#playerWrap'), null, W);
    check(true, 'tam ekran düğmesi oynatıcıyı (sohbet balonlarıyla) tam ekran yaptı');
    check(!(await A.isHidden('#cChat')) && (await A.getAttribute('#cFull', 'data-icon')) === 'fsExit', 'tam ekranda sohbet düğmesi ve "çık" simgesi var');
    await A.keyboard.press('Enter');
    await A.waitForSelector('#fsChat:not([hidden])', W);
    check(await A.evaluate(() => document.activeElement === document.querySelector('#fsChatInput')), 'Enter ile tam ekran sohbet kutusu açıldı');
    await A.keyboard.type('Tam ekrandan selam!');
    await A.keyboard.press('Enter');
    await B.waitForFunction(() => document.querySelector('#messages').textContent.includes('Tam ekrandan selam!'), null, W);
    check(true, 'tam ekrandan yazılan mesaj Banu\'ya ulaştı');
    check(await A.isHidden('#fsChat'), 'gönderince kutu kapandı');
    await A.waitForFunction(() => document.querySelector('#toasts').textContent.includes('Tam ekrandan selam!'), null, W);
    check(true, 'mesaj tam ekranda balon olarak da göründü');
    await A.keyboard.press('f');
    await A.waitForFunction(() => !document.fullscreenElement, null, W);
    check(true, 'F ile tam ekrandan çıkıldı');
    await A.mouse.dblclick(640, 250);
    await A.waitForFunction(() => Boolean(document.fullscreenElement), null, W);
    check(true, 'videoya çift tıklayınca tam ekran');
    await A.keyboard.press('f');

    // Yükleniyor göstergesi
    check(await A.isHidden('#spinner'), 'hazırken bekleme simgesi gizli');
  } finally {
    await browser.close(); app.kill(); ms.close();
  }
  console.log(failures ? `\n${failures} HATA` : '\nTÜM KONTROLLER GEÇTİ');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
