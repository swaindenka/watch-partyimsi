'use strict';
// Uçtan uca tarayıcı testi: iki/üç ayrı kullanıcı, gerçek video, senkron ölçümü.
const path = require('node:path');
const { spawn } = require('node:child_process');
const { REPO, PORT, MEDIA_PORT, OS_PORT, APP, MEDIA, MEDIA_DIR, OUT_DIR } = require('./lib');
const { openSubtitlesHash } = require('./media');
const { chromium } = require('playwright');
const express = require('express');

const VIDEO = path.join(MEDIA_DIR, 'film.webm');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(cond, label, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? `  (${extra})` : ''}`);
  if (!cond) failures++;
}

async function main() {
  // video sunucusu (Range destekli)
  const media = express();
  media.use(express.static(MEDIA_DIR));
  const mediaServer = media.listen(MEDIA_PORT);

  const fakeOs = require('./fake-os').start(OS_PORT, openSubtitlesHash(VIDEO));
  const app = spawn('node', ['server.js'], {
    cwd: REPO,
    env: {
      ...process.env,
      PORT: String(PORT),
      OPENSUBTITLES_API_KEY: 'test',
      OPENSUBTITLES_USERNAME: 'u',
      OPENSUBTITLES_PASSWORD: 'p',
      OPENSUBTITLES_API_URL: `http://127.0.0.1:${OS_PORT}/api/v1`,
    },
    stdio: 'inherit',
  });
  await sleep(800);

  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const mk = async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => {
      console.log('PAGEERROR', e.message);
      failures++;
    });
    page.on('console', (m) => m.type() === 'error' && console.log('CONSOLE', m.text()));
    return page;
  };
  const vt = (p) => p.evaluate(() => {
    const v = document.querySelector('#playerHost video');
    return v ? { t: v.currentTime, paused: v.paused, rate: v.playbackRate } : null;
  });
  const lastMsg = (p) => p.evaluate(() => [...document.querySelectorAll('#messages li:not(.system) .text')].map((e) => e.textContent).pop());

  try {
    const A = await mk();
    const B = await mk();

    // --- Ali oda oluşturur
    await A.goto(APP);
    await A.fill('#nameInput', 'Ali');
    await A.click('#createBtn');
    await A.waitForSelector('#room:not([hidden])');
    await A.waitForFunction(() => window.__wp.state.me);
    const code = await A.textContent('#roomCode');
    check(/^[a-z0-9]{6}$/.test(code), 'oda kodu üretildi', code);
    check(new URL(A.url()).pathname === `/r/${code}`, 'URL davet linkine dönüştü');

    // --- Banu davet linkiyle katılır
    await B.goto(`${APP}/r/${code}`);
    check(await B.isVisible('#inviteNote'), 'davet notu gösteriliyor');
    await B.fill('#nameInput', 'Banu');
    await B.click('#joinBtn');
    await B.waitForFunction(() => window.__wp.state.users.length === 2);
    await A.waitForFunction(() => window.__wp.state.users.length === 2);
    check(true, 'iki kullanıcı da listede');
    check(await A.isVisible('#modeWrap'), 'oda sahibi kontrol modunu görüyor');
    check(!(await B.isVisible('#modeWrap')), 'diğer kullanıcı kontrol modunu görmüyor');

    // --- Ali video linki açar
    await A.fill('#sourceInput', `${MEDIA}/film.webm`);
    await A.click('#sourceForm button[type=submit]');
    await A.waitForFunction(() => window.__wp.state.player && window.__wp.state.player.ready);
    await B.waitForFunction(() => window.__wp.state.player && window.__wp.state.player.ready);
    check(true, 'video iki tarafta da yüklendi');

    // --- Ali oynat'a basar (kullanıcı eylemi gibi: video.play())
    await A.evaluate(() => document.querySelector('#playerHost video').play());
    await B.waitForFunction(() => !document.querySelector('#playerHost video').paused, null, { timeout: 5000 });
    check(true, "Ali'nin play'i Banu'da oynatmayı başlattı");
    await sleep(3000);
    let [a, b] = await Promise.all([vt(A), vt(B)]);
    check(Math.abs(a.t - b.t) < 0.3, 'oynatma senkron (<300ms)', `A=${a.t.toFixed(2)} B=${b.t.toFixed(2)}`);
    check(a.t > 2 && a.t < 5, 'video ilerliyor', a.t.toFixed(2));

    // --- Banu 60. saniyeye sarar
    await B.evaluate(() => (document.querySelector('#playerHost video').currentTime = 60));
    await A.waitForFunction(() => document.querySelector('#playerHost video').currentTime > 58, null, { timeout: 5000 });
    await sleep(1500);
    [a, b] = await Promise.all([vt(A), vt(B)]);
    check(a.t > 60 && Math.abs(a.t - b.t) < 0.3, "Banu'nun sarması Ali'ye yansıdı", `A=${a.t.toFixed(2)} B=${b.t.toFixed(2)}`);
    check(!a.paused && !b.paused, 'sarmadan sonra ikisi de oynuyor');

    // --- Kayma düzeltme: Banu'yu yapay olarak 1 sn geri at (programatik, bildirilmez) -> hız ile yakalamalı
    await B.evaluate(() => {
      const p = window.__wp.state.player;
      p.seek(p.getTime() - 1);
    });
    // senkron döngüsü 500 ms'de bir çalışır: hızlanmayı 2 sn'ye kadar bekle
    await B.waitForFunction(() => document.querySelector('#playerHost video').playbackRate > 1, null, { polling: 100, timeout: 2000 }).catch(() => {});
    const before = await vt(B);
    check(before.rate > 1, 'geride kalan oynatıcı hızlanarak yakalıyor', `rate=${before.rate}`);
    await sleep(9000);
    [a, b] = await Promise.all([vt(A), vt(B)]);
    check(Math.abs(a.t - b.t) < 0.3, 'kayma düzeltildi', `A=${a.t.toFixed(2)} B=${b.t.toFixed(2)} rate=${b.rate}`);

    // --- Ali durdurur
    await A.evaluate(() => document.querySelector('#playerHost video').pause());
    await B.waitForFunction(() => document.querySelector('#playerHost video').paused, null, { timeout: 5000 });
    await sleep(800);
    [a, b] = await Promise.all([vt(A), vt(B)]);
    check(a.paused && b.paused && Math.abs(a.t - b.t) < 0.3, 'durdurma senkron', `A=${a.t.toFixed(2)} B=${b.t.toFixed(2)}`);
    check(await B.locator('#toasts .toast', { hasText: 'Ali durdurdu' }).count() > 0, 'Banu "Ali durdurdu" bildirimini gördü');

    // --- Sohbet + tepki
    await A.fill('#chatInput', 'Patlamış mısırlar hazır mı? 🍿');
    await A.press('#chatInput', 'Enter');
    await B.waitForFunction(() => document.querySelector('#messages').textContent.includes('Patlamış mısırlar'));
    check((await lastMsg(B)) === 'Patlamış mısırlar hazır mı? 🍿', 'sohbet mesajı iletildi');
    await B.click('#reactions .react >> nth=4');
    await A.waitForSelector('#floaters .floater');
    check(true, 'emoji tepkisi diğer tarafta uçtu');

    // --- Tekrar oynat, sonra geç katılan Cem
    await A.evaluate(() => document.querySelector('#playerHost video').play());
    await sleep(2000);
    const C = await mk();
    await C.goto(`${APP}/r/${code}`);
    await C.fill('#nameInput', 'Cem');
    await C.click('#joinBtn');
    await C.waitForFunction(() => window.__wp.state.player && window.__wp.state.player.ready);
    await sleep(2500);
    const [a2, c2] = await Promise.all([vt(A), vt(C)]);
    check(!c2.paused && Math.abs(a2.t - c2.t) < 0.3, 'geç katılan doğru yerden ve senkron başladı', `A=${a2.t.toFixed(2)} C=${c2.t.toFixed(2)}`);

    // --- Sadece oda sahibi modu
    await A.check('#hostOnlyToggle');
    await B.waitForSelector('#modeBadge:not([hidden])');
    check(await B.isDisabled('#sourceInput'), "Banu'nun link kutusu kilitli");
    await B.evaluate(() => document.querySelector('#playerHost video').pause());
    await sleep(1500);
    [a, b] = await Promise.all([vt(A), vt(B)]);
    check(!a.paused, "yetkisiz Banu'nun durdurması Ali'yi etkilemedi");
    check(!b.paused && Math.abs(a.t - b.t) < 0.5, 'Banu odanın durumuna geri döndürüldü', `A=${a.t.toFixed(2)} B=${b.t.toFixed(2)}`);
    check(await B.locator('#toasts .toast', { hasText: 'Kontrol' }).count() > 0, 'Banu "kontrol oda sahibinde" uyarısı gördü');
    await A.uncheck('#hostOnlyToggle');
    await B.waitForSelector('#modeBadge', { state: 'hidden' });

    // --- Ekran görüntüsü (kullanıcı için, 2x)
    await A.evaluate(() => {
      document.querySelector('#chatInput').value = '';
    });
    await B.fill('#chatInput', 'Bu sahne efsane 🔥');
    await B.press('#chatInput', 'Enter');
    await C.fill('#chatInput', 'Altyazıyı da ekledim, süper');
    await C.press('#chatInput', 'Enter');
    await sleep(600);
    const shotCtx = await browser.newContext({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: 2 });
    const S = await shotCtx.newPage();
    await S.goto(`${APP}/r/${code}`);
    await S.fill('#nameInput', 'Deniz');
    await S.click('#joinBtn');
    await S.waitForFunction(() => window.__wp.state.player && window.__wp.state.player.ready && !window.__wp.state.player.isPaused());
    await sleep(1500);
    await S.click('#reactions .react >> nth=0');
    await sleep(400);
    await S.screenshot({ path: path.join(OUT_DIR, 'ekran-goruntusu.png') });
    await S.close();

    // --- Yerel dosya modu
    await A.setInputFiles('#fileInput', VIDEO);
    await B.waitForSelector('#filePrompt:not([hidden])');
    check((await B.textContent('#fileTitle')).includes('film.webm'), 'Banu yerel dosya istemini gördü');
    await A.waitForFunction(() => window.__wp.state.player && window.__wp.state.player.ready);
    await B.setInputFiles('#fileJoinInput', VIDEO);
    await B.waitForFunction(() => window.__wp.state.player && window.__wp.state.player.ready);
    await A.evaluate(() => {
      const v = document.querySelector('#playerHost video');
      v.currentTime = 42;
      v.play();
    });
    await sleep(3000);
    [a, b] = await Promise.all([vt(A), vt(B)]);
    check(a.t > 43 && !b.paused && Math.abs(a.t - b.t) < 0.3, 'yerel dosya modunda senkron', `A=${a.t.toFixed(2)} B=${b.t.toFixed(2)}`);

    // --- OpenSubtitles: yerel dosya açılınca otomatik altyazı (dosya hash'iyle birebir sürüm)
    const cueIs = (p, text) => p.waitForFunction(
      (t) => window.__wp.state.player?.subCues?.[0]?.text === t, text, { timeout: 8000, polling: 100 });
    await Promise.all([cueIs(A, 'Otomatik bulunan altyazı ✓'), cueIs(B, 'Otomatik bulunan altyazı ✓')]);
    check(true, 'otomatik bulunan altyazı Ali ve Banu\'da açıldı');
    const searchReq = fakeOs.log.find((r) => r.path === '/api/v1/subtitles');
    check(searchReq && searchReq.params.moviehash === openSubtitlesHash(VIDEO), 'tarayıcının hesapladığı hash doğru', searchReq && searchReq.params.moviehash);
    check(searchReq.params.languages === 'tr', 'varsayılan dil Türkçe ile arandı');
    check(!('query' in searchReq.params), '"film.webm" gibi anlamsız ad yerine sadece hash ile arandı');
    check(await B.locator('#messages li.system', { hasText: 'Türkçe altyazı otomatik eklendi' }).count() > 0, 'sohbette "Türkçe altyazı otomatik eklendi" mesajı');

    // --- Paylaşılan altyazı (Windows-1254 kodlamalı SRT): Banu yükler, herkese gider
    const fs = require('node:fs');
    const srtPath = path.join(MEDIA_DIR, 'altyazi.srt');
    const srt = '1\r\n00:00:00,000 --> 00:02:00,000\r\nŞişeyi ığdır ğç\r\n';
    const map = { 'Ş': 0xde, 'ş': 0xfe, 'ı': 0xfd, 'ğ': 0xf0, 'ç': 0xe7 };
    fs.writeFileSync(srtPath, Buffer.from([...srt].map((ch) => map[ch] ?? ch.charCodeAt(0))));
    const cueOf = (p) => p.evaluate(() => {
      const pl = window.__wp.state.player;
      return pl && pl.subCues && pl.subCues.length ? { text: pl.subCues[0].text, mode: pl.subEl.hidden ? 'hidden' : 'showing', n: pl.subCues.length } : null;
    });
    const waitCue = (p) => cueIs(p, 'Şişeyi ığdır ğç');

    await B.setInputFiles('#subInput', srtPath);
    await Promise.all([waitCue(A), waitCue(B)]);
    const [ca, cb] = await Promise.all([cueOf(A), cueOf(B)]);
    check(cb.text === 'Şişeyi ığdır ğç' && cb.mode === 'showing', 'yükleyen Banu altyazıyı görüyor', JSON.stringify(cb));
    check(ca.text === 'Şişeyi ığdır ğç' && ca.mode === 'showing', "Banu'nun altyazısı Ali'ye de geldi", JSON.stringify(ca));
    check(await A.locator('#toasts .toast', { hasText: 'Banu altyazı ekledi' }).count() > 0, 'Ali "Banu altyazı ekledi" bildirimini gördü');
    check(await A.isVisible('#subToggleBtn'), 'Ali altyazıyı gizle düğmesini görüyor');

    // Cem dosyasını altyazı yüklendikten SONRA seçiyor -> yine de altyazıyı almalı
    await C.setInputFiles('#fileJoinInput', VIDEO);
    await waitCue(C);
    const cc = await cueOf(C);
    check(cc.text === 'Şişeyi ığdır ğç', 'dosyasını sonradan seçen Cem de altyazıyı aldı', JSON.stringify(cc));

    // Cem sadece kendi ekranında gizler
    await C.click('#subToggleBtn');
    await sleep(200);
    const [ca2, cc2] = await Promise.all([cueOf(A), cueOf(C)]);
    check(cc2.mode === 'hidden' && ca2.mode === 'showing', "Cem'in gizlemesi sadece Cem'i etkiledi", `C=${cc2.mode} A=${ca2.mode}`);
    check((await C.textContent('#subToggleBtn')).includes('göster'), 'düğme "Altyazıyı göster" oldu');

    // "Sadece oda sahibi" modunda Banu altyazı yükleyemez
    await A.check('#hostOnlyToggle');
    await B.waitForSelector('#modeBadge:not([hidden])');
    check(await B.evaluate(() => document.querySelector('#subBtn').classList.contains('disabled') && document.querySelector('#subInput').disabled),
      'kontrol yetkisi olmayan Banu için altyazı düğmesi kilitli');
    await A.uncheck('#hostOnlyToggle');
    await B.waitForSelector('#modeBadge', { state: 'hidden' });

    // --- Sayfa yenileme: oda sahibi yetkisini korur, altyazı da geri gelir
    await A.reload();
    await A.fill('#nameInput', 'Ali');
    await A.click('#joinBtn');
    await A.waitForFunction(() => window.__wp.state.me && window.__wp.state.hostId === window.__wp.state.me.id);
    check(true, 'sayfayı yenileyen Ali hala oda sahibi');
    check(await A.isVisible('#filePrompt'), 'yenileyince yerel dosyayı tekrar seçmesi isteniyor');
    await A.setInputFiles('#fileJoinInput', VIDEO);
    await waitCue(A);
    check((await cueOf(A)).text === 'Şişeyi ığdır ğç', 'yenileyip dosyasını seçen Ali altyazıyı tekrar aldı');

    // --- "Altyazı bul" penceresi
    await A.click('#subSearchBtn');
    await A.waitForSelector('#subsResults li');
    check((await A.inputValue('#subsLang')) === 'tr', 'arama penceresinde dil varsayılan olarak Türkçe');
    const names = await A.$$eval('#subsResults li .sub-name', (els) => els.map((e) => e.textContent));
    check(names[0].includes('✓ dosyanla birebir') && names[0].includes('BIREBIR'), 'birebir uyumlu altyazı en üstte', names[0]);
    check(names[names.length - 1].includes('makine'), 'makine çevirisi en altta');
    check((await A.textContent('#subsStatus')).includes('kalan indirme hakkı'), 'kalan indirme hakkı gösteriliyor');
    await A.click('#subsResults li >> nth=1 >> button');
    await cueIs(B, 'Seçilen altyazı 2002');
    await cueIs(A, 'Seçilen altyazı 2002');
    check(!(await A.evaluate(() => document.querySelector('#subsDialog').open)), 'seçince pencere kapandı');
    check(true, 'pencereden seçilen altyazı herkese yüklendi');

    // Dil değiştirince odanın varsayılanı olur ve o dilde aranır
    await A.click('#subSearchBtn');
    await A.waitForSelector('#subsResults li');
    await A.selectOption('#subsLang', 'en');
    await B.waitForFunction(() => window.__wp.state.subtitleLang === 'en');
    await A.waitForFunction(() => document.querySelector('#subsStatus').textContent.includes('sonuç'));
    check(fakeOs.log.some((r) => r.path === '/api/v1/subtitles' && r.params.languages === 'en'), 'İngilizce seçilince İngilizce arandı ve oda dili güncellendi');
    await A.selectOption('#subsLang', 'tr');
    await A.click('#subsCloseBtn');

    // --- Yeni video açılınca altyazı herkesten kalkar
    await A.fill('#sourceInput', `${MEDIA}/film.webm`);
    await A.click('#sourceForm button[type=submit]');
    await B.waitForFunction(() => window.__wp.state.player && window.__wp.state.player.ready && window.__wp.state.source.type === 'url');
    await sleep(300);
    const tracksB = await B.evaluate(() => (window.__wp.state.player.subCues || []).length);
    check(tracksB === 0 && !(await B.isVisible('#subToggleBtn')), 'video değişince altyazı herkesten kalktı', `tracks=${tracksB}`);
  } finally {
    await browser.close();
    app.kill();
    mediaServer.close();
    fakeOs.server.close();
  }
  console.log(failures ? `\n${failures} HATA` : '\nTÜM KONTROLLER GEÇTİ');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
