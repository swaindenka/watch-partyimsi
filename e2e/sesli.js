'use strict';
// Sesli sohbet: sahte mikrofonla üç kişi; ses gerçekten ulaşıyor mu, susturma, ayrılma, sunucu yeniden başlaması.
const { suite, sleep } = require('./lib');

/** Karşı taraftan gelen sesin toplam enerjisi (WebRTC istatistiği) iki an arasında artıyor mu? */
const energy = (p) =>
  p.evaluate(async () => {
    const out = [];
    for (const { pc } of window.__wp.voice.peers.values()) {
      let e = 0;
      (await pc.getStats()).forEach((r) => {
        if (r.type === 'inbound-rtp' && r.kind === 'audio') e += r.totalAudioEnergy || 0;
      });
      out.push(e);
    }
    return out;
  });
const connected = (n) => {
  const list = [...window.__wp.voice.peers.values()];
  return list.length === n && list.every((x) => x.pc.connectionState === 'connected');
};

suite(
  async ({ check, join, wait, restartApp }) => {
    const mic = { permissions: ['microphone'] };
    const [A, B, C] = [await join('Ali', 'sesli', mic), await join('Banu', 'sesli', mic), await join('Cem', 'sesli', mic)];
    for (const p of [A, B, C]) {
      await p.click('#voiceBtn');
      await wait(p, () => window.__wp.voice.on);
    }
    for (const p of [A, B, C]) await wait(p, connected, 2);
    check(true, 'üç kişi birbirine bağlandı');
    const e1 = await energy(C);
    await sleep(2500);
    const e2 = await energy(C);
    check(e2.every((e, i) => e > e1[i]), 'Cem iki kişinin sesini de alıyor', e2.map((e) => e.toFixed(3)).join(' / '));
    check((await A.locator('#userList .umic').count()) === 3, 'listede kimin konuşmada olduğu görünüyor');

    await A.click('#voiceMuteBtn');
    await wait(C, () => window.__wp.state.users[0].voice === 'muted');
    await sleep(700);
    const idA = await A.evaluate(() => window.__wp.state.me.id);
    const idx = await C.evaluate((id) => [...window.__wp.voice.peers.keys()].indexOf(id), idA);
    const m1 = (await energy(C))[idx];
    await sleep(2000);
    const m2 = (await energy(C))[idx];
    check(m2 - m1 < 1e-4, 'susturulunca ses gitmiyor', (m2 - m1).toExponential(1));

    await restartApp();
    for (const p of [A, B, C]) await wait(p, () => window.__wp.state.users.length === 3 && window.__wp.state.users.every((u) => u.voice));
    for (const p of [A, B, C]) await wait(p, connected, 2);
    check((await C.evaluate(() => window.__wp.state.users.find((u) => u.name === 'Ali').voice)) === 'muted', 'sunucu yeniden başlayınca sohbet kendiliğinden kuruldu, susturma korundu');

    await B.click('#voiceBtn');
    await wait(C, connected, 1);
    check(!(await B.evaluate(() => window.__wp.voice.stream)), 'ayrılınca mikrofon kapandı, bağlantı kesildi');
    await C.click('#leaveBtn');
    await wait(A, () => window.__wp.voice.peers.size === 0);
    check(!(await C.evaluate(() => window.__wp.voice.on)), 'odadan çıkınca mikrofon da kapandı');
  },
  { launchArgs: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }
);
