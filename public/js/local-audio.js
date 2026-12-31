/*
 * Yerel dosyanın sesini bu bilgisayarda düzeltir: tarayıcının çözemediği ses (AC3, DTS, TrueHD…) ffmpeg.wasm ile
 * 30 saniyelik parçalar hâlinde Opus'a çevrilir ve videoya kilitli çalan ayrı bir ses öğesine eklenir.
 * Dosya hiçbir yere gönderilmez; sadece izlenen yerin çevresi çevrilir (bütün filmi beklemek gerekmez).
 */
import { probeFile } from './media-file.js';

const CHUNK = 30; // sn
const AHEAD = 4; // izlenen yerden sonra hazır tutulan parça sayısı
const KEEP = 12; // bundan uzaktaki parçalar bellekten atılır
const PREROLL = 0.2; // parça başındaki kodlayıcı ısınması duyulmasın diye fazladan çevrilip kesilen kısım
const MIME = 'audio/webm; codecs="opus"';

export const localAudioSupported = () => Boolean(window.MediaSource && MediaSource.isTypeSupported(MIME) && window.WebAssembly);

const UNPLAYABLE = { ac3: 'ac-3', eac3: 'ec-3', dts: 'dtsc', truehd: 'mlpa', mlp: 'mlpa' };
/** Bu tarayıcı bu ses biçimini kesin olarak çalamıyor mu? */
export function cannotPlay(codec) {
  const id = UNPLAYABLE[codec];
  return Boolean(id) && !document.createElement('video').canPlayType(`video/mp4; codecs="${id}"`);
}

const infos = new WeakMap(); // File → probeFile sonucu
/** Dosyadaki ses ve altyazılar (bir kez okunur); okunamazsa null. */
export function fileInfo(file) {
  if (!infos.has(file)) infos.set(file, probeFile(file).catch(() => null));
  return infos.get(file);
}

// ------------------------------------------------------------------ ffmpeg (sayfada tek kopya, işler sırayla)

const engine = {
  ff: null,
  mounted: null,
  chain: Promise.resolve(),
  log: [],
  async start() {
    if (this.ff) return;
    if (!window.FFmpegWASM) {
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = '/vendor/ffmpeg/ffmpeg.js';
        s.onload = resolve;
        s.onerror = () => {
          s.remove();
          reject(new Error('Ses düzeltici indirilemedi.'));
        };
        document.head.append(s);
      });
    }
    const ff = new window.FFmpegWASM.FFmpeg();
    ff.on('log', ({ message }) => {
      this.log.push(message);
      if (this.log.length > 40) this.log.shift();
    });
    try {
      const base = `${window.location.origin}/vendor/ffmpeg/ffmpeg-core`;
      await ff.load({ coreURL: `${base}.js`, wasmURL: `${base}.wasm` });
      await ff.createDir('/in');
    } catch {
      ff.terminate();
      throw new Error('Ses düzeltici başlatılamadı.');
    }
    this.ff = ff;
    this.mounted = null;
  },
  stop() {
    if (this.ff) this.ff.terminate();
    this.ff = null;
    this.mounted = null;
  },
  /** Komutu dosya üzerinde çalıştırır, çıktıyı döndürür. Hata olursa ffmpeg'i sıfırlayıp bir kez daha dener. */
  run(file, args, stillWanted) {
    const job = this.chain.then(async () => {
      for (let attempt = 0; ; attempt++) {
        if (!stillWanted()) return null;
        try {
          await this.start();
          if (this.mounted !== file) {
            if (this.mounted) await this.ff.unmount('/in');
            this.mounted = null;
            await this.ff.mount('WORKERFS', { blobs: [{ name: 'video', data: file }] }, '/in');
            this.mounted = file;
          }
          this.log = [];
          const code = await this.ff.exec(['-v', 'error', ...args, '-y', '/out.webm']);
          if (code !== 0) throw new Error(this.log.slice(-2).join(' ') || `ffmpeg ${code}`);
          const out = await this.ff.readFile('/out.webm');
          await this.ff.deleteFile('/out.webm');
          return out;
        } catch (err) {
          this.stop();
          if (attempt >= 1) throw err instanceof Error ? err : new Error(String(err));
        }
      }
    });
    this.chain = job.catch(() => {});
    return job;
  },
};

// ------------------------------------------------------------------ bir dosyanın sesi

