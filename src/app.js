'use strict';

const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { Server } = require('socket.io');
const {
  LIMITS,
  REACTIONS,
  Room,
  randomCode,
  normalizeRoomId,
  cleanClientId,
  cleanText,
  cleanName,
  cleanTime,
  cleanSource,
  cleanSubtitle,
  allowRate,
} = require('./rooms');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

/**
 * @param {object} [options]
 * @param {number} [options.hostGraceMs]    Oda sahibi düştüğünde yetkinin devredilmeden önce beklenecek süre
 *                                          (sayfayı yenileyen sahip yetkisini kaybetmesin diye).
 * @param {number} [options.emptyRoomTtlMs] Boşalan odanın silinmeden önce bekleyeceği süre.
 */
function createApp(options = {}) {
  const opts = {
    hostGraceMs: 15_000,
    emptyRoomTtlMs: 30 * 60_000,
    ...options,
  };

  const app = express();
  const server = http.createServer(app);
  // Mesaj boyutu sınırı: en büyük mesaj paylaşılan altyazı (LIMITS.subtitleBytes) + biraz pay
  const io = new Server(server, { maxHttpBufferSize: LIMITS.subtitleBytes + 64 * 1024 });
  /** @type {Map<string, Room>} */
  const rooms = new Map();

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  app.get('/healthz', (req, res) => {
    let users = 0;
    for (const r of rooms.values()) users += r.users.size;
    res.json({ ok: true, rooms: rooms.size, users });
  });
  app.use(express.static(PUBLIC_DIR));
  // Davet linkleri: /r/<oda-kodu> -> aynı tek sayfalık uygulama
  app.get('/r/:roomId', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

  const noop = () => {};
  const fn = (ack) => (typeof ack === 'function' ? ack : noop);

  function broadcastMeta(room) {
    io.to(room.id).emit('room', room.meta());
  }

  function systemMessage(room, text) {
    const msg = room.addMessage({ id: randomCode(10), system: true, text, ts: Date.now() });
    io.to(room.id).emit('chat', msg);
  }

  function scheduleHostHandover(room) {
    clearTimeout(room.hostGraceTimer);
    room.hostGraceTimer = setTimeout(() => {
      room.hostGraceTimer = null;
      if (room.users.size === 0 || room.hasClient(room.hostClientId)) return;
      const next = room.users.values().next().value;
      room.hostClientId = next.clientId;
      broadcastMeta(room);
      systemMessage(room, `👑 ${next.name} artık oda sahibi.`);
    }, opts.hostGraceMs);
    room.hostGraceTimer.unref?.();
  }

  io.on('connection', (socket) => {
    /** Bu soketin bulunduğu oda ve kullanıcı (yoksa null). */
    function ctx() {
      const room = socket.data.roomId ? rooms.get(socket.data.roomId) : null;
      const user = room ? room.users.get(socket.id) : null;
      return user ? { room, user } : null;
    }

    function leave() {
      const c = ctx();
      socket.data.roomId = null;
      if (!c) return;
      const { room, user } = c;
      room.users.delete(socket.id);
      socket.leave(room.id);
      systemMessage(room, `${user.name} ayrıldı.`);

      if (room.users.size === 0) {
        // Kimse kalmadıysa videoyu durdur; oda bir süre daha yaşasın (geri dönenler için).
        room.setPlayback(false, room.currentTime());
        clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = null;
        clearTimeout(room.cleanupTimer);
        room.cleanupTimer = setTimeout(() => {
          if (room.users.size === 0) rooms.delete(room.id);
        }, opts.emptyRoomTtlMs);
        room.cleanupTimer.unref?.();
        return;
      }

      if (room.isHost(user) && !room.hasClient(user.clientId)) scheduleHostHandover(room);
      broadcastMeta(room);
    }

    // Saat senkronizasyonu (istemci, sunucu saatiyle arasındaki farkı ölçer)
    socket.on('time', (ack) => fn(ack)(Date.now()));

    socket.on('join', (payload, ack) => {
      ack = fn(ack);
      const roomId = normalizeRoomId(payload && payload.roomId);
      if (!roomId) return ack({ error: 'Geçersiz oda kodu.' });
      if (socket.data.roomId) leave();

      let room = rooms.get(roomId);
      if (!room) {
        room = new Room(roomId);
        rooms.set(roomId, room);
      }
      const clientId = cleanClientId(payload.clientId) || randomCode(16);

      // Aynı tarayıcı sekmesinden eski bağlantı kaldıysa (yeniden bağlanma / sekme kopyası) onu çıkar.
      for (const [sid, u] of room.users) {
        if (u.clientId !== clientId) continue;
        room.users.delete(sid);
        const old = io.sockets.sockets.get(sid);
        if (old) {
          old.data.roomId = null;
          old.leave(roomId);
          old.emit('replaced');
        }
      }

      if (room.users.size >= LIMITS.usersPerRoom) return ack({ error: 'Oda dolu.' });

      clearTimeout(room.cleanupTimer);
      room.cleanupTimer = null;

      const user = { id: randomCode(10), clientId, name: cleanName(payload.name), recent: [] };
      room.users.set(socket.id, user);

      if (!room.hostClientId || (!room.hasClient(room.hostClientId) && !room.hostGraceTimer)) {
        room.hostClientId = clientId;
      }
      if (room.isHost(user) && room.hostGraceTimer) {
        clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = null;
      }

      socket.data.roomId = roomId;
      socket.join(roomId);
      ack({
        ok: true,
        you: { id: user.id, name: user.name },
        room: room.snapshot(),
        messages: room.messages,
        reactions: REACTIONS,
      });
      systemMessage(room, `${user.name} odaya katıldı.`);
      broadcastMeta(room);
    });

    socket.on('leave', (ack) => {
      leave();
      fn(ack)({ ok: true });
    });

    socket.on('source', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!room.canControl(user)) return ack({ error: 'Videoyu sadece oda sahibi değiştirebilir.' });
      const source = cleanSource(payload);
      if (!source) return ack({ error: 'Geçersiz video kaynağı.' });

      room.source = source;
      room.subtitle = null; // altyazı videoya özeldir
      room.setPlayback(false, 0);
      io.to(room.id).emit('source', {
        source,
        playback: room.playback,
        serverNow: Date.now(),
        by: user.name,
        byId: user.id,
      });
      systemMessage(room, `🎬 ${user.name} yeni video açtı: ${source.title}`);
      ack({ ok: true, source });
    });

    for (const action of ['play', 'pause', 'seek']) {
      socket.on(action, (payload, ack) => {
        ack = fn(ack);
        const c = ctx();
        if (!c) return ack({ error: 'Odada değilsin.' });
        const { room, user } = c;
        if (!room.source) return ack({ error: 'Önce bir video seçin.' });
        if (!room.canControl(user)) {
          // Yetkisiz kullanıcının oynatıcısını odanın durumuna geri döndür.
          socket.emit('playback', { playback: room.playback, serverNow: Date.now() });
          return ack({ error: 'Kontrol şu an sadece oda sahibinde.' });
        }
        const time = cleanTime(payload && payload.time);
        if (time === null) return ack({ error: 'Geçersiz zaman.' });

        const playing = action === 'play' ? true : action === 'pause' ? false : room.playback.playing;
        room.setPlayback(playing, time);
        io.to(room.id).emit('playback', {
          playback: room.playback,
          serverNow: Date.now(),
          action,
          by: user.name,
          byId: user.id,
        });
        ack({ ok: true });
      });
    }

    socket.on('subtitle', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!room.canControl(user)) return ack({ error: 'Altyazıyı şu an sadece oda sahibi ekleyebilir.' });
      if (!room.source) return ack({ error: 'Önce bir video seçin.' });
      if (room.source.type === 'youtube') {
        return ack({ error: 'YouTube videolarına altyazı eklenemez; YouTube oynatıcısının kendi altyazısını (CC) kullanın.' });
      }
      if (!allowRate(user)) return ack({ error: 'Biraz yavaş 🙂' });
      const sub = cleanSubtitle(payload);
      if (sub.error) return ack({ error: sub.error });

      room.subtitle = { id: randomCode(8), sourceId: room.source.id, label: sub.label, vtt: sub.vtt, by: user.name };
      io.to(room.id).emit('subtitle', { subtitle: room.subtitle, by: user.name, byId: user.id });
      systemMessage(room, `💬 ${user.name} altyazı ekledi: ${sub.label}`);
      ack({ ok: true });
    });

    socket.on('chat', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      const text = cleanText(payload && payload.text, LIMITS.chat);
      if (!text) return ack({ error: 'Boş mesaj gönderilemez.' });
      if (!allowRate(user)) return ack({ error: 'Biraz yavaş 🙂' });
      const msg = room.addMessage({ id: randomCode(10), userId: user.id, name: user.name, text, ts: Date.now() });
      io.to(room.id).emit('chat', msg);
      ack({ ok: true });
    });

    socket.on('react', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const emoji = payload && payload.emoji;
      if (!REACTIONS.includes(emoji)) return ack({ error: 'Geçersiz tepki.' });
      if (!allowRate(c.user, 10, 4000)) return ack({ error: 'Biraz yavaş 🙂' });
      io.to(c.room.id).emit('react', { emoji, by: c.user.name, byId: c.user.id });
      ack({ ok: true });
    });

    socket.on('mode', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!room.isHost(user)) return ack({ error: 'Bunu sadece oda sahibi değiştirebilir.' });
      const mode = payload && payload.mode;
      if (mode !== 'everyone' && mode !== 'host') return ack({ error: 'Geçersiz mod.' });
      if (room.controlMode !== mode) {
        room.controlMode = mode;
        broadcastMeta(room);
        systemMessage(
          room,
          mode === 'host' ? `🔒 Kontrol artık sadece ${user.name} (oda sahibi) üzerinde.` : '🔓 Artık herkes kontrol edebilir.'
        );
      }
      ack({ ok: true });
    });

    socket.on('transfer', (payload, ack) => {
      ack = fn(ack);
      const c = ctx();
      if (!c) return ack({ error: 'Odada değilsin.' });
      const { room, user } = c;
      if (!room.isHost(user)) return ack({ error: 'Bunu sadece oda sahibi yapabilir.' });
      const target = room.findUserByPublicId(payload && payload.userId);
      if (!target) return ack({ error: 'Kullanıcı bulunamadı.' });
      room.hostClientId = target.clientId;
      broadcastMeta(room);
      systemMessage(room, `👑 ${target.name} artık oda sahibi.`);
      ack({ ok: true });
    });

    socket.on('disconnect', leave);
  });

  return {
    app,
    server,
    io,
    rooms,
    listen(port, host) {
      return new Promise((resolve) => server.listen(port, host, () => resolve(server.address())));
    },
    close() {
      for (const r of rooms.values()) {
        clearTimeout(r.hostGraceTimer);
        clearTimeout(r.cleanupTimer);
      }
      return new Promise((resolve) => io.close(() => resolve()));
    },
  };
}

module.exports = { createApp };
