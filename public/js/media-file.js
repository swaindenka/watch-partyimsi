/*
 * Yerel video dosyasının içine bakar (MKV/WebM ve MP4): hangi ses ve altyazılar var, MKV'deki metin altyazıyı çıkarır.
 * Dosya hiçbir yere gönderilmez; sadece gereken kısımları okunur. Tarayıcıya bağlı kod içermez (testler Node'da çalışır).
 */

const CHUNK = 4 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8');

// ------------------------------------------------------------------ dosya okuyucu

/** Dosyayı büyük parçalar hâlinde okuyup içinde ilerler; atlanan kısımlar okunmaz. */
class Reader {
  constructor(blob) {
    this.blob = blob;
    this.size = blob.size;
    this.base = 0; // tamponun dosyadaki başlangıcı
    this.buf = new Uint8Array(0);
    this.pos = 0; // dosyadaki konum
  }
  has(n) {
    return this.pos >= this.base && this.pos + n <= this.base + this.buf.length;
  }
  /** Konumdan itibaren en az n bayt (dosya bitiyorsa daha az) hazır olsun. */
  async need(n) {
    if (this.has(n) || this.pos >= this.size) return;
    const end = Math.min(this.size, this.pos + Math.max(n, CHUNK));
    this.buf = new Uint8Array(await this.blob.slice(this.pos, end).arrayBuffer());
    this.base = this.pos;
  }
  get offset() {
    return this.pos - this.base;
  }
  view(n) {
    return this.buf.subarray(this.offset, this.offset + n);
  }
}

// ------------------------------------------------------------------ MKV (EBML)

const ID = {
  EBML: 0x1a45dfa3, Segment: 0x18538067, Info: 0x1549a966, TimestampScale: 0x2ad7b1, Tracks: 0x1654ae6b, TrackEntry: 0xae,
  TrackNumber: 0xd7, TrackType: 0x83, CodecID: 0x86, Language: 0x22b59c, LanguageBCP47: 0x22b59d, Name: 0x536e,
  FlagDefault: 0x88, FlagForced: 0x55aa, Audio: 0xe1, Channels: 0x9f, ContentEncodings: 0x6d80, ContentEncoding: 0x6240,
  ContentCompression: 0x5034, ContentCompAlgo: 0x4254, ContentCompSettings: 0x4255, ContentEncryption: 0x5035,
  Cluster: 0x1f43b675, Timestamp: 0xe7, SimpleBlock: 0xa3, BlockGroup: 0xa0, Block: 0xa1, BlockDuration: 0x9b,
};
const MAX_HEADER = 12;

/** Öğe başlığı: { id, size (bilinmiyorsa Infinity), head } — tampon yetmiyorsa ya da bozuksa null. */
function elementAt(b, o) {
  const first = b[o];
  if (!first) return null;
  const idLen = Math.clz32(first) - 23;
  if (idLen > 4 || o + idLen >= b.length) return null;
  let id = 0;
  for (let i = 0; i < idLen; i++) id = id * 256 + b[o + i];
  const v = vint(b, o + idLen);
  return v && { id, size: v.value, head: idLen + v.len };
}

/** Değişken uzunluklu sayı (EBML). Hepsi 1 ise "bilinmiyor" demektir. */
function vint(b, o) {
  const first = b[o];
  if (!first) return null;
  const len = Math.clz32(first) - 23;
  if (o + len > b.length) return null;
  let value = first & (0xff >> len);
  let unknown = value === 0xff >> len;
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[o + i];
    unknown = unknown && b[o + i] === 0xff;
  }
  return { value: unknown ? Infinity : value, len };
}

function* children(b) {
  let o = 0;
  while (o < b.length) {
    const el = elementAt(b, o);
    if (!el) return;
    const start = o + el.head;
    const end = Math.min(b.length, start + el.size);
    yield { id: el.id, data: b.subarray(start, end) };
    o = end;
  }
}
const uint = (d) => d.reduce((n, x) => n * 256 + x, 0);
const text = (d) => utf8.decode(d).replace(/\0+$/, '');

