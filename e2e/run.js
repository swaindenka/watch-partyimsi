'use strict';
// Bütün tarayıcı testlerini çalıştırır: npm run test:e2e  (tek takım: npm run test:e2e -- canli-paylasim)
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { build } = require('./media');
const { OUT_DIR } = require('./lib');

const NOT_TESTS = new Set(['lib.js', 'media.js', 'run.js', 'fake-os.js']);
const PARALLEL = Number(process.env.E2E_PARALLEL) || 2;
const TIMEOUT = 300_000;

function run(name, port) {
  return new Promise((resolve) => {
    let out = '';
    const start = Date.now();
    const child = spawn(process.execPath, [path.join(__dirname, `${name}.js`)], { env: { ...process.env, E2E_PORT: String(port) } });
    const timer = setTimeout(() => {
      out += '\nFAIL  süre doldu';
      child.kill('SIGKILL');
    }, TIMEOUT);
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (out += d));
    child.on('close', (code) => {
      clearTimeout(timer);
      const count = (re) => (out.match(re) || []).length;
      const ok = code === 0;
      console.log(`${ok ? '✔' : '✖'} ${name}  (${count(/^PASS/gm)} kontrol geçti, ${count(/^FAIL/gm)} hata, ${Math.round((Date.now() - start) / 1000)} sn)`);
      if (!ok) console.log(out.replace(/^/gm, '    '));
      resolve(ok);
    });
  });
}

(async () => {
  const all = fs.readdirSync(__dirname).filter((f) => f.endsWith('.js') && !NOT_TESTS.has(f)).map((f) => f.slice(0, -3));
  const wanted = process.argv.slice(2);
  const names = wanted.length ? wanted : all;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  await build();
  let next = 0;
  let failed = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, names.length) }, async () => {
      while (next < names.length) {
        const i = next++;
        if (!(await run(names[i], 3100 + i * 10))) failed++;
      }
    })
  );
  console.log(failed ? `\n${failed} takımda hata var` : `\n${names.length} takımın hepsi geçti`);
  process.exit(failed ? 1 : 0);
})();
