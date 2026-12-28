// HP Social: photo posts, 24-hour stories, likes, comments, reports. Saved in MongoDB (or a local file without it).
const fs = require('fs'), path = require('path');
module.exports = (app, c) => {
  const { express, nameOfToken, getDb, isAdmin } = c;
  const file = path.join(process.env.DATA_DIR || __dirname, 'social.json');
  let local = []; try { local = JSON.parse(fs.readFileSync(file)); } catch (e) {}
  const save = () => fs.writeFile(file, JSON.stringify(local), () => {});
  const col = () => getDb() && getDb().collection('social');
  const all = async () => col() ? col().find().sort({ t: -1 }).limit(60).toArray() : [...local].sort((a, b) => b.t - a.t).slice(0, 60);
  const one = async id => col() ? col().findOne({ id }) : local.find(p => p.id === id);
  const put = async p => { if (col()) await col().replaceOne({ id: p.id }, p, { upsert: true }); else { if (!local.includes(p)) local.push(p); local = local.slice(-60); save(); } };
  const del = async id => { if (col()) await col().deleteOne({ id }); else { local = local.filter(p => p.id !== id); save(); } };
  const route = (method, url, run) => app[method](url, express.json({ limit: '600kb' }), async (req, res) => {
    const me = nameOfToken(req.get('x-token'));
    if (!me) return res.status(401).json({ error: 'Please log in again' });
    try { res.json(await run(me, req.body || {})); } catch (e) { console.error('Social:', e.message); res.status(500).json({ error: 'Something went wrong' }); }
  });
  const text = v => String(v || '').trim().slice(0, 300);
  route('get', '/api/social/feed', async me => ({ me, admin: !!isAdmin(me), posts: (await all()).filter(p => (!p.story || Date.now() - p.t < 86400000) && (p.reports || []).length < 3 && !(p.reports || []).includes(me)).map(({ _id, reports, ...p }) => p) }));
  route('post', '/api/social/post', async (me, b) => {
    const image = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(b.image || '') && b.image.length < 500000 ? b.image : '';
    if (!image && !text(b.text)) return { error: 'Add a photo or some words' };
    await put({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), by: me, t: Date.now(), text: text(b.text), image, story: !!b.story, likes: [], comments: [], reports: [] });
    return { ok: true };
  });
  const change = fn => async (me, b) => { const p = await one(String(b.id)); if (!p) return { error: 'Post not found' }; fn(p, me, b); await put(p); return { ok: true }; };
  route('post', '/api/social/like', change((p, me) => { p.likes = p.likes.includes(me) ? p.likes.filter(n => n !== me) : [...p.likes, me]; }));
  route('post', '/api/social/comment', change((p, me, b) => { if (text(b.text)) p.comments = [...p.comments, { by: me, text: text(b.text) }].slice(-50); }));
  route('post', '/api/social/report', change((p, me) => { if (!(p.reports || []).includes(me)) p.reports = [...(p.reports || []), me]; }));
  route('post', '/api/social/delete', async (me, b) => { const p = await one(String(b.id)); if (p && (p.by === me || isAdmin(me))) await del(p.id); return { ok: true }; });
};