export class LocalAudio {
  /**
   * @param {File} file
   * @param {number} track      kaçıncı ses (0'dan başlar)
   * @param {number} duration   videonun süresi (sn)
   * @param {() => number} getTime
   */
  constructor({ file, track, codec, duration, getTime, onError }) {
    Object.assign(this, { file, track, codec, duration, getTime, onError });
    this.chunks = new Map(); // parça no → 'work' | 'done'
    this.count = Math.max(1, Math.ceil(duration / CHUNK));
    this.working = false;
    this.started = false; // en az bir parça hazır oldu
    this.failed = false;
    this.closed = false;
    this.audio = document.createElement('audio');
    this.audio.preload = 'auto';
    this.media = new MediaSource();
    this.url = URL.createObjectURL(this.media);
    this.audio.src = this.url;
    this.media.addEventListener(
      'sourceopen',
      () => {
        this.media.duration = duration;
        this.buffer = this.media.addSourceBuffer(MIME);
        this.pump();
      },
      { once: true }
    );
    this.timer = setInterval(() => this.pump(), 500);
  }

  /** t anında çalınacak ses hazır mı? */
  covers(t) {
    const b = this.audio.buffered;
    for (let i = 0; i < b.length; i++) {
      if (t >= b.start(i) - 0.05 && (t + 0.3 <= b.end(i) || b.end(i) >= this.duration - 1)) return true;
    }
    // Ses videodan kısaysa sonrasında çalınacak bir şey yok: o parça çevrilmişse "hazır" say
    return this.chunks.get(Math.floor(t / CHUNK)) === 'done';
  }

  /** Bir parçayı çevir (Opus/WebM); pre: parçadan önce kaç saniye fazladan var. */
  async render(i) {
    const start = i * CHUNK;
    const pre = Math.min(PREROLL, start);
    const data = await engine.run(
      this.file,
      ['-ss', String(start - pre), '-i', '/in/video', '-map', `0:a:${this.track}`, '-t', String(CHUNK + pre + 0.1), '-vn', '-sn', '-dn', '-af', 'aresample=48000:async=1:first_pts=0', '-ac', '2', '-c:a', 'libopus', '-b:a', '160k', '-f', 'webm'],
      () => !this.closed && this.wanted(i)
    );
    return data && { data, start, pre };
  }

  wanted(i) {
    const now = Math.floor(this.getTime() / CHUNK);
    return i >= now - 1 && i <= now + AHEAD && i < this.count;
  }

  async pump() {
    if (this.working || this.closed || this.failed || !this.buffer) return;
    const now = Math.min(this.count - 1, Math.floor(this.getTime() / CHUNK));
    let next = null;
    for (let i = now; i <= Math.min(this.count - 1, now + AHEAD); i++) {
      if (!this.chunks.has(i)) {
        next = i;
        break;
      }
    }
    if (next === null) return;
    this.working = true;
    try {
      await this.evict(now);
      const out = await this.render(next);
      if (out && !this.closed) {
        await this.append(out);
        this.chunks.set(next, 'done');
        this.started = true;
      }
    } catch (err) {
      if (!this.closed) {
        this.failed = true;
        this.onError(err);
      }
    } finally {
      this.working = false;
    }
    if (!this.closed) this.pump();
  }

  /** Kaynak tamponunda bir işlem yapıp bitmesini bekle. */
  op(fn) {
    return new Promise((resolve, reject) => {
      const sb = this.buffer;
      const done = (e) => {
        sb.removeEventListener('updateend', done);
        sb.removeEventListener('error', done);
        if (e.type === 'error') reject(new Error('Çevrilen ses çalınamadı.'));
        else resolve();
      };
      sb.addEventListener('updateend', done);
      sb.addEventListener('error', done);
      fn(sb);
    });
  }

  append({ data, start, pre }) {
    return this.op((sb) => {
      sb.abort(); // ayrıştırıcıyı ve pencereyi sıfırla: önceki parça "açık" kaldıysa kaydırma değiştirilemez
      sb.timestampOffset = start - pre;
      sb.appendWindowEnd = start + CHUNK;
      sb.appendWindowStart = start;
      sb.appendBuffer(data);
    });
  }

  async evict(now) {
    for (const i of [...this.chunks.keys()]) {
      if (Math.abs(i - now) <= KEEP) continue;
      this.chunks.delete(i);
      await this.op((sb) => sb.remove(i * CHUNK, (i + 1) * CHUNK));
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    URL.revokeObjectURL(this.url);
  }
}