const MKV_AUDIO = [
  [/^A_AC3/, 'ac3'], [/^A_EAC3/, 'eac3'], [/^A_DTS/, 'dts'], [/^A_TRUEHD/, 'truehd'], [/^A_MLP/, 'mlp'], [/^A_AAC/, 'aac'],
  [/^A_OPUS/, 'opus'], [/^A_VORBIS/, 'vorbis'], [/^A_FLAC/, 'flac'], [/^A_MPEG\/L3/, 'mp3'], [/^A_PCM/, 'pcm'],
];
const MKV_SUBS = { 'S_TEXT/UTF8': 'srt', 'S_TEXT/ASCII': 'srt', 'S_TEXT/ASS': 'ass', 'S_TEXT/SSA': 'ass', S_ASS: 'ass', S_SSA: 'ass', 'S_TEXT/WEBVTT': 'vtt' };

function parseTrack(data) {
  const t = { number: 0, type: 0, codecId: '', lang: 'eng', name: '', isDefault: true, forced: false, channels: 1, zlib: false, prefix: null, unsupported: false };
  let bcp = null;
  for (const c of children(data)) {
    if (c.id === ID.TrackNumber) t.number = uint(c.data);
    else if (c.id === ID.TrackType) t.type = uint(c.data);
    else if (c.id === ID.CodecID) t.codecId = text(c.data);
    else if (c.id === ID.Language) t.lang = text(c.data);
    else if (c.id === ID.LanguageBCP47) bcp = text(c.data);
    else if (c.id === ID.Name) t.name = text(c.data);
    else if (c.id === ID.FlagDefault) t.isDefault = uint(c.data) === 1;
    else if (c.id === ID.FlagForced) t.forced = uint(c.data) === 1;
    else if (c.id === ID.Audio) for (const a of children(c.data)) if (a.id === ID.Channels) t.channels = uint(a.data);
    if (c.id !== ID.ContentEncodings) continue;
    for (const enc of children(c.data)) {
      if (enc.id !== ID.ContentEncoding) continue;
      for (const e of children(enc.data)) {
        if (e.id === ID.ContentEncryption) t.unsupported = true;
        if (e.id !== ID.ContentCompression) continue;
        let algo = 0;
        let settings = new Uint8Array(0);
        for (const x of children(e.data)) {
          if (x.id === ID.ContentCompAlgo) algo = uint(x.data);
          if (x.id === ID.ContentCompSettings) settings = x.data.slice();
        }
        if (algo === 0) t.zlib = true;
        else if (algo === 3) t.prefix = settings;
        else t.unsupported = true;
      }
    }
  }
  if (bcp) t.lang = bcp;
  return t;
}

/** Tracks ve zaman ölçeği (ilk kümeden önce durur). */
async function mkvHeader(blob) {
  const r = new Reader(blob);
  let scale = 1_000_000;
  for (let guard = 0; guard < 10_000 && r.pos < r.size; guard++) {
    await r.need(MAX_HEADER);
    const el = elementAt(r.buf, r.offset);
    if (!el) return null;
    if (el.id === ID.Cluster) return null;
    r.pos += el.head;
    if (el.id === ID.Segment) continue; // içine gir
    if ((el.id === ID.Info || el.id === ID.Tracks) && el.size < 64 * 1024 * 1024) {
      await r.need(el.size);
      const data = r.view(el.size);
      if (el.id === ID.Tracks) {
        const tracks = [...children(data)].filter((c) => c.id === ID.TrackEntry).map((c) => parseTrack(c.data));
        return { scale, tracks };
      }
      for (const c of children(data)) if (c.id === ID.TimestampScale) scale = uint(c.data);
    }
    r.pos += el.size;
  }
  return null;
}

function mkvInfo({ tracks }) {
  const audio = tracks
    .filter((t) => t.type === 2)
    .map((t, index) => ({
      index,
      codec: (MKV_AUDIO.find(([re]) => re.test(t.codecId)) || [null, t.codecId.replace(/^A_/, '').toLowerCase()])[1],
      channels: t.channels, lang: t.lang, name: t.name, isDefault: t.isDefault,
    }));
  const subs = tracks
    .filter((t) => t.type === 17)
    .map((t) => ({ number: t.number, format: t.unsupported ? null : MKV_SUBS[t.codecId] || null, lang: t.lang, name: t.name, isDefault: t.isDefault, forced: t.forced }));
  return { container: 'mkv', audio, subs };
}

// ------------------------------------------------------------------ MP4

const MP4_AUDIO = { 'ac-3': 'ac3', 'ec-3': 'eac3', mlpa: 'truehd', mp4a: 'aac', Opus: 'opus', fLaC: 'flac', '.mp3': 'mp3' };
const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

