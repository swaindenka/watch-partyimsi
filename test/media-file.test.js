'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const { findFfmpeg } = require('../src/audiofix');

let lib;
let dir;
const ffmpeg = findFfmpeg();
const make = (name, args) => {
  const out = path.join(dir, name);
  execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-y', ...args, out]);
  return new Blob([fs.readFileSync(out)]);
};
before(async () => {
  lib = await import('../public/js/media-file.js');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-mkv-'));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const tone = ['-f', 'lavfi', '-i', 'sine=duration=8'];

test('MKV: sesler ve altyazılar bulunur, SRT ve ASS metni çıkarılır', { skip: !ffmpeg }, async () => {
  const srt = path.join(dir, 'a.srt');
  const ass = path.join(dir, 'b.ass');
  fs.writeFileSync(srt, '1\n00:00:01,000 --> 00:00:02,500\nŞimdi <i>eğik</i>\nikinci satır\n\n2\n00:00:05,000 --> 00:00:06,000\nSon\n');
  fs.writeFileSync(
    ass,
    '[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize\nStyle: Default,Arial,20\n\n[Events]\n' +
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' +
      'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\i1}Merhaba{\\i0}, dünya\\N5 < 6\n' +
      'Dialogue: 1,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\bord3}Merhaba, dünya\\N5 < 6\n' +
      'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}\n'
  );
  const blob = make('x.mkv', [
    ...tone, '-i', srt, '-i', ass, '-map', '0', '-map', '0', '-map', '1', '-map', '2', '-c:a:0', 'ac3', '-c:a:1', 'aac', '-c:s', 'copy',
    '-metadata:s:a:0', 'language=jpn', '-metadata:s:s:0', 'language=tur', '-metadata:s:s:0', 'title=Tam', '-metadata:s:s:1', 'language=ger',
  ]);
  const info = await lib.probeFile(blob);
  assert.deepEqual(info.audio.map((a) => [a.codec, a.index, a.lang]), [['ac3', 0, 'jpn'], ['aac', 1, 'und']]);
  assert.deepEqual(info.subs.map((s) => [s.format, s.lang, s.name]), [['srt', 'tur', 'Tam'], ['ass', 'ger', '']]);
  const progress = [];
  assert.equal(
    await lib.extractSubtitle(blob, info.subs[0].number, { onProgress: (p) => progress.push(p) }),
    'WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nŞimdi <i>eğik</i>\nikinci satır\n\n00:00:05.000 --> 00:00:06.000\nSon\n'
  );
  assert.equal(progress.at(-1), 1);
  assert.equal(await lib.extractSubtitle(blob, info.subs[1].number), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nMerhaba, dünya\n5 &lt; 6\n');
  await assert.rejects(lib.extractSubtitle(blob, 99), /alınamıyor/);
  // Yarım inmiş dosya çökertmez
  assert.match(await lib.extractSubtitle(blob.slice(0, blob.size - 3000), info.subs[0].number), /Şimdi/);
});

test('MP4: ses biçimi bulunur (bilgi dosyanın sonunda olsa da)', { skip: !ffmpeg }, async () => {
  for (const [codec, flags] of [['ac3', []], ['eac3', ['-movflags', '+faststart']], ['aac', []]]) {
    const info = await lib.probeFile(make(`${codec}.mp4`, [...tone, '-c:a', codec, ...flags]));
    assert.deepEqual([info.container, info.audio.map((a) => a.codec)], ['mp4', [codec]]);
  }
});

// Elle kurulan MKV: sıkıştırılmış altyazı, boyutu bilinmeyen küme (canlı yazılan dosyalar), süresiz satır
const el = (id, ...parts) => {
  const body = Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : typeof p === 'string' ? Buffer.from(p) : Buffer.from([p]))));
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE(BigInt(body.length) | (1n << 56n));
  return Buffer.concat([Buffer.from(id, 'hex'), size, body]);
};
const block = (track, rel, data) => Buffer.concat([Buffer.from([0x80 | track, rel >> 8, rel & 255, 0]), data]);

test('MKV: sıkıştırılmış altyazı, boyutu bilinmeyen küme, süresi yazılmamış satır ve görüntü tabanlı altyazı', async () => {
  const comp = (algo, settings) => el('6d80', el('6240', el('5034', el('4254', algo), ...(settings ? [el('4255', settings)] : []))));
  const track = (n, type, codec, ...rest) => el('ae', el('d7', n), el('83', type), el('86', codec), ...rest);
  const file = Buffer.concat([
    el('1a45dfa3', el('4282', 'matroska')),
    Buffer.from('18538067ff', 'hex'), // Segment, boyutu bilinmiyor
    el('1654ae6b', track(1, 1, 'V_VP8'), track(2, 17, 'S_TEXT/UTF8', comp(0)), track(3, 17, 'S_TEXT/UTF8', comp(3, 'Baş')), track(4, 17, 'S_HDMV/PGS')),
    Buffer.from('1f43b675ff', 'hex'), // Cluster, boyutu bilinmiyor
    el('e7', 10),
    el('a3', block(1, 0, Buffer.alloc(5000, 7))),
    el('a0', el('a1', block(2, 90, zlib.deflateSync('sıkışık'))), el('9b', Buffer.from([1, 0xf4]))),
    el('a3', block(3, 500, Buffer.from('lık'))),
    Buffer.from('1f43b675ff', 'hex'),
    el('e7', Buffer.from([0x0b, 0xb8])),
    el('a3', block(3, 0, Buffer.from('ka'))),
  ]);
  const blob = new Blob([file]);
  const info = await lib.probeFile(blob);
  assert.deepEqual(info.subs.map((s) => s.format), ['srt', 'srt', null]);
  assert.equal(await lib.extractSubtitle(blob, 2), 'WEBVTT\n\n00:00:00.100 --> 00:00:00.600\nsıkışık\n');
  assert.equal(await lib.extractSubtitle(blob, 3), 'WEBVTT\n\n00:00:00.510 --> 00:00:03.000\nBaşlık\n\n00:00:03.000 --> 00:00:08.000\nBaşka\n');
  await assert.rejects(lib.extractSubtitle(blob, 4), /alınamıyor/);
});

test('bozuk ya da tanınmayan dosyalar', async () => {
  for (const b of [Buffer.alloc(0), Buffer.from('merhaba dünya, bu bir video değil'), Buffer.alloc(5000), Buffer.concat([Buffer.from('1a45dfa3ff', 'hex'), Buffer.alloc(100, 0xff)]), Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('moov'), Buffer.alloc(50, 1)])]) {
    const r = await lib.probeFile(new Blob([b]));
    assert.ok(r === null || r.audio.length === 0);
  }
});

test('dil adları', () => {
  assert.deepEqual(['tur', 'ger', 'pt-BR', 'und', '', 'x!'].map(lib.shortLang), ['tr', 'de', 'pt', '', '', '']);
  assert.equal(lib.langName('tur'), 'Türkçe');
});
