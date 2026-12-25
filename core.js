// Rebuilt core: sign up, log in, log out, global chat and private chat.
module.exports = function (socket, c) {
  const { db, crypto, online, io } = c;
  const ip = () => c.ipOf(socket);
  const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

  function enter(name, token, clientId) {
    const ban = c.banFor(name, ip(), clientId);
    if (ban) { socket.emit('banned', ban); return socket.disconnect(true); }
    const old = online[name];
    if (old && old !== socket.id) { const s = io.sockets.sockets.get(old); if (s) { s.emit('kicked'); s.data.me = null; s.leave('authed'); } }
    socket.data.me = name; socket.join('authed'); online[name] = socket.id;
    socket.emit('auth_ok', { name, token, admin: c.isAdmin(name), owner: c.isOwner(name) });
    socket.emit('init', { global: c.lastN(db.global, 200), dms: c.dmsFor(name), files: c.filesFor(name).map(c.slimF) });
    socket.emit('directory', c.directory());
    c.social(name); c.stats(); c.pMeta();
  }
  const read = d => ({ name: c.cleanName(d && d.name), pw: String((d && d.password) || '').slice(0, 200), cid: d && d.clientId });

  socket.on('signup', d => {
    const { name, pw, cid } = read(d);
    if (c.badName(name)) return socket.emit('auth_error', 'Pick a name with 2 to 24 characters');
    if (pw.length < 6) return socket.emit('auth_error', 'Password must be at least 6 characters');
    if (c.getAcc(c.akey(name)) || c.findUser(name)) return socket.emit('auth_exists', name);
    const salt = crypto.randomBytes(16).toString('hex');
    db.accounts[c.akey(name)] = { name, salt, hash: c.hashPw(pw, salt), created: Date.now() };
    if (c.isOwnerName(name)) Object.assign(db.accounts[c.akey(name)], { owner: true, admin: true, claimed: true });
    db.users.push(name);
    enter(name, c.newSession(name), cid);
  });

  socket.on('login', d => {
    const { name, pw, cid } = read(d), k = c.akey(name), limit = ip() + '|' + k;
    if (c.tooMany(limit)) return socket.emit('auth_error', 'Too many tries. Wait 5 minutes.');
    const a = c.getAcc(k);
    if (!a || !a.hash || !safeEq(c.hashPw(pw, a.salt), a.hash)) { c.addFail(limit); return socket.emit('auth_error', 'Wrong name or password'); }
    enter(a.name, c.newSession(a.name), cid);
  });

  socket.on('auth_token', d => {
    const token = String((d && d.token) || ''), name = c.nameOfToken(token);
    if (!name) return socket.emit('auth_fail');
    enter(name, token, d.clientId);
  });

  socket.on('change_password', d => {
    const me = socket.data.me, a = me && c.getAcc(c.akey(me));
    if (!a || !d) return;
    const limit = ip() + '|pw|' + c.akey(me), next = String(d.next || '').slice(0, 200);
    if (c.tooMany(limit)) return socket.emit('toast', 'Too many tries. Wait 5 minutes.');
    if (!safeEq(c.hashPw(String(d.old || ''), a.salt), a.hash)) { c.addFail(limit); return socket.emit('toast', 'Old password is wrong'); }
    if (next.length < 6) return socket.emit('toast', 'New password needs 6 or more characters');
    a.salt = crypto.randomBytes(16).toString('hex'); a.hash = c.hashPw(next, a.salt); c.pMeta();
    socket.emit('toast', 'Password changed');
  });

  socket.on('logout', () => {
    const n = socket.data.me;
    if (!n) return;
    Object.keys(db.sessions).forEach(h => { if (db.sessions[h] === n) delete db.sessions[h]; });
    if (online[n] === socket.id) delete online[n];
    socket.data.me = null; socket.leave('authed'); c.pMeta(); c.stats();
  });

  let sent = [];
  socket.on('send_message', d => {
    const me = socket.data.me, now = Date.now();
    sent = sent.filter(t => now - t < 10000);
    if (!me || !d || sent.length >= 10) return;
    const text = String(d.text || '').slice(0, 2000);
    const media = (v, kind) => typeof v === 'string' && v.startsWith('data:' + kind) && v.length < 1400000 && !/["<>\s]/.test(v) ? v : undefined;
    const image = media(d.image, 'image/'), audio = media(d.audio, 'audio/');
    if (!text && !image && !audio) return;
    const to = d.to ? c.findUser(d.to) : null;
    if (d.to && (!to || c.isBlocked(me, to))) return socket.emit('toast', 'Message not sent');
    sent.push(now);
    const chat = to ? c.key(me, to) : 'global';
    const m = { id: c.uid(), t: now, chat, user: me, to: to || undefined, text, image, audio, timestamp: String(d.timestamp || '').slice(0, 20) };
    const list = to ? (db.dms[chat] || (db.dms[chat] = [])) : db.global;
    list.push(m);
    if (list.length > 500) list.splice(0, list.length - 500);
    c.pMsg(m);
    if (to) { socket.emit('receive_message', m); c.to(to, 'receive_message', m); } else io.to('authed').emit('receive_message', m);
  });

  socket.on('delete_message', d => {
    const me = socket.data.me, id = d && d.id;
    if (!me) return;
    for (const list of [db.global, ...Object.values(db.dms)]) {
      const i = list.findIndex(m => m.id === id);
      if (i < 0) continue;
      const m = list[i];
      if (m.user !== me && !c.isAdmin(me)) return;
      list.splice(i, 1); c.pMsgDel(id);
      if (m.to) { c.to(m.user, 'message_deleted', { id }); c.to(m.to, 'message_deleted', { id }); } else io.to('authed').emit('message_deleted', { id });
      return;
    }
  });
};
