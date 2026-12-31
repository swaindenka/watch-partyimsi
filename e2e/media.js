'use strict';
// Testlerde kullanılan küçük videoları ve altyazıları üretir (e2e/.media, depoya eklenmez).
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { findFfmpeg } = require('../src/audiofix');
const { MEDIA_DIR } = require('./lib');

const ts = (s) => new Date(s * 1000).toISOString().slice(11, 23).replace('.', ',');
const srt = (list) => list.map((c, i) => `${i + 1}\n${ts(c.start)} --> ${ts(c.end)}\n${c.text}\n`).join('\n');
const every10s = (n, len) => srt(Array.from({ length: n }, (_, i) => ({ start: i * 10, end: i * 10 + len, text: `Replik ${i}` })));

// Görüntü 10 saniyelik bir parçanın tekrarıdır: yalnızca o parça kodlanır (hızlı), kalanı kopyalanır
const clip = (name, sec) => ['-stream_loop', '-1', '-t', String(sec), '-i', path.join(MEDIA_DIR, name)];
const tone = (sec) => ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${sec}`];
const encode = (size, rate, kbps) => [
  '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}:duration=10`,
  '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', `${kbps}k`, '-g', String(rate * 2),
];
const CLIPS = { 'parca-360.webm': encode('640x360', 25, 450), 'parca-270.webm': encode('480x270', 15, 180) };

const ASS = `[Script Info]
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, Bold, Italic, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,20,&H00FFFFFF,0,0,2,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:05.50,Default,,0,0,0,,{\\i1}Merhaba{\\i0}, dünya\\Nikinci satır
Dialogue: 0,0:00:10.00,0:00:12.00,Default,,0,0,0,,5 < 6, değil mi?
`;

/** Dosya adı → ffmpeg parametreleri (çıktı dosyası hariç). */
const VIDEOS = {
  'film.webm': [...clip('parca-360.webm', 120), ...tone(120), '-c:v', 'copy', '-c:a', 'libopus'],
  'sessiz.webm': [...clip('parca-360.webm', 60), '-c:v', 'copy'],
  'uzun.webm': [...clip('parca-270.webm', 600), ...tone(600), '-c:v', 'copy', '-c:a', 'libopus'],
  'ac3-sesli.mkv': [...clip('parca-360.webm', 60), ...tone(60), '-c:v', 'copy', '-c:a', 'ac3'],
  // Yerel dosya testi: 5.1 AC3 ses + Türkçe SRT + İngilizce ASS altyazı
  'gomulu.mkv': [
    ...clip('parca-360.webm', 150), ...tone(150),
    '-i', path.join(MEDIA_DIR, 'replikler.srt'), '-i', path.join(MEDIA_DIR, 'ornek.ass'),
    '-map', '0:v', '-map', '1:a', '-map', '2', '-map', '3', '-c:v', 'copy', '-c:a', 'ac3', '-ac', '6', '-c:s', 'copy',
    '-metadata:s:s:0', 'language=tur', '-metadata:s:s:0', 'title=Türkçe', '-metadata:s:s:1', 'language=eng',
  ],
  // Her 10 saniyede bir 0,5 sn bip (ses zamanlaması için)
  'bip.mkv': [
    ...clip('parca-270.webm', 90), '-f', 'lavfi', '-i', "aevalsrc='0.5*sin(2*PI*1000*t)*lt(mod(t,10),0.5)':s=48000:d=90",
    '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'ac3',
  ],
  'bolum-2.webm': [...clip('parca-270.webm', 40), ...tone(40), '-c:v', 'copy', '-c:a', 'libopus'],
  'bolum-10.webm': [...clip('parca-270.webm', 41), ...tone(41), '-c:v', 'copy', '-c:a', 'libopus'],
};

async function build() {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const text = {
    'altyazi.srt': Buffer.from(srt([{ start: 0, end: 120, text: '\u015ei\u015feyi \u00e7\u0131d\u0131r' }]), 'utf8'),
    'etiketli.srt': srt([{ start: 0, end: 120, text: '{\\an8}<i>italik</i> & <font color="red">renkli</font> <script>alert(1)</script>son\nikinci satır' }]),
    'replikler.srt': every10s(12, 4),
    'replikler-uzun.srt': every10s(60, 4),
    'ornek.ass': ASS,
  };
  for (const [name, data] of Object.entries(text)) fs.writeFileSync(path.join(MEDIA_DIR, name), data);
  const ffmpeg = findFfmpeg();
  const make = async ([name, args]) => {
    const out = path.join(MEDIA_DIR, name);
    if (fs.existsSync(out)) return;
    const tmp = path.join(MEDIA_DIR, `yarim-${name}`);
    await execFile(ffmpeg, ['-nostdin', '-v', 'error', '-y', ...args, tmp], { maxBuffer: 1 << 24 });
    fs.renameSync(tmp, out);
  };
  await Promise.all(Object.entries(CLIPS).map(make));
  await Promise.all(Object.entries(VIDEOS).map(make));
}

/** Sahte OpenSubtitles sunucusu "birebir uyumlu" sonucu bu hash'e göre verir. */
function openSubtitlesHash(file) {
  const buf = fs.readFileSync(file);
  let hash = BigInt(buf.length);
  for (const part of [buf.subarray(0, 65536), buf.subarray(buf.length - 65536)]) {
    for (let i = 0; i < 65536; i += 8) hash += part.readBigUInt64LE(i);
  }
  return (hash & 0xffffffffffffffffn).toString(16).padStart(16, '0');
}

module.exports = { build, openSubtitlesHash };
if (require.main === module) build();
