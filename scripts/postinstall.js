'use strict';
// Tarayıcıdaki ses düzelticinin büyük dosyasını (35 MB) kurulumda bir kez sıkıştırır; küçük sunucularda ilk isteyen beklemesin.
// Başarısız olursa kurulum bozulmaz: sunucu dosyayı ilk istekte kendisi sıkıştırır.
const fs = require('node:fs');
const zlib = require('node:zlib');

try {
  const wasm = require.resolve('@ffmpeg/core').replace(/\.js$/, '.wasm');
  fs.writeFileSync(`${wasm}.gz.tmp`, zlib.gzipSync(fs.readFileSync(wasm), { level: 9 }));
  fs.renameSync(`${wasm}.gz.tmp`, `${wasm}.gz`);
} catch (err) {
  console.log(`Ses düzeltici önceden sıkıştırılamadı (sorun değil): ${err.message}`);
}
