// ==== LINUX TERMINAL: Linux runs in each user's BROWSER. This server never runs user commands. ====
const path = require('path'), crypto = require('crypto');
const { Readable } = require('stream');
const MIRROR = 'http://archive.debian.org/debian/';
// only real Debian package files; no "..", no other hosts
const DEB = /^pool\/main\/[a-z0-9][a-z0-9+.-]*\/[a-z0-9][a-z0-9+.-]*\/[A-Za-z0-9][A-Za-z0-9+._~:-]*_(i386|all)\.deb$/;

module.exports = function (app, nameOfToken) {
  const hits = {};
  const auth = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const n = nameOfToken(String(req.get('x-token') || ''));
    if (!n) return res.status(401).json({ error: 'Please log in' });
    const now = Date.now(), a = (hits[n] = (hits[n] || []).filter(t => now - t < 3600e3));
    if (a.length >= 1000) return res.status(429).json({ error: 'Too many downloads, try again later' });
    a.push(now); req.user = n; next();
  };

  app.get('/linux', (req, res) => {
    res.set({ 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cache-Control': 'no-store' });
    res.sendFile(path.join(__dirname, 'linux.html'));
  });
  // each account gets its own disk id
  app.get('/linux/me', auth, (req, res) => res.json({ name: req.user, disk: crypto.createHash('sha256').update(req.user.toLowerCase()).digest('hex').slice(0, 24) }));

  let index = null, indexAt = 0;
  app.get('/linux/packages.gz', auth, async (req, res) => {
    try {
      if (!index || Date.now() - indexAt > 6 * 3600e3) {
        const r = await fetch(MIRROR + 'dists/buster/main/binary-i386/Packages.gz');
        if (!r.ok) throw new Error('mirror ' + r.status);
        index = Buffer.from(await r.arrayBuffer()); indexAt = Date.now();
      }
      res.type('application/octet-stream').send(index);
    } catch (e) { res.status(502).json({ error: 'Package list unavailable' }); }
  });

  app.get('/linux/deb', auth, async (req, res) => {
    const p = String(req.query.path || '');
    if (!DEB.test(p)) return res.status(400).json({ error: 'Bad package path' });
    try {
      const r = await fetch(MIRROR + p.split('/').map(encodeURIComponent).join('/'));
      if (!r.ok) return res.status(502).json({ error: 'Download failed (' + r.status + ')' });
      res.type('application/vnd.debian.binary-package');
      Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
    } catch (e) { res.status(502).json({ error: 'Download failed' }); }
  });
};
