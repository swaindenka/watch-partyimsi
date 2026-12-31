'use strict';
// Oynatma listesi: birden fazla dosya, video bitince sıradakine geçme, geri sayım, sayfayı kapatma uyarısı.
const path = require('node:path');
const { suite, sleep, MEDIA, MEDIA_DIR } = require('./lib');

const file = (n) => path.join(MEDIA_DIR, n);
const title = (p) => p.evaluate(() => window.__wp.state.source && window.__wp.state.source.title);

suite(async ({ check, join, wait }) => {
  const A = await join('Ali', 'liste');
  const B = await join('Banu', 'liste');
  await A.setInputFiles('#fileInput', [file('bolum-10.webm'), file('film.webm'), file('bolum-2.webm')]);
  await wait(A, () => window.__wp.state.queue.length === 2 && window.__wp.state.player?.ready);
  check((await title(A)) === 'bolum-2.webm', 'birden fazla dosya seçilince ilk bölüm açıldı', await title(A));
  const rows = await B.locator('#queueList li .queue-title').allTextContents();
  check(/bolum-10/.test(rows[0]) && /film/.test(rows[1]), 'kalanlar doğru sırada listeye girdi (2 < 10)', rows.join(', '));
  await B.setInputFiles('#fileJoinInput', [file('bolum-2.webm'), file('bolum-10.webm')]);
  await wait(B, () => window.__wp.state.player?.ready);

  // Sona sar, bitince sıradakine geç
  await A.click('#cPlay');
  await wait(B, () => !document.querySelector('#playerHost video').paused);
  await A.evaluate(() => window.__wp.state.player.userSeek(38.5));
  await wait(B, () => !document.querySelector('#upNext').hidden);
  check(/bolum-10/.test(await B.textContent('#upNextText')), 'video bitince geri sayım göründü', await B.textContent('#upNextText'));
  for (const p of [A, B]) await wait(p, () => window.__wp.state.source.title === 'bolum-10.webm' && window.__wp.state.player?.ready);
  for (const p of [A, B]) await wait(p, () => { const v = document.querySelector('#playerHost video'); return !v.paused && v.currentTime > 0.5; });
  check(true, 'sıradaki bölüm iki tarafta da dosya sorulmadan açıldı ve oynadı');
  const [ta, tb] = await Promise.all([A, B].map((p) => p.evaluate(() => document.querySelector('#playerHost video').currentTime)));
  check(Math.abs(ta - tb) < 0.5 && ta < 12, 'baştan ve senkron başladı', `${ta.toFixed(2)} / ${tb.toFixed(2)}`);

  // Link ekleme, hemen oynatma, çıkarma
  await B.fill('#sourceInput', `${MEDIA}/film.webm`);
  await B.click('#queueLinkBtn');
  await wait(A, () => window.__wp.state.queue.length === 2);
  check((await title(A)) === 'bolum-10.webm', 'listeye eklemek çalan videoyu değiştirmedi');
  await A.click('#queueList li:nth-child(1) button[title^="Listeden çıkar"]');
  await wait(B, () => window.__wp.state.queue.length === 1);
  await B.click('#queueNextBtn');
  await wait(A, () => window.__wp.state.source.type === 'url' && window.__wp.state.player?.ready);
  check(await A.isVisible('#queueEmpty'), '"Geç" sıradaki linki açtı, liste boşaldı');

  // İptal
  await B.fill('#sourceInput', `${MEDIA}/sessiz.webm`);
  await B.click('#queueLinkBtn');
  await wait(A, () => !document.querySelector('#playerHost video').paused);
  await A.evaluate(() => window.__wp.state.player.userSeek(118.5));
  await wait(A, () => !document.querySelector('#upNext').hidden);
  await A.click('#upNextCancel');
  await wait(B, () => document.querySelector('#upNext').hidden);
  await sleep(6500);
  check(/film/.test(await title(B)), 'iptal edilince sıradakine geçilmedi');

  // Canlı dosyalar da listeye girer; sırası gelince paylaşan kişiden kendiliğinden yayınlanır
  await A.setInputFiles('#queueLiveInput', [file('bolum-2.webm')]);
  await wait(B, () => window.__wp.state.queue.some((x) => x.source.type === 'live'));
  await B.click('#queueList li:nth-child(2) button[title^="Şimdi oynat"]');
  await wait(A, () => window.__wp.state.liveRole === 'sharer');
  await wait(B, () => window.__wp.state.player?.linked && window.__wp.state.player.video.videoWidth > 0);
  check(true, 'listeden canlı dosya: Ali yayıncı oldu, Banu izliyor');

  // Kalite ve kapatma uyarısı
  check(await A.isVisible('#liveQuality'), 'yayıncı kalite seçebiliyor');
  check(!(await B.isVisible('#liveQuality')), 'izleyicide kalite seçimi yok');
  await A.selectOption('#liveQuality', 'dusuk');
  await wait(A, () => [...window.__wp.state.broadcaster.peers.values()].every((p) => p.pc.getSenders().some((s) => s.getParameters().encodings?.[0]?.maxBitrate === 1000000)));
  check(/1 Mbit/.test(await A.textContent('#liveInfo')), 'kalite yayın sürerken değişti', await A.textContent('#liveInfo'));
  const warn = (p) => p.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  check((await warn(A)) && !(await warn(B)), 'sekmeyi kapatma uyarısı sadece yayıncıda');
});
