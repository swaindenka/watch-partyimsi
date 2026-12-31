'use strict';

/*
 * Oynatma listesi: sıradaki videolar. Bir video bitince kısa bir geri sayımdan sonra sıradaki açılır.
 * Liste herkese açıktır (kaynakların kendisi gönderilir ki sunucu yeniden başlarsa istemciler geri yükleyebilsin).
 */
const { randomCode, cleanSource } = require('./rooms');

const QUEUE_MAX = 100;
const ADD_MAX = 50; // tek seferde

/** Geri yüklemede istemciden gelen liste. */
function cleanQueue(list, cleanBy) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const it of list.slice(0, QUEUE_MAX)) {
    const source = it && cleanSource(it.source);
    if (!source) continue;
    out.push({
      id: randomCode(8),
      source,
      by: cleanBy(it.by),
      ownerHash: typeof it.ownerHash === 'string' && /^[0-9a-f]{32}$/.test(it.ownerHash) ? it.ownerHash : null,
    });
  }
  return out;
}

/**
 * @param {object} d  app.js'ten gelen yardımcılar:
 *   io, opts, limit(user, kova, max, ms), playSource(room, source, bilgi), systemMessage, hashOf(room, clientId)
 */
function createQueue(d) {
  const { io, opts } = d;
  const publish = (room) => io.to(room.id).emit('queue', { items: room.queue });

  function cancelUpNext(room, notify = true) {
    if (!room.upNext) return;
    clearTimeout(room.upNext.timer);
    room.upNext = null;
    if (notify) io.to(room.id).emit('upnext', null);
  }

  const ownerOf = (room, item) => [...room.users.values()].find((u) => d.hashOf(room, u.clientId) === item.ownerHash) || null;
  /** Canlı paylaşım dosyası, sahibi odada değilse oynatılamaz. */
  const playable = (room, item) => item.source.type !== 'live' || Boolean(ownerOf(room, item));

  function playItem(room, item, by) {
    room.queue = room.queue.filter((x) => x !== item);
    const owner = item.source.type === 'live' ? ownerOf(room, item) : null;
    d.playSource(room, item.source, {
      by: by ? by.name : null,
      byId: by ? by.id : null,
      clientId: owner ? owner.clientId : null,
      autoplay: true,
      message: `🎬 Sıradaki video açıldı: ${item.source.title}`,
    });
    publish(room);
  }

  /** Sıradaki oynatılabilir videoyu aç. */
  function playNext(room, by = null) {
    cancelUpNext(room, false);
    const item = room.queue.find((x) => playable(room, x));
    if (item) playItem(room, item, by);
    return Boolean(item);
  }

  /** Video bitti: geri sayımı başlat. */
  function scheduleNext(room) {
    if (room.upNext) return;
    const item = room.queue.find((x) => playable(room, x));
    if (!item) return;
    room.upNext = { timer: setTimeout(() => playNext(room), opts.upNextMs) };
    room.upNext.timer.unref?.();
    io.to(room.id).emit('upnext', { title: item.source.title, inMs: opts.upNextMs });
  }

  /** Socket olaylarını bağla. guard(ack, hata) → { room, user } ya da null (yetki yoksa cevap verilmiştir). */
  function register(socket, guard, fn) {
    const DENIED = 'Listeyi şu an sadece oda sahibi değiştirebilir.';
    socket.on('queue:add', (payload, ack) => {
      ack = fn(ack);
      const c = guard(ack, DENIED);
      if (!c) return;
      const { room, user } = c;
      if (!d.limit(user, 'queue', 30, 10_000)) return ack({ error: 'Biraz yavaş 🙂' });
      const list = payload && Array.isArray(payload.items) ? payload.items.slice(0, ADD_MAX) : [];
      const items = list
        .map(cleanSource)
        .filter(Boolean)
        .map((source) => ({
          id: randomCode(8),
          source,
          by: user.name,
          ownerHash: source.type === 'live' ? d.hashOf(room, user.clientId) : null,
        }));
      if (!items.length) return ack({ error: 'Geçersiz video kaynağı.' });
      if (room.queue.length + items.length > QUEUE_MAX) return ack({ error: `Listede en fazla ${QUEUE_MAX} video olabilir.` });
      room.queue.push(...items);
      if (!room.source) playNext(room, user); // boş odada ilk eklenen hemen açılır
      publish(room);
      d.systemMessage(room, items.length > 1 ? `➕ ${user.name} listeye ${items.length} video ekledi.` : `➕ ${user.name} listeye ekledi: ${items[0].source.title}`);
      ack({ ok: true, added: items.length });
    });

    const withItem = (event, run) =>
      socket.on(event, (payload, ack) => {
        ack = fn(ack);
        const c = guard(ack, DENIED);
        if (!c) return;
        if (!d.limit(c.user, 'queue', 30, 10_000)) return ack({ error: 'Biraz yavaş 🙂' });
        const i = c.room.queue.findIndex((x) => x.id === (payload && payload.id));
        if (i < 0) return ack({ error: 'Bu video artık listede değil.' });
        const error = run(c, i, payload);
        ack(error ? { error } : { ok: true });
      });

    withItem('queue:remove', ({ room }, i) => {
      room.queue.splice(i, 1);
      if (!room.queue.length) cancelUpNext(room);
      publish(room);
    });
    withItem('queue:move', ({ room }, i, payload) => {
      const to = Math.min(room.queue.length - 1, Math.max(0, i + (payload.dir < 0 ? -1 : 1)));
      const [item] = room.queue.splice(i, 1);
      room.queue.splice(to, 0, item);
      publish(room);
    });
    withItem('queue:play', ({ room, user }, i) => {
      const item = room.queue[i];
      if (!playable(room, item)) return 'Bu dosyayı paylaşacak kişi şu an odada değil.';
      cancelUpNext(room, false);
      playItem(room, item, user);
      return null;
    });

    socket.on('queue:next', (payload, ack) => {
      ack = fn(ack);
      const c = guard(ack, DENIED);
      if (!c) return;
      if (!d.limit(c.user, 'source', 8, 30_000)) return ack({ error: 'Biraz yavaş 🙂' });
      ack(playNext(c.room, c.user) ? { ok: true } : { error: 'Listede oynatılabilecek video yok.' });
    });

    socket.on('upnext:cancel', (payload, ack) => {
      ack = fn(ack);
      const c = guard(ack, DENIED);
      if (!c) return;
      cancelUpNext(c.room);
      ack({ ok: true });
    });

    // Kontrol yetkisi olan birinin oynatıcısı videonun sonuna geldi
    socket.on('ended', (payload) => {
      const c = guard(() => {}, DENIED);
      if (!c || !c.room.source || !payload || payload.sourceId !== c.room.source.id) return;
      scheduleNext(c.room);
    });
  }

  return { register, publish, cancelUpNext };
}

module.exports = { createQueue, cleanQueue };
