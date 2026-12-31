'use strict';

/*
 * Ses düzeltici: Film dosyalarındaki AC3 / E-AC3 / DTS / TrueHD sesi Chrome ve Firefox çalamaz (video sessiz oynar).
 * Link ile açılan videolarda sunucu sadece ses parçasını ffmpeg ile AAC'ye çevirir ve parça parça (HLS) yayınlar;
 * tarayıcılar bu sesi videoya kilitleyip çalar. Görüntü sunucudan geçmez, yine doğrudan linkten gelir.
 *
 * Güvenlik: Sunucu kullanıcının verdiği linki kendisi açtığı için özel/iç ağ adreslerine giden linkler reddedilir.
 * ffmpeg linki kendisi açmaz; sadece yerel link geçidini (gateway.js) okur ve ona sadece http açıktır (dosya okuma vb. kapalı).
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const dns = require('node:dns/promises');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { createGateway, isPrivateAddress } = require('./gateway');

/** Tarayıcıların (Chrome, Firefox, Safari) çalabildiği ses biçimleri; diğerleri çevrilir. */
const BROWSER_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
const SEGMENT_SECONDS = 6;
const PROBE_TIMEOUT_MS = 30_000;

/** Kullanılacak ffmpeg: FFMPEG_PATH > npm'deki hazır paket (ffmpeg-static) > sistemdeki ffmpeg */
function findFfmpeg(env = process.env) {
  if (env.FFMPEG_PATH) return env.FFMPEG_PATH;
  try {
    const p = require('ffmpeg-static');
    if (p && fs.existsSync(p)) return p;
  } catch {
    /* isteğe bağlı paket kurulmamış */
  }
  return 'ffmpeg';
}

