'use strict';
// Tarayıcı testlerinin ortak ayarları. Her takım ayrı portlarda çalışır (E2E_PORT), böylece birlikte koşabilirler.
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const PORT = Number(process.env.E2E_PORT) || 3100;

module.exports = {
  REPO,
  PORT,
  MEDIA_PORT: PORT + 1,
  OS_PORT: PORT + 2,
  APP: `http://127.0.0.1:${PORT}`,
  MEDIA: `http://127.0.0.1:${PORT + 1}`,
  MEDIA_DIR: path.join(__dirname, '.media'),
  OUT_DIR: path.join(__dirname, '.cikti'),
};

const { spawn } = require('node:child_process');

/** Yeni takımların ortak iskeleti: sunucu, video sunucusu, tarayıcı, kontrol sayacı. */
async function suite(run, { env = {}, launchArgs = [] } = {}) {
  const express = require('express');
  const { chromium } = require('playwright');
  const { PORT: port, MEDIA_PORT, MEDIA_DIR, APP } = module.exports;
  let failures = 0;
  const check = (ok, label, extra = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra !== '' ? `  (${extra})` : ''}`);
    if (!ok) failures++;
  };
  const media = express().use(express.static(MEDIA_DIR)).listen(MEDIA_PORT);
  const startApp = async () => {
    const e = { ...process.env, PORT: String(port), RTC_STUN: '0', ...env };
    delete e.OPENSUBTITLES_API_KEY;
    const child = spawn(process.execPath, ['server.js'], { cwd: REPO, env: e, stdio: ['ignore', 'ignore', 'inherit'] });
    for (let i = 0; i < 100; i++) {
      if (await fetch(`${APP}/healthz`).then((r) => r.ok, () => false)) return child;
      await sleep(100);
    }
    throw new Error('sunucu açılmadı');
  };
  let app = await startApp();
  const restartApp = async () => {
    app.kill('SIGTERM');
    await new Promise((r) => void app.once('exit', r));
    app = await startApp();
  };
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', ...launchArgs] });
  const errors = [];
  const open = async (name, context = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 760 }, ...context });
    const p = await ctx.newPage();
    p.setDefaultTimeout(15000);
    p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
    p.on('console', (m) => /Content.Security.Policy/i.test(m.text()) && errors.push(`${name}: ${m.text()}`));
    return p;
  };
  const wait = (p, fn, arg) => p.waitForFunction(fn, arg, { polling: 100 });
  const join = async (name, room, context) => {
    const p = await open(name, context);
    await p.goto(`${APP}/r/${room}`);
    await p.fill('#nameInput', name);
    await p.click('#joinBtn');
    await wait(p, () => window.__wp.state.me || document.querySelector('#passwordDialog').open || !document.querySelector('#homeError').hidden);
    return p;
  };
  try {
    await run({ check, open, join, wait, restartApp, browser });
  } catch (err) {
    check(false, 'beklenmeyen hata', err.stack.split('\n').slice(0, 6).join(' | '));
  }
  check(!errors.length, 'sayfalarda JavaScript / güvenlik kuralı hatası yok', errors.join(' | '));
  await browser.close();
  app.kill('SIGTERM');
  media.close();
  process.exit(failures ? 1 : 0);
}
const sleep = (ms) => new Promise((r) => void setTimeout(r, ms));

Object.assign(module.exports, { suite, sleep });
