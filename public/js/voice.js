/*
 * Sesli sohbet. Herkes birbirine doğrudan bağlanır (WebRTC); ses sunucudan geçmez.
 * Yeni katılan, sohbettekilerin hepsine teklif gönderir; böylece iki taraf aynı anda teklif vermez.
 * Mesajlar: offer / answer / ice { n } — n: bağlantı denemesinin numarası (eski denemenin mesajları karışmasın).
 */
import { $, state, socket, toast } from './core.js';

const RETRY_MS = 12_000;
const voice = { on: false, joining: false, muted: false, stream: null, peers: new Map() }; // peers: kullanıcı kimliği → bağlantı

const iceServers = () => (state.features.rtc && state.features.rtc.iceServers) || [];
const send = (to, data) => socket.connected && socket.emit('voice:rtc', { to, data });
const inVoice = (id) => state.users.some((u) => u.id === id && u.voice);
export const voiceSupported = Boolean(window.RTCPeerConnection && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);

function closePeer(id) {
  const p = voice.peers.get(id);
  if (!p) return;
  voice.peers.delete(id);
  clearTimeout(p.timer);
  p.pc.onicecandidate = null;
  p.pc.ontrack = null;
  p.pc.onconnectionstatechange = null;
  p.pc.close();
  p.audio.srcObject = null;
}

function openPeer(id, n, offerer) {
  closePeer(id);
  const pc = new RTCPeerConnection({ iceServers: iceServers() });
  const peer = { pc, n, offerer, pending: [], audio: new Audio(), timer: null };
  peer.audio.autoplay = true;
  voice.peers.set(id, peer);
  for (const t of voice.stream.getTracks()) pc.addTrack(t, voice.stream);
  pc.onicecandidate = (e) => e.candidate && send(id, { type: 'ice', n, candidate: e.candidate.toJSON() });
  pc.ontrack = (e) => {
    peer.audio.srcObject = new MediaStream([e.track]);
    peer.audio.play().catch(() => {});
  };
  // Bağlantıyı kuran taraf (teklifi veren) koparsa yeniden dener
  const retry = (ms) => {
    clearTimeout(peer.timer);
    peer.timer = setTimeout(() => {
      if (voice.peers.get(id) !== peer || pc.connectionState === 'connected') return;
      if (voice.on && inVoice(id)) offerTo(id);
      else closePeer(id);
    }, ms);
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') clearTimeout(peer.timer);
    else if (offerer && pc.connectionState === 'failed') retry(1500);
    else if (offerer && pc.connectionState === 'disconnected') retry(6000);
    renderVoice();
  };
  if (offerer) retry(RETRY_MS);
  return peer;
}

async function offerTo(id) {
  const peer = openPeer(id, Math.floor(Math.random() * 2 ** 31), true);
  try {
    await peer.pc.setLocalDescription(await peer.pc.createOffer());
    if (voice.peers.get(id) === peer) send(id, { type: 'offer', n: peer.n, sdp: peer.pc.localDescription.sdp });
  } catch {
    if (voice.peers.get(id) === peer) closePeer(id);
  }
}

async function onSignal({ from, data } = {}) {
  if (!voice.on || !data) return;
  let peer = voice.peers.get(from);
  try {
    if (data.type === 'offer') {
      peer = openPeer(from, data.n, false);
      await peer.pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
      await peer.pc.setLocalDescription(await peer.pc.createAnswer());
      if (voice.peers.get(from) === peer) send(from, { type: 'answer', n: data.n, sdp: peer.pc.localDescription.sdp });
    } else if (!peer || peer.n !== data.n) {
      return;
    } else if (data.type === 'answer') {
      await peer.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
    } else if (data.type === 'ice') {
      if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.candidate);
      else peer.pending.push(data.candidate);
      return;
    }
    for (const c of peer.pending.splice(0)) await peer.pc.addIceCandidate(c).catch(() => {});
  } catch {
    if (peer && voice.peers.get(from) === peer && !peer.offerer) closePeer(from);
  }
}
socket.on('voice:rtc', onSignal);

