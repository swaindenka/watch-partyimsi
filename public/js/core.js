/* Ortak durum, sunucu bağlantısı ve küçük yardımcılar. Başka hiçbir modülü içe aktarmaz. */

export const $ = (sel) => document.querySelector(sel);

// ------------------------------------------------------------------ durum
export const state = {
  roomId: null,
  name: '',
  me: null,
  hostId: null,
  hostHash: null, // sahibin / yayıncının özeti: sunucu yeniden başlarsa odayı geri kurarken gönderilir
  sharerHash: null,
  bootId: null, // sunucunun çalışma kimliği (değiştiyse yeniden başlamış)
  password: null, // oda şifresi (odadakiler görür)
  messages: [], // son mesajlar (geri yükleme için)
  queue: [], // sıradaki videolar
  controlMode: 'everyone',
  users: [],
  source: null,
  pb: null, // { playing, time, updatedAt (sunucu ms) }
  clockOffset: 0, // sunucuSaati - yerelSaat (ms)
  clockRtt: Infinity,
  player: null,
  playerSourceId: null,
  subtitle: null, // odada paylaşılan altyazı: { id, sourceId, label, vtt, by }
  subtitleHidden: false, // kişisel tercih: altyazıyı sadece kendi ekranında gizle
  subtitleLang: 'tr', // odanın altyazı dili (otomatik arama bu dilde yapılır)
  features: {}, // sunucunun açık özellikleri: { opensubtitles }
  languages: {}, // dil kodu -> Türkçe adı
  blocked: false,
  lastPlayAttempt: 0,
  lastHardSeek: 0,
  replaced: false,
  joining: false,
  playerError: null, // oynatıcı hata verdiyse mesajı
  lastDrift: null, // son ölçülen senkron farkı (sn)
  waitForAll: true, // oda ayarı: yavaş olanı bekle
  statusSent: null, // sunucuya en son bildirilen durum
  bufferingSince: 0,
  audioWarned: false,
  // canlı paylaşım
  sharerId: null, // yayını yapan kullanıcının kimliği (odadan)
  liveRole: null, // 'sharer' | 'viewer' | null
  broadcaster: null,
  receiver: null,
  liveState: null, // izleyicinin bağlantı durumu
  claimingAt: 0,
};

// Bu sekmede seçilen dosyalar (ad + boyut → File). Listeye eklenen bölümler sırası gelince tekrar sorulmadan açılır.
export const fileKey = (x) => `${x.name ?? x.title}|${x.size}`;
export const localFiles = new Map(); // herkes kendi kopyasını oynatır
export const liveFiles = new Map(); // canlı paylaştıklarım
export const rememberFile = (map, file) => map.set(fileKey(file), file);
export const fileFor = (map, source) => map.get(fileKey(source)) || null;

export const clientId = getClientId();
export const socket = io({ autoConnect: false, transports: ['websocket', 'polling'] });

function getClientId() {
  // sessionStorage: sekmeye özel, sayfa yenilense de kalır (oda sahipliği korunur).
  let id = sessionStorage.getItem('wp:clientId');
  if (!id) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    sessionStorage.setItem('wp:clientId', id);
  }
  return id;
}

export function newRoomCode() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export const serverNow = () => Date.now() + state.clockOffset;
export const isHost = () => state.me && state.hostId === state.me.id;
export const canControl = () => state.controlMode === 'everyone' || isHost();

export function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return (h ? `${h}:` : '') + `${mm}:${String(s).padStart(2, '0')}`;
}

export function fmtSize(bytes) {
  if (!bytes && bytes !== 0) return '';
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(2)} GB` : `${(bytes / 1024 ** 2).toFixed(0)} MB`;
}

export function showOverlay(sel) {
  for (const id of ['#placeholder', '#filePrompt', '#livePrompt', '#errorOverlay', '#unlockOverlay', '#replacedOverlay']) {
    $(id).hidden = id !== sel;
  }
}

export function showError(text) {
  state.playerError = text;
  $('#errorText').textContent = text;
  showOverlay('#errorOverlay');
}

/** Odanın durumuna göre videonun şu an olması gereken saniye. */
export function expectedTime() {
  const pb = state.pb;
  if (!pb) return 0;
  let t = pb.playing ? pb.time + (serverNow() - pb.updatedAt) / 1000 : pb.time;
  const dur = state.player && state.player.getDuration();
  if (dur) t = Math.min(t, dur);
  return Math.max(0, t);
}

export function emit(event, payload) {
  socket.emit(event, payload, (res) => {
    if (res && res.error) toast(`⚠️ ${res.error}`);
  });
}

export function colorFor(id) {
  let h = 0;
  for (const ch of id || '') h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 55% 45%)`;
}

/** Üzerinde düğme olan bildirim (ör. "kaldığın yerden devam"). */
export function actionToast(text, buttonText, onClick, ms = 15000) {
  const box = $('#room').hidden ? null : $('#toasts');
  if (!box) return;
  const el = document.createElement('div');
  el.className = 'toast action';
  const span = document.createElement('span');
  span.textContent = text;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'primary tiny';
  btn.textContent = buttonText;
  btn.addEventListener('click', () => {
    el.remove();
    onClick();
  });
  el.append(span, btn);
  box.append(el);
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 400);
}

export function toast(text, ms = 3500) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  const box = $('#room').hidden ? null : $('#toasts');
  if (!box) return;
  box.append(el);
  while (box.children.length > 4) box.firstChild.remove();
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 400);
}