/** `ffmpeg -i` çıktısından süre ve ses parçalarını çıkarır. */
function parseProbe(text) {
  const d = String(text).match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const duration = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + parseFloat(d[3]) : null;
  const audio = [];
  const re = /Stream #\d+:(\d+)(?:\[[^\]]*\])?(?:\(([^)]*)\))?: Audio: ([A-Za-z0-9_]+)([^\n]*)/g;
  let m;
  while ((m = re.exec(text))) {
    audio.push({ index: Number(m[1]), lang: m[2] || null, codec: m[3].toLowerCase(), isDefault: /\(default\)/.test(m[4]) });
  }
  const v = String(text).match(/Stream #\d+:\d+[^\n]*?: Video: ([A-Za-z0-9_]+)/);
  return { duration, audio, videoCodec: v ? v[1].toLowerCase() : null };
}

/** Tarayıcının çalacağı ses parçası: varsa "default" işaretli, yoksa ilk ses parçası. */
function pickAudioStream(info) {
  if (!info.audio.length) return null;
  return info.audio.find((a) => a.isDefault) || info.audio[0];
}

/** Linkin özel/iç ağa gitmediğinden emin ol (sunucu üzerinden iç ağa erişimi engeller). */
async function assertPublicUrl(urlStr, allowPrivate) {
  const u = new URL(urlStr);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Sadece http/https linkleri desteklenir.');
  if (allowPrivate) return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let addrs;
  try {
    addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  } catch {
    throw new Error('Linkin sunucusu bulunamadı.');
  }
  if (!addrs.length || addrs.some((x) => isPrivateAddress(x.address))) {
    throw new Error('Bu link özel bir ağ adresine gidiyor; güvenlik nedeniyle sunucu açmıyor.');
  }
}

/** ffmpeg çıktısını linkler (içinde erişim anahtarı olabilir) çıkarılmış satırlara böler. */
function sanitizeLines(text) {
  return String(text)
    .split('\n')
    .map((l) => l.replace(/https?:\/\/\S+/g, '[link]').trim())
    .filter(Boolean);
}

/** ffmpeg hata mesajını kısa ve linksiz hale getirir. */
function cleanError(text, exit = {}) {
  const lines = sanitizeLines(text).filter((l) => !/^(Input|Output|Stream|Duration|Metadata)\b/.test(l));
  const last = lines.slice(-2).join(' · ');
  if (/403|Forbidden/i.test(last)) return 'Video sunucusu erişimi reddetti (403). Link süreli/kişiye özel olabilir.';
  if (/404|Not Found/i.test(last)) return 'Video bulunamadı (404).';
  if (/Invalid data found when processing input/i.test(last)) return 'Linkten gelen veri tanınan bir video dosyası değil.';
  if (last) return last.slice(0, 200);
  if (exit.signal) return `ffmpeg beklenmedik şekilde kapandı (${exit.signal}).`;
  return `ffmpeg videoyu açamadı (çıkış kodu ${exit.code ?? '?'}).`;
}

/** Sunucu günlüğü için: ffmpeg çıktısının son satırları (linksiz). */
function errorDetail(text, exit = {}) {
  const tail = sanitizeLines(text).slice(-4).join(' | ');
  return `kod=${exit.code ?? '-'} sinyal=${exit.signal || '-'}${tail ? ` | ${tail.slice(0, 600)}` : ' | (ffmpeg hiçbir şey yazmadı)'}`;
}

function playlistSeconds(text) {
  let total = 0;
  for (const m of String(text).matchAll(/#EXTINF:([\d.]+)/g)) total += parseFloat(m[1]);
  return total;
}

/**
 * @param {object} opts
 * @param {string} [opts.ffmpegPath]
 * @param {boolean} [opts.allowPrivate]  Sadece geliştirme/test: yerel adreslere izin ver
 * @param {number} [opts.maxRunning]     Aynı anda çalışan çeviri sayısı (ücretsiz sunucuda 1 önerilir)
 * @param {number} [opts.maxJobs]        Diskte tutulan en fazla çeviri (eskiler silinir)
 * @param {number} [opts.readrate]       Sadece test: girdiyi gerçek zamanın bu katında oku (yavaş sunucu taklidi)
 * @param {(job) => void} [opts.onUpdate] İş durumu/ilerlemesi değişince çağrılır
 */
function createAudioFixer(opts = {}) {
  const ffmpegPath = opts.ffmpegPath || 'ffmpeg';
  const baseDir = opts.baseDir || path.join(os.tmpdir(), 'watchparty-ses');
  const maxRunning = opts.maxRunning || 1;
  const maxJobs = opts.maxJobs || 4;
  const onUpdate = opts.onUpdate || (() => {});
  /** @type {Map<string, object>} */
  const jobs = new Map();
  const gateway = createGateway({ allowPrivate: opts.allowPrivate });
  let version = null;

  fs.rmSync(baseDir, { recursive: true, force: true }); // önceki çalıştırmadan kalanlar
  fs.mkdirSync(baseDir, { recursive: true });

  // ffmpeg sadece yerel link geçidini okur (gateway.js): http dışındaki her şey kapalı
  const inputArgs = (inputUrl, extra = []) => [
    '-nostdin',
    '-hide_banner',
    '-protocol_whitelist',
    'http,tcp',
    '-reconnect',
    '1',
    '-reconnect_on_network_error',
    '1',
    '-reconnect_delay_max',
    '10',
    ...extra,
    '-i',
    inputUrl,
  ];

  /** ffmpeg var mı? (yoksa özellik kapalı) */
  function check() {
    return new Promise((resolve) => {
      let out = '';
      let p;
      try {
        p = spawn(ffmpegPath, ['-hide_banner', '-version']);
      } catch {
        return resolve(null);
      }
      p.stdout.on('data', (d) => (out += d));
      p.on('error', () => resolve(null));
      p.on('close', (code) => {
        version = code === 0 ? (out.match(/ffmpeg version (\S+)/) || [])[1] || 'bilinmiyor' : null;
        resolve(version);
      });
    });
  }

  /** Linkteki ses biçimini öğren (dosyanın sadece başı okunur). */
  async function probe(url) {
    await assertPublicUrl(url, opts.allowPrivate);
    const gate = await gateway.open(url);
    try {
      const { text, exit } = await new Promise((resolve, reject) => {
        let err = '';
        const p = spawn(ffmpegPath, inputArgs(gate.inputUrl));
        const timer = setTimeout(() => {
          p.kill('SIGKILL');
          reject(new Error(gate.problem() || 'Video bilgisi zamanında okunamadı.'));
        }, PROBE_TIMEOUT_MS);
        p.stderr.on('data', (d) => {
          if (err.length < 200_000) err += d;
        });
        p.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
        p.on('close', (code, signal) => {
          clearTimeout(timer);
          resolve({ text: err, exit: { code, signal } });
        });
      });
      const info = parseProbe(text);
      if (/mpegurl/i.test((gate.entry.last && gate.entry.last.type) || '')) {
        // Parça parça yayın (HLS): sesi tarayıcı/hls.js zaten çalar, çevrilmez
        return { ...info, stream: null, needsFix: false, hls: true };
      }
      if (!info.audio.length && !info.videoCodec) {
        throw Object.assign(new Error(gate.problem() || cleanError(text, exit)), { detail: errorDetail(text, exit) });
      }
      const stream = pickAudioStream(info);
      return { ...info, stream, needsFix: Boolean(stream) && !BROWSER_AUDIO.has(stream.codec) };
    } finally {
      gate.close();
    }
  }

  const keyOf = (url, stream) => crypto.createHash('sha1').update(`${url}#${stream.index}`).digest('hex').slice(0, 16);

  function publicInfo(job) {
    return {
      key: job.key,
      state: job.state, // queued | working | ready | failed
      codec: job.codec,
      duration: job.duration,
      readySec: job.state === 'ready' ? job.duration || job.readySec : job.readySec,
      progress: job.duration ? Math.min(1, job.readySec / job.duration) : null,
      url: `/ses/${job.key}/audio.m3u8`,
      error: job.error || null,
    };
  }

  function emit(job, force = false) {
    const now = Date.now();
    if (!force && now - (job.lastEmit || 0) < 1500) return;
    job.lastEmit = now;
    onUpdate(job, publicInfo(job));
  }

  function runNext() {
    const running = [...jobs.values()].filter((j) => j.state === 'working').length;
    if (running >= maxRunning) return;
    const next = [...jobs.values()].find((j) => j.state === 'queued');
    if (next) start(next);
  }

  async function start(job) {
    job.state = 'working';
    let gate;
    try {
      gate = await gateway.open(job.url);
    } catch (e) {
      job.state = 'failed';
      job.error = e.message;
      emit(job, true);
      return runNext();
    }
    if (job.state === 'cancelled') return gate.close();
    const extra = opts.readrate ? ['-readrate', String(opts.readrate)] : [];
    const args = [
      ...inputArgs(gate.inputUrl, extra),
      '-map',
      `0:${job.stream.index}`,
      '-vn',
      '-sn',
      '-dn',
      '-ac',
      '2',
      '-c:a',
      'aac',
      '-b:a',
      '160k',
      '-threads',
      '1',
      '-f',
      'hls',
      '-hls_time',
      String(SEGMENT_SECONDS),
      '-hls_list_size',
      '0',
      '-hls_playlist_type',
      'event',
      '-hls_segment_type',
      'fmp4',
      '-hls_fmp4_init_filename',
      'init.mp4',
      '-hls_segment_filename',
      'seg%05d.m4s',
      '-progress',
      'pipe:1',
      '-stats_period',
      '1',
      '-nostats',
      '-loglevel',
      'error',
      'audio.m3u8',
    ];
    const p = spawn(ffmpegPath, args, { cwd: job.dir });
    job.proc = p;
    // Sunucunun asıl işi (senkron komutları) öncelikli kalsın
    try {
      os.setPriority(p.pid, 19);
    } catch {
      /* desteklenmiyor */
    }
    let errText = '';
    p.stderr.on('data', (d) => {
      if (errText.length < 50_000) errText += d;
    });
    p.stdout.on('data', () => {
      fsp
        .readFile(path.join(job.dir, 'audio.m3u8'), 'utf8')
        .then((t) => {
          job.readySec = playlistSeconds(t);
          emit(job);
        })
        .catch(() => {});
    });
    p.on('error', (e) => {
      gate.close();
      job.state = 'failed';
      job.error = e.message;
      emit(job, true);
      runNext();
    });
    p.on('close', (code, signal) => {
      job.proc = null;
      gate.close();
      if (job.state === 'cancelled') return runNext();
      if (code === 0) {
        job.state = 'ready';
        try {
          job.readySec = playlistSeconds(fs.readFileSync(path.join(job.dir, 'audio.m3u8'), 'utf8'));
        } catch {
          /* yok */
        }
      } else {
        job.state = 'failed';
        job.error = gate.problem() || cleanError(errText, { code, signal });
        job.detail = errorDetail(errText, { code, signal });
      }
      emit(job, true);
      runNext();
    });
    emit(job, true);
  }

  /** Bu link için çeviri işini başlat (zaten varsa onu döndür). */
  function ensureJob(url, info) {
    const key = keyOf(url, info.stream);
    let job = jobs.get(key);
    if (job && job.state !== 'failed') {
      job.lastUsed = Date.now();
      return job;
    }
    if (job) jobs.delete(key);
    evict();
    const dir = path.join(baseDir, key);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    job = {
      key,
      url,
      dir,
      stream: info.stream,
      codec: info.stream.codec,
      duration: info.duration,
      readySec: 0,
      state: 'queued',
      lastUsed: Date.now(),
    };
    jobs.set(key, job);
    runNext();
    if (job.state === 'queued') emit(job, true);
    return job;
  }

  let trash = 0;
  /**
   * Klasörü arka planda sil. Önce adı değiştirilir: aynı video hemen yeniden açılırsa yeni çeviri aynı adla klasör
   * açar, süren silme onu da silmemeli.
   */
  function discard(dir) {
    const old = `${dir}.sil-${++trash}`;
    try {
      fs.renameSync(dir, old);
    } catch {
      return; // klasör yok
    }
    fs.rm(old, { recursive: true, force: true }, () => {});
  }

  /** Diskte en fazla maxJobs çeviri tut: en uzun süredir kullanılmayan (ve çalışmayan) silinir. */
  function evict() {
    while (jobs.size >= maxJobs) {
      const old = [...jobs.values()].filter((j) => j.state !== 'working').sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!old) break;
      jobs.delete(old.key);
      discard(old.dir);
    }
  }

  /**
   * Hiçbir odada açık olmayan videoların yarım kalan çevirilerini durdur (tek çeviri hakkını boşuna harcamasın,
   * yeni açılan videonun sesi sırada beklemesin). Bitmiş çeviriler önbellekte kalır.
   * @param {Set<string>} keepKeys Hâlâ kullanılan iş anahtarları
   */
  function release(keepKeys) {
    let changed = false;
    for (const job of [...jobs.values()]) {
      if (keepKeys.has(job.key) || (job.state !== 'working' && job.state !== 'queued')) continue;
      job.state = 'cancelled';
      if (job.proc) job.proc.kill('SIGKILL');
      jobs.delete(job.key);
      discard(job.dir);
      changed = true;
    }
    if (changed) runNext();
  }

  function touch(key) {
    const job = jobs.get(key);
    if (job) job.lastUsed = Date.now();
  }

  function shutdown() {
    for (const j of jobs.values()) {
      if (j.state === 'working') j.state = 'cancelled';
      if (j.proc) j.proc.kill('SIGKILL');
    }
    gateway.close();
  }

  return {
    baseDir,
    check,
    probe,
    ensureJob,
    release,
    keyFor: keyOf,
    publicInfo,
    touch,
    shutdown,
    get version() {
      return version;
    },
    get jobs() {
      return jobs;
    },
  };
}

module.exports = { createAudioFixer, findFfmpeg, parseProbe, pickAudioStream, isPrivateAddress, assertPublicUrl, cleanError, errorDetail, playlistSeconds, BROWSER_AUDIO };