function* boxes(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 0;
  while (o + 8 <= b.length) {
    let size = v.getUint32(o);
    let head = 8;
    if (size === 1 && o + 16 <= b.length) {
      size = Number(v.getBigUint64(o + 8));
      head = 16;
    } else if (size === 0) size = b.length - o;
    if (size < head) return;
    yield { type: fourcc(b, o + 4), data: b.subarray(o + head, Math.min(b.length, o + size)) };
    o += size;
  }
}
function box(b, ...path) {
  let d = b;
  for (const type of path) {
    const found = [...boxes(d)].find((x) => x.type === type);
    if (!found) return null;
    d = found.data;
  }
  return d;
}

async function mp4Info(blob) {
  const r = new Reader(blob);
  for (let guard = 0; guard < 1000 && r.pos + 8 <= r.size; guard++) {
    r.buf = new Uint8Array(await blob.slice(r.pos, r.pos + 16).arrayBuffer());
    const v = new DataView(r.buf.buffer);
    let size = v.getUint32(0);
    if (size === 1 && r.buf.length === 16) size = Number(v.getBigUint64(8));
    else if (size === 0) size = r.size - r.pos;
    if (size < 8) return null;
    if (fourcc(r.buf, 4) === 'moov' && size < 256 * 1024 * 1024) {
      const all = new Uint8Array(await blob.slice(r.pos, r.pos + size).arrayBuffer());
      const audio = [];
      for (const { type, data } of boxes(box(all, 'moov'))) {
        if (type !== 'trak') continue;
        const hdlr = box(data, 'mdia', 'hdlr');
        const stsd = box(data, 'mdia', 'minf', 'stbl', 'stsd');
        if (!hdlr || !stsd || fourcc(hdlr, 8) !== 'soun') continue;
        const cc = fourcc(stsd, 12);
        audio.push({ index: audio.length, codec: MP4_AUDIO[cc] || (/^dts/.test(cc) ? 'dts' : cc.trim()), channels: 0, lang: '', name: '', isDefault: !audio.length });
      }
      return { container: 'mp4', audio, subs: [] };
    }
    r.pos += size;
  }
  return null;
}

/**
 * Dosyadaki ses ve altyazılar; tanınmayan dosyada null.
 * @returns {Promise<{container, audio: object[], subs: {number, format: 'srt'|'ass'|'vtt'|null, lang, name}[]}|null>}
 *          format null: görüntü tabanlı (PGS/VobSub) ya da desteklenmeyen altyazı
 */
export async function probeFile(blob) {
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  if (head.length < 12) return null;
  if (uint(head.subarray(0, 4)) === ID.EBML) {
    const h = await mkvHeader(blob);
    return h && mkvInfo(h);
  }
  return ['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(fourcc(head, 4)) ? mp4Info(blob) : null;
}

// ------------------------------------------------------------------ altyazı çıkarma

async function inflate(data) {
  return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
}

const escapeVtt = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** ASS satırı: "sıra,katman,stil,ad,sol,sağ,dikey,efekt,metin" → düz metin (şekil çizimleri atılır). */
function assText(line) {
  const body = line.split(',').slice(8).join(',');
  if (/\{[^}]*\\p[1-9]/.test(body)) return '';
  return escapeVtt(body.replace(/\{[^}]*\}/g, '').replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' '));
}

