'use strict';
// Tarayıcı testleri için sahte OpenSubtitles API'si
const http = require('node:http');

function sub(fileId, release, extra = {}) {
  return {
    id: String(fileId),
    type: 'subtitle',
    attributes: {
      language: extra.language || 'tr',
      download_count: extra.downloads || 100,
      hearing_impaired: false,
      machine_translated: Boolean(extra.machine),
      ai_translated: false,
      moviehash_match: Boolean(extra.hashMatch),
      release,
      feature_details: { title: 'Test Filmi', year: 2023 },
      files: [{ file_id: fileId, file_name: `${release}.srt` }],
    },
  };
}

function start(port, expectedHash) {
  const log = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    for await (const c of req) body += c;
    log.push({ path: url.pathname, params: Object.fromEntries(url.searchParams), headers: req.headers });
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (url.pathname === '/api/v1/login') return json(200, { token: 'tok', user: { allowed_downloads: 20 } });
    if (url.pathname === '/api/v1/subtitles') {
      const lang = url.searchParams.get('languages');
      const data = [
        sub(2002, 'Test.Filmi.2023.720p.BluRay-BASKA', { downloads: 5000, language: lang }),
        sub(2003, 'Test.Filmi.2023.makine', { downloads: 90000, machine: true, language: lang }),
      ];
      if (url.searchParams.get('moviehash') === expectedHash) {
        data.unshift(sub(2001, 'Test.Filmi.2023.1080p.WEB-DL-BIREBIR', { downloads: 40, hashMatch: true, language: lang }));
      }
      return json(200, { data });
    }
    if (url.pathname === '/api/v1/download') {
      const { file_id } = JSON.parse(body);
      return json(200, { link: `http://127.0.0.1:${port}/files/${file_id}.srt`, remaining: 17 });
    }
    if (url.pathname.startsWith('/files/')) {
      const id = url.pathname.match(/(\d+)/)[1];
      const text = id === '2001' ? 'Otomatik bulunan altyazı ✓' : `Seçilen altyazı ${id}`;
      res.writeHead(200);
      return res.end(`1\r\n00:00:00,000 --> 00:02:00,000\r\n${text}\r\n`);
    }
    json(404, {});
  });
  server.listen(port);
  return { server, log };
}

module.exports = { start };
