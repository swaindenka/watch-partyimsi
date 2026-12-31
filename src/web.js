'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const compression = require('compression');

/**
 * Güvenlik başlıkları.
 *  - Sayfaya yabancı betik eklenemez: sadece kendi dosyalarımız ve YouTube oynatıcısı çalışır.
 *  - Site başka bir sayfanın içine gömülemez (tıklama hırsızlığı).
 * Video linkleri herhangi bir siteden olabildiği için media-src ve connect-src (parça parça yayın) açıktır.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' https://www.youtube.com https://s.ytimg.com",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  'media-src * blob: data:',
  'connect-src * blob: data:',
  'frame-src https://www.youtube.com https://www.youtube-nocookie.com',
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=(self)');
  next();
}

const resolve = (id) => {
  try {
    return require.resolve(id);
  } catch {
    return null;
  }
};

/** Dış paketlerin tarayıcıya gönderilen dosyaları (dış siteye bağlı kalmamak için kendi sunucumuzdan). */
function vendorFiles() {
  const wrapper = resolve('@ffmpeg/ffmpeg/package.json');
  const wrapperDir = wrapper ? path.dirname(wrapper) : path.join(__dirname, '..', 'node_modules', '@ffmpeg', 'ffmpeg');
  const core = resolve('@ffmpeg/core');
  const files = {
    'hls.min.js': resolve('hls.js/dist/hls.min.js'),
    'ffmpeg/ffmpeg.js': path.join(wrapperDir, 'dist', 'umd', 'ffmpeg.js'),
    'ffmpeg/ffmpeg-core.js': core,
    'ffmpeg/ffmpeg-core.wasm': core && core.replace(/\.js$/, '.wasm'),
  };
  try {
    // Sarmalayıcının işçi dosyası (adı sürüme göre değişir: 43.ffmpeg.js gibi)
    for (const f of fs.readdirSync(path.join(wrapperDir, 'dist', 'umd'))) {
      if (/^\d+\.ffmpeg\.js$/.test(f)) files[`ffmpeg/${f}`] = path.join(wrapperDir, 'dist', 'umd', f);
    }
  } catch {
    /* paket yok: yerel ses düzeltme çalışmaz, gerisi etkilenmez */
  }
  return Object.fromEntries(Object.entries(files).filter(([, p]) => p && fs.existsSync(p)));
}

/** /vendor/... : büyük dosyalar bir kez sıkıştırılıp diskte saklanır (her istekte işlemci harcanmasın). */
function vendorRoutes(app) {
  const files = vendorFiles();
  const cacheDir = path.join(os.tmpdir(), `watchparty-vendor-${process.pid}`);
  const jobs = new Map();
  const gzipped = (name, file) => {
    if (!jobs.has(name)) {
      const out = path.join(cacheDir, `${name.replace(/\//g, '_')}.gz`);
      const job = fs.promises
        .mkdir(cacheDir, { recursive: true })
        .then(() => pipeline(fs.createReadStream(file), zlib.createGzip({ level: 6 }), fs.createWriteStream(out)))
        .then(() => out);
      job.catch(() => jobs.delete(name));
      jobs.set(name, job);
    }
    return jobs.get(name);
  };
  app.get('/vendor/*name', async (req, res, next) => {
    const name = [].concat(req.params.name).join('/');
    const file = Object.hasOwn(files, name) ? files[name] : null;
    if (!file) return next();
    res.setHeader('Cache-Control', `public, max-age=${name.startsWith('ffmpeg/') ? 7 * 86400 : 86400}`);
    res.setHeader('Vary', 'Accept-Encoding');
    res.type(path.extname(file));
    if (!req.acceptsEncodings('gzip')) return res.sendFile(file);
    try {
      // Docker kurulumunda önceden sıkıştırılmış kopya varsa o kullanılır (küçük sunucuda ilk istek beklemesin)
      const gz = fs.existsSync(`${file}.gz`) ? `${file}.gz` : await gzipped(name, file);
      res.setHeader('Content-Encoding', 'gzip');
      // Aynı ETag aralık isteklerini de bozmasın diye parça isteği desteklenmez
      return res.sendFile(gz, { acceptRanges: false, dotfiles: 'allow' });
    } catch {
      res.removeHeader('Content-Encoding');
      return res.sendFile(file);
    }
  });
  return { localAudioFix: Boolean(files['ffmpeg/ffmpeg-core.wasm'] && files['ffmpeg/ffmpeg.js']), close: () => fs.rmSync(cacheDir, { recursive: true, force: true }) };
}

module.exports = { securityHeaders, compress: () => compression(), vendorRoutes };
