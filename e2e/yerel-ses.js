'use strict';
// Yerel dosya: tarayıcının çözemediği ses (AC3) bu bilgisayarda çevrilir; MKV içindeki altyazı herkese yüklenir;
// canlı paylaşımda düzeltilen ses izleyicilere de gider.
const path = require('node:path');
const { suite, sleep, MEDIA_DIR } = require('./lib');

const FILE = path.join(MEDIA_DIR, 'gomulu.mkv');
const av = (p) =>
  p.evaluate(() => {
    const pl = window.__wp.state.player;
    return { v: pl.video.currentTime, a: pl.extAudio.currentTime, paused: pl.extAudio.paused, muted: pl.video.muted };
  });
/** Bir ses öğesinin / akışının o anki sesi (0: sessiz). */
const level = (p, live) =>
  p.evaluate(async (isLive) => {
    const pl = window.__wp.state.player;
    const ctx = new AudioContext();
    const stream = isLive ? pl.video.srcObject : pl.extAudio.captureStream();
    const an = ctx.createAnalyser();
    ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(an);
    const buf = new Float32Array(an.fftSize);
    let max = 0;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => void setTimeout(r, 50));
      an.getFloatTimeDomainData(buf);
      max = Math.max(max, ...buf.map(Math.abs));
    }
    await ctx.close();
    return max;
  }, live);

suite(async ({ check, join, wait }) => {
  const A = await join('Ali', 'yerelses');
  const B = await join('Banu', 'yerelses');
  await A.setInputFiles('#fileInput', FILE);
  await wait(A, () => window.__wp.state.player?.extLocal);
  check(true, 'AC3 ses dosya açılır açılmaz fark edildi');
  await wait(A, () => window.__wp.state.player.extLocal.started);
  await A.click('#cPlay');
  await wait(A, () => window.__wp.state.player.extAudio.currentTime > 1.5);
  await sleep(1000);
  let s = await av(A);
  check(!s.paused && Math.abs(s.a - s.v) < 0.08 && s.muted, 'düzeltilen ses videoyla birlikte çalıyor', `fark ${((s.a - s.v) * 1000).toFixed(0)} ms`);
  const l = await level(A, false);
  check(l > 0.02, 'gerçekten ses var', l.toFixed(3));
  check(/bu cihazda/.test(await A.textContent('#audioInfo')), 'durum satırı açıklıyor', await A.textContent('#audioInfo'));

  await A.evaluate(() => window.__wp.state.player.userSeek(140));
  const t0 = Date.now();
  await wait(A, () => window.__wp.state.player.extAudio.currentTime > 141);
  s = await av(A);
  check(Math.abs(s.a - s.v) < 0.1, 'ileri sarınca o kısım çevrildi', `${((Date.now() - t0) / 1000).toFixed(1)} sn, fark ${((s.a - s.v) * 1000).toFixed(0)} ms`);

  // Zaman doğruluğu: her 10 saniyede bir bip olan dosyada bip, parçaların içinde doğru yerde mi?
  const beeps = path.join(MEDIA_DIR, 'bip.mkv');
  await A.evaluate(() => { const i = document.createElement('input'); i.type = 'file'; i.id = 'bipInput'; document.body.append(i); });
  await A.setInputFiles('#bipInput', beeps);
  const offs = await A.evaluate(async () => {
    const { LocalAudio } = await import('/js/local-audio.js');
    const la = new LocalAudio({ file: document.querySelector('#bipInput').files[0], track: 0, duration: 90, getTime: () => 0, onError() {} });
    const out = [];
    for (const i of [0, 1, 2]) {
      const r = await la.render(i);
      const ctx = new OfflineAudioContext(1, 48000, 48000);
      const d = (await ctx.decodeAudioData(r.data.slice().buffer)).getChannelData(0);
      const first = d.findIndex((x, k) => k / 48000 > r.pre + 5 && Math.abs(x) > 0.05);
      out.push(first / 48000 - r.pre - 10);
    }
    la.close();
    return out;
  });
  check(offs.every((x) => Math.abs(x) < 0.03), 'parçalarda ses kaymıyor', offs.map((x) => `${(x * 1000).toFixed(0)} ms`).join(', '));

  // Gömülü altyazı
  check(await A.isVisible('#subEmbedBtn'), 'dosyadaki altyazılar düğmesi göründü');
  await A.click('.toast button:has-text("Herkese yükle")').catch(() => check(false, 'Türkçe altyazı önerisi çıkmadı'));
  await wait(B, () => /Türkçe/.test(window.__wp.state.subtitle?.label || ''));
  check(/Replik 3/.test(await B.evaluate(() => window.__wp.state.subtitle.vtt)), 'dosyadaki Türkçe altyazı herkese yüklendi', await B.evaluate(() => window.__wp.state.subtitle.label));
  await A.click('#subEmbedBtn');
  await A.click('#embedList li:nth-child(2) button');
  await wait(B, () => /Merhaba, dünya/.test(window.__wp.state.subtitle?.vtt || ''));
  check(!/\\i1|Dialogue/.test(await B.evaluate(() => window.__wp.state.subtitle.vtt)), 'ASS altyazı düz metne çevrildi');

  // Canlı paylaşım: düzeltilen ses izleyiciye gidiyor; paylaşanın kendi sesi kapalıyken de
  await A.setInputFiles('#liveInput', FILE);
  await wait(A, () => window.__wp.state.liveRole === 'sharer' && window.__wp.state.player?.extLocal?.started);
  if (await A.evaluate(() => !window.__wp.state.pb.playing)) await A.click('#cPlay');
  await wait(B, () => window.__wp.state.player?.linked && window.__wp.state.player.video.srcObject?.getAudioTracks().length);
  await wait(A, () => window.__wp.state.player.extAudio.currentTime > 1);
  await A.evaluate(() => window.__wp.state.player.setMuted(true));
  await sleep(1200);
  const lv = await level(B, true);
  check(lv > 0.02, 'canlı izleyici düzeltilen sesi alıyor (paylaşan kendi sesini kapatsa da)', lv.toFixed(3));
  await sleep(3500);
  check(!(await B.isVisible('#audioWarn')) && !(await A.isVisible('#audioWarn')), '"ses çalmıyor" uyarısı çıkmadı');
});