const stamp = (ms) => {
  const t = Math.max(0, Math.round(ms));
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(t / 3600000))}:${p(Math.floor(t / 60000) % 60)}:${p(Math.floor(t / 1000) % 60)}.${p(t % 1000, 3)}`;
};

/**
 * MKV içindeki metin altyazıyı WebVTT olarak çıkarır. Dosya baştan sona taranır (yalnızca bu bilgisayarda).
 * @param {(oran: number) => void} [onProgress]  0..1
 * @param {AbortSignal} [signal]
 */
export async function extractSubtitle(blob, trackNumber, { onProgress, signal } = {}) {
  const h = await mkvHeader(blob);
  const track = h && h.tracks.find((t) => t.number === trackNumber && t.type === 17);
  const format = track && !track.unsupported ? MKV_SUBS[track.codecId] : null;
  if (!format) throw new Error('Bu altyazı türü metin olarak alınamıyor.');
  const cues = [];
  const r = new Reader(blob);
  const toMs = h.scale / 1e6;
  let clusterTime = 0;
  let reported = -1;

  const addBlock = async (data, durationTicks) => {
    const tn = vint(data, 0);
    if (!tn || tn.value !== trackNumber) return;
    const rel = ((data[tn.len] << 8) | data[tn.len + 1]) << 16 >> 16;
    let payload = data.slice(tn.len + 3);
    if (track.zlib) payload = await inflate(payload);
    if (track.prefix) payload = new Uint8Array([...track.prefix, ...payload]);
    const raw = text(payload).replace(/\r\n?/g, '\n');
    const body = (format === 'ass' ? assText(raw) : raw).replace(/\n{2,}/g, '\n').trim();
    if (!body) return;
    const start = (clusterTime + rel) * toMs;
    cues.push({ start, end: durationTicks == null ? null : start + durationTicks * toMs, body });
  };

  while (r.pos < r.size) {
    if (signal && signal.aborted) throw new DOMException('İptal edildi', 'AbortError');
    if (!r.has(MAX_HEADER)) {
      await r.need(MAX_HEADER);
      const pct = Math.floor((r.pos / r.size) * 100);
      if (onProgress && pct !== reported) onProgress((reported = pct) / 100);
    }
    const el = elementAt(r.buf, r.offset);
    if (!el) break; // bozuk / yarım dosya: buraya kadar bulunanlar yeter
    r.pos += el.head;
    if (el.id === ID.Segment || el.id === ID.Cluster) continue; // içine gir
    if (el.size === Infinity) break;
    if (el.id === ID.Timestamp) {
      if (!r.has(el.size)) await r.need(el.size);
      clusterTime = uint(r.view(el.size));
    } else if ((el.id === ID.BlockGroup || el.id === ID.SimpleBlock) && el.size < 1024 * 1024) {
      // Altyazı blokları küçüktür; büyük olanlar görüntüdür, okumadan geçilir
      if (!r.has(el.size)) await r.need(el.size);
      const data = r.view(el.size);
      if (el.id === ID.SimpleBlock) await addBlockIfOurs(data, null);
      else {
        let block = null;
        let duration = null;
        for (const c of children(data)) {
          if (c.id === ID.Block) block = c.data;
          else if (c.id === ID.BlockDuration) duration = uint(c.data);
        }
        if (block) await addBlockIfOurs(block, duration);
      }
    }
    r.pos += el.size;
  }
  function addBlockIfOurs(data, duration) {
    const tn = vint(data, 0);
    return tn && tn.value === trackNumber ? addBlock(data, duration) : null;
  }

  cues.sort((a, b) => a.start - b.start);
  const seen = new Set();
  const out = ['WEBVTT'];
  cues.forEach((c, i) => {
    // Süresi yazılmamışsa sonraki satıra kadar (en fazla 5 sn)
    const next = cues[i + 1];
    const end = c.end ?? Math.min(c.start + 5000, next ? Math.max(next.start, c.start + 500) : Infinity);
    const line = `${stamp(c.start)} --> ${stamp(end)}\n${c.body}`;
    if (end <= c.start || seen.has(line)) return; // aynı satırın gölge/kenarlık katmanları tekrar yazılmasın
    seen.add(line);
    out.push(line);
  });
  if (out.length === 1) throw new Error('Bu altyazıda hiç satır bulunamadı.');
  if (onProgress) onProgress(1);
  return `${out.join('\n\n')}\n`;
}

// ------------------------------------------------------------------ adlar

const ISO_B = { ger: 'de', fre: 'fr', dut: 'nl', gre: 'el', chi: 'zh', cze: 'cs', rum: 'ro', per: 'fa', slo: 'sk', alb: 'sq', arm: 'hy', geo: 'ka', ice: 'is', mac: 'mk', may: 'ms' };
/** "tur", "ger", "pt-BR" → "tr", "de", "pt" */
export function shortLang(code) {
  const c = String(code || '').toLowerCase().split('-')[0];
  if (!c || c === 'und') return '';
  try {
    return ISO_B[c] || new Intl.Locale(c).language;
  } catch {
    return '';
  }
}
export function langName(code) {
  const c = shortLang(code);
  if (!c) return 'Dili belirtilmemiş';
  return new Intl.DisplayNames(['tr'], { type: 'language' }).of(c);
}