function announce() {
  return new Promise((resolve) => {
    socket.emit('voice:join', { muted: voice.muted }, (res) => {
      if (!res || res.error) toast(`⚠️ ${(res && res.error) || 'Sesli sohbete katılınamadı.'}`);
      else for (const id of res.peers) offerTo(id);
      resolve(Boolean(res && res.ok));
    });
  });
}

async function joinVoice() {
  if (voice.on || voice.joining) return;
  voice.joining = true;
  renderVoice();
  const roomId = state.roomId;
  try {
    // Yankı önleme: hoparlörden çıkan film sesi arkadaşlara geri gitmesin (kulaklık en iyisi)
    voice.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (state.roomId !== roomId || !state.me) return stopMic(); // izin beklenirken odadan çıkıldı
    voice.on = true;
    applyMute();
    if (!(await announce())) return leaveVoice();
    toast('🎙️ Sesli sohbettesin. Kulaklık takarsan film sesi arkadaşlarına yankı yapmaz.', 6000);
  } catch (err) {
    stopMic();
    toast(
      err && err.name === 'NotAllowedError'
        ? '⚠️ Mikrofon izni verilmedi. Adres çubuğundaki kilit simgesinden izin verebilirsin.'
        : '⚠️ Mikrofon açılamadı.',
      7000
    );
  } finally {
    voice.joining = false;
    renderVoice();
  }
}

function stopMic() {
  if (voice.stream) for (const t of voice.stream.getTracks()) t.stop();
  voice.stream = null;
  voice.on = false;
}

export function leaveVoice() {
  if (voice.on && socket.connected) socket.emit('voice:leave');
  for (const id of [...voice.peers.keys()]) closePeer(id);
  stopMic();
  renderVoice();
}

/** Sunucu bağlantısı yenilendi: yeni kimlikle tekrar katıl. */
export function rejoinVoice() {
  if (!voice.on) return;
  for (const id of [...voice.peers.keys()]) closePeer(id);
  announce().then((ok) => !ok && leaveVoice());
}

/** Odadaki kişiler değişti: sohbetten ayrılanların bağlantısını kapat. */
export function syncVoicePeers() {
  for (const id of [...voice.peers.keys()]) if (!inVoice(id)) closePeer(id);
  renderVoice();
}

function applyMute() {
  if (voice.stream) for (const t of voice.stream.getAudioTracks()) t.enabled = !voice.muted;
}

export function renderVoice() {
  const btn = $('#voiceBtn');
  btn.hidden = !voiceSupported;
  btn.disabled = voice.joining;
  btn.textContent = voice.on ? '📴 Sesten ayrıl' : voice.joining ? '🎙️ İzin bekleniyor…' : '🎙️ Sesli sohbet';
  btn.classList.toggle('active', voice.on);
  const mute = $('#voiceMuteBtn');
  mute.hidden = !voice.on;
  mute.textContent = voice.muted ? '🔇 Mikrofonun kapalı' : '🎙️ Mikrofonun açık';
  mute.setAttribute('aria-pressed', String(voice.muted));
}

$('#voiceBtn').addEventListener('click', () => (voice.on ? leaveVoice() : joinVoice()));
$('#voiceMuteBtn').addEventListener('click', () => {
  voice.muted = !voice.muted;
  applyMute();
  socket.emit('voice:mute', { muted: voice.muted });
  renderVoice();
});

// Konuşan kişinin adını listede parlat
setInterval(() => {
  if (!voice.on) return;
  for (const [id, p] of voice.peers) {
    const r = p.pc.getReceivers()[0];
    const src = r && r.getSynchronizationSources ? r.getSynchronizationSources()[0] : null;
    const li = $('#userList').querySelector(`[data-user="${id}"]`);
    if (li) li.classList.toggle('speaking', Boolean(src && src.audioLevel > 0.02));
  }
}, 300);

export const voiceState = voice;
