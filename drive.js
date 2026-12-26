// HP Drive: chunked upload, download, delete, share. Files go to MongoDB (GridFS), or to disk without MongoDB.
const fs = require('fs'), path = require('path'), os = require('os');
const { pipeline, Readable } = require('stream');
const r2 = require('./r2');
module.exports = (app, c) => {
  const { express, db, nameOfToken, getM, pFile, pFileDel, slimF, io, online } = c;
  const DIR = path.join(process.env.DATA_DIR || __dirname, 'uploads');
  const QUOTA = r2.on ? 10e9 : 200 * 1024 * 1024, // R2: 10 GB shared by everyone (its free limit)
    busy = new Map();
  const user = req => nameOfToken(req.get('x-token') || req.query.t);
  const gfs = () => { const M = getM(); if (!M) return null; const { GridFSBucket } = require('mongodb'); return new GridFSBucket(c.getDb(), { bucketName: 'blobs' }); };
  const used = n => db.files.filter(f => r2.on ? f.store === 'r2' : f.uploader === n).reduce((s, f) => s + (f.size || 0), 0);
  const emit = (f, ev, data) => { if (f.scope !== 'private') io.to('authed').emit(ev, data); else if (online[f.uploader]) io.to(online[f.uploader]).emit(ev, data); };

  app.get('/drive/usage', (req, res) => { const n = user(req); if (!n) return res.status(401).json({ error: 'Log in first' }); res.json({ used: used(n), quota: QUOTA }); });

  app.post('/drive/chunk', express.raw({ type: '*/*', limit: '8mb' }), async (req, res) => {
    try {
      const n = user(req); if (!n) return res.status(401).json({ error: 'Log in first' });
      const id = String(req.get('x-upload') || '').replace(/\W/g, '').slice(0, 40), i = +req.get('x-index'), total = +req.get('x-total'), size = +req.get('x-size');
      if (!id || !(total > 0) || !(i >= 0 && i < total) || !Buffer.isBuffer(req.body)) return res.status(400).json({ error: 'Bad upload' });
      if (used(n) + size > QUOTA) return res.status(413).json({ error: 'Your Drive is full' });
      const tmp = path.join(os.tmpdir(), 'up_' + Buffer.from(n).toString('hex') + '_' + id);
      const next = busy.get(tmp) || 0;
      if (i === 0) fs.writeFileSync(tmp, req.body);
      else if (i === next) fs.appendFileSync(tmp, req.body);
      else if (i > next) return res.status(400).json({ error: 'Upload interrupted, try again' });
      else return res.json({ ok: true });
      busy.set(tmp, i + 1);
      if (fs.statSync(tmp).size > QUOTA - used(n)) { fs.unlinkSync(tmp); busy.delete(tmp); return res.status(413).json({ error: 'Your Drive is full' }); }
      if (i < total - 1) return res.json({ ok: true });
      const f = { id: 'f' + Date.now() + Math.random().toString(36).slice(2, 7), name: decodeURIComponent(req.get('x-name') || 'file').slice(0, 200), type: String(req.get('x-type') || 'application/octet-stream').slice(0, 100),
        size: fs.statSync(tmp).size, uploader: n, scope: req.get('x-shared') === '1' ? 'shared' : 'private', disk: true, t: Date.now() };
      const b = gfs();
      if (r2.on) {
        const up = await fetch(r2.url('PUT', f.id), { method: 'PUT', body: fs.createReadStream(tmp), duplex: 'half', headers: { 'Content-Length': String(f.size) } });
        if (!up.ok) throw new Error('R2 upload failed ' + up.status + ' ' + (await up.text()).slice(0, 200));
        f.store = 'r2';
      } else if (b) await new Promise((ok, no) => pipeline(fs.createReadStream(tmp), b.openUploadStreamWithId(f.id, f.name), e => e ? no(e) : ok()));
      else { fs.mkdirSync(DIR, { recursive: true }); fs.copyFileSync(tmp, path.join(DIR, f.id)); }
      fs.unlinkSync(tmp); busy.delete(tmp);
      db.files.push(f); pFile(f); emit(f, 'new_cloud_file', slimF(f));
      res.json({ ok: true });
    } catch (e) { console.error('Drive:', e.message); res.status(500).json({ error: 'Could not save the file' }); }
  });

  app.get('/drive/list', (req, res) => { const n = user(req); if (!n) return res.status(401).json({ error: 'Log in first' }); res.json(db.files.filter(f => f.disk && f.uploader === n).map(f => ({ id: f.id, name: f.name }))); });

  app.get('/drive/file/:id', async (req, res) => {
    const n = user(req), f = db.files.find(x => x.id === req.params.id && x.disk);
    if (!n || !f || (f.scope === 'private' && f.uploader !== n)) return res.status(404).send('Not found');
    const safe = /^(image\/(png|jpe?g|gif|webp)|audio\/|video\/|application\/pdf)/.test(f.type);
    res.set({ 'Content-Type': safe ? f.type : 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes',
      'Content-Disposition': (req.query.dl || !safe ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(f.name) });
    let start = 0, end = f.size - 1;
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.get('range') || '');
    if (m && +m[1] < f.size) { start = +m[1]; if (m[2]) end = Math.min(end, +m[2]); res.status(206).set('Content-Range', `bytes ${start}-${end}/${f.size}`); }
    res.set('Content-Length', String(end - start + 1));
    const b = gfs();
    let remote;
    if (f.store === 'r2') {
      const got = await fetch(r2.url('GET', f.id), { headers: { Range: `bytes=${start}-${end}` } }).catch(() => null);
      if (!got || !got.ok) return res.status(502).end();
      remote = Readable.fromWeb(got.body);
    }
    const src = remote ? remote : b ? b.openDownloadStream(f.id, { start, end: end + 1 }) : fs.createReadStream(path.join(DIR, f.id), { start, end });
    pipeline(src, res, () => {});
  });

  return socket => {
    const mine = id => db.files.find(f => f.id === id && f.disk && f.uploader === socket.data.me);
    socket.on('delete_cloud_file', id => {
      const f = socket.data.me && mine(id); if (!f) return;
      db.files.splice(db.files.indexOf(f), 1); pFileDel(id); emit(f, 'cloud_file_deleted', id);
      if (f.store === 'r2') return void fetch(r2.url('DELETE', id), { method: 'DELETE' }).catch(() => {});
      const b = gfs(); if (b) b.delete(id).catch(() => {}); else fs.rm(path.join(DIR, id), () => {});
    });
    socket.on('share_file', id => {
      const f = socket.data.me && mine(id); if (!f || f.scope !== 'private') return;
      socket.emit('cloud_file_deleted', id); f.scope = 'shared'; pFile(f); emit(f, 'new_cloud_file', slimF(f));
    });
  };
};
