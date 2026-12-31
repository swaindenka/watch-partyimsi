'use strict';
// Oda: şifre, çıkarma, sunucu yeniden başlayınca geri yükleme, telefon ve erişilebilirlik ayrıntıları.
const { suite, APP, MEDIA } = require('./lib');

suite(async ({ check, join, wait, restartApp }) => {
  const A = await join('Ali', 'gizlioda');
  const B = await join('Banu', 'gizlioda');
  await A.fill('#sourceInput', `${MEDIA}/film.webm`);
  await A.click('#sourceForm button[type=submit]');
  await A.fill('#sourceInput', `${MEDIA}/uzun.webm`);
  await A.click('#queueLinkBtn');
  await wait(B, () => window.__wp.state.player?.ready && window.__wp.state.queue.length === 1);

  await A.click('#settingsBtn');
  await A.fill('#roomPassword', 'mısır 42');
  await A.click('#passwordForm button[type=submit]');
  for (const p of [A, B]) await wait(p, () => window.__wp.state.password === 'mısır 42');
  check(/mısır 42/.test(await A.textContent('#passwordInfo')), 'şifre kondu, odadakiler görüyor');
  await A.click('#settingsCloseBtn');

  const C = await join('Cem', 'gizlioda');
  check(await C.isVisible('#passwordDialog'), 'yeni gelene şifre soruldu');
  await C.fill('#passwordAsk', 'yanlış');
  await C.click('#passwordAskForm button[type=submit]');
  await wait(C, () => /yanlış/.test(document.querySelector('#passwordAskText').textContent));
  await C.fill('#passwordAsk', 'mısır 42');
  await C.click('#passwordAskForm button[type=submit]');
  await wait(C, () => window.__wp.state.me && window.__wp.state.source);
  check(true, 'yanlış şifre reddedildi, doğrusuyla girildi');
  await C.reload();
  await C.click('#joinBtn');
  await wait(C, () => window.__wp.state.me);
  check(!(await C.isVisible('#passwordDialog')), 'sayfa yenilenince şifre tekrar sorulmadı');

  // Sunucu yeniden başlar: kilit, sahiplik, şifre, liste, sohbet
  await A.check('#hostOnlyToggle');
  await A.fill('#chatInput', 'geri gelmeli');
  await A.click('#chatForm button');
  await wait(C, () => window.__wp.state.controlMode === 'host' && /geri gelmeli/.test(document.querySelector('#messages').textContent));
  await restartApp();
  const back = () => /geri yüklendi/.test(document.querySelector('#messages').textContent) && window.__wp.state.users.length === 3;
  for (const p of [A, B, C]) await wait(p, back);
  for (const p of [A, B, C]) await wait(p, () => window.__wp.state.users.find((u) => u.name === 'Ali')?.isHost);
  const st = await C.evaluate(() => {
    const s = window.__wp.state;
    return { mode: s.controlMode, pw: s.password, q: s.queue.length, src: s.source?.title, chat: document.querySelector('#messages').textContent };
  });
  check(st.mode === 'host', 'yeniden başlayınca "sadece ben kontrol edeyim" kilidi korundu');
  check(st.pw === 'mısır 42' && st.q === 1 && st.src === 'film.webm', 'şifre, liste ve video geri geldi', JSON.stringify({ ...st, chat: undefined }));
  check(/geri gelmeli/.test(st.chat), 'sohbet geçmişi geri geldi');

  // Çıkarma
  A.once('dialog', (d) => d.accept());
  await A.click('#userList li:has-text("Cem") button[aria-label*="çıkar"]');
  await wait(C, () => !document.querySelector('#home').hidden);
  check(/çıkardı/.test(await C.textContent('#homeError')), 'çıkarılan kişi giriş ekranına döndü', await C.textContent('#homeError'));
  await C.fill('#codeInput', 'gizlioda');
  await C.click('#joinBtn');
  await wait(C, () => !document.querySelector('#homeError').hidden && !document.querySelector('#home').hidden);
  check(!(await C.evaluate(() => window.__wp.state.me)), 'geri giremedi');

  // Erişilebilirlik: zaman çubuğu
  await A.click('#cPlay');
  await wait(A, () => Number(document.querySelector('#seekBar').getAttribute('aria-valuenow')) >= 1);
  await A.focus('#seekBar');
  await A.keyboard.press('ArrowRight');
  await wait(B, () => document.querySelector('#playerHost video').currentTime > 10);
  const txt = await A.getAttribute('#seekBar', 'aria-valuetext');
  check(/saniye.*toplam 2 dakika/.test(txt), 'zaman çubuğu ekran okuyucuya süreyi söylüyor', txt);
  await A.keyboard.press('Home');
  await wait(B, () => document.querySelector('#playerHost video').currentTime < 5);
  check(true, 'zaman çubuğu klavyeyle kullanılıyor');

  // Uygulama gibi ekleme
  const man = await A.evaluate(async () => (await fetch('/manifest.webmanifest')).json());
  const icons = await Promise.all(man.icons.map((i) => fetch(APP + i.src).then((r) => r.ok && r.headers.get('content-type'))));
  check(icons.every((t) => t === 'image/png') && man.display === 'standalone', 'ana ekrana ekleme bilgisi ve simgeleri yerinde');
});
