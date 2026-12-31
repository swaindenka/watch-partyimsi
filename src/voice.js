'use strict';

/*
 * Sesli sohbet: herkes birbirine doğrudan (WebRTC) bağlanır; sunucu sadece kimin katıldığını bilir ve
 * bağlantı mesajlarını aktarır, ses sunucudan geçmez.
 */
const VOICE_MAX = 8; // herkes herkese bağlandığı için daha kalabalıkta yükleme hızı yetmez

/** @param {object} d { io, limit, broadcastMeta, relay(room, user, payload, olay, izin) } */
function createVoice(d) {
  const members = (room) => [...room.users.values()].filter((u) => u.voice);

  function register(socket, ctx, fn) {
    socket.on('voice:join', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!d.limit(user, 'voice', 10, 30_000)) return ack({ error: 'Biraz yavaş 🙂' });
      const others = members(room).filter((u) => u !== user);
      if (others.length >= VOICE_MAX) return ack({ error: `Sesli sohbet dolu (en fazla ${VOICE_MAX} kişi).` });
      user.voice = { muted: Boolean(payload && payload.muted) };
      ack({ ok: true, peers: others.map((u) => u.id) }); // yeni gelen herkese teklif gönderir
      d.broadcastMeta(room);
    });
    socket.on('voice:leave', () => {
      const c = ctx();
      if (!c || !c.user.voice) return;
      c.user.voice = null;
      d.broadcastMeta(c.room);
    });
    socket.on('voice:mute', (payload) => {
      const c = ctx();
      if (!c || !c.user.voice || !d.limit(c.user, 'voice:mute', 20, 10_000)) return;
      c.user.voice.muted = Boolean(payload && payload.muted);
      d.broadcastMeta(c.room);
    });
    socket.on('voice:rtc', (payload) => {
      const c = ctx();
      if (c) d.relay(c.room, c.user, payload, 'voice:rtc', (from, to) => Boolean(from.voice && to.voice));
    });
  }
  return { register };
}

module.exports = { createVoice, VOICE_MAX };
