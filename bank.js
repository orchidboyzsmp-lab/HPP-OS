// HP Bank: coin vouchers, virtual card with OTP, small loans. In-app coins only.
module.exports = (app, c) => {
  const { express, db, crypto, nameOfToken, prof, pMeta, to, SHOP, findUser } = c;
  const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
  const rnd = n => Array.from({ length: n }, () => crypto.randomInt(10)).join('');
  const pays = new Map(), pinFails = {};
  const fail = m => { throw Object.assign(new Error(m), { user: true }); };
  const amountOf = v => { const a = Number(v); if (!Number.isInteger(a) || a < 1 || a > 1e6) fail('Enter a whole number of coins'); return a; };
  const coins = (n, d) => { const p = prof(n); p.coins += d; to(n, 'coins', { coins: p.coins, gained: d }); pMeta(); };
  const log = (n, amount, what) => { const k = db.cards[n]; if (!k) return; k.tx.unshift({ amount, what, t: Date.now() }); k.tx.length = Math.min(k.tx.length, 30); };
  const info = n => { const k = db.cards[n]; return k ? { has: true, number: k.number, exp: k.exp, name: n, coins: prof(n).coins, loan: k.loan || 0, tx: k.tx } : { has: false }; };
  const card = n => db.cards[n] || fail('Make your card first');
  const checkPin = (n, pin) => {
    const k = card(n), f = pinFails[n] || (pinFails[n] = { n: 0, t: 0 });
    if (f.n >= 5 && Date.now() - f.t < 300000) fail('Too many wrong PINs. Wait 5 minutes.');
    if (sha(k.salt + pin) !== k.pin) { f.n++; f.t = Date.now(); fail('Wrong PIN'); }
    f.n = 0;
  };
  const route = (method, url, run) => app[method](url, express.json(), (req, res) => {
    const n = nameOfToken(req.get('x-token'));
    if (!n) return res.status(401).json({ error: 'Please log in again' });
    try { res.json(run(n, req.body || {})); }
    catch (e) { if (!e.user) console.error('Bank:', e); res.status(400).json({ error: e.user ? e.message : 'Bank error' }); }
  });

  route('post', '/api/coins/voucher', (n, b) => {
    const amount = amountOf(b.amount); if (prof(n).coins < amount) fail('Not enough coins');
    const code = crypto.randomBytes(6).toString('hex').toUpperCase();
    db.vouchers[sha(code)] = { id: crypto.randomBytes(8).toString('hex'), amount, by: n, last4: code.slice(-4), t: Date.now() };
    coins(n, -amount); return { code, amount, unit: 'coin' };
  });
  route('post', '/api/coins/redeem', (n, b) => {
    const h = sha(String(b.code || '').replace(/[^0-9a-f]/gi, '').toUpperCase()), v = db.vouchers[h];
    if (!v || v.redeemedBy) fail('This code is wrong or already used');
    v.redeemedBy = n; coins(n, v.amount); return { amount: v.amount, unit: 'coin' };
  });
  route('get', '/api/coins/vouchers', n => ({ unit: 'coin', items: Object.values(db.vouchers).filter(v => v.by === n).sort((a, z) => z.t - a.t).slice(0, 30) }));
  route('post', '/api/coins/voucher-cancel', (n, b) => {
    const h = Object.keys(db.vouchers).find(k => db.vouchers[k].id === b.id && db.vouchers[k].by === n), v = db.vouchers[h];
    if (!v || v.redeemedBy) fail('This voucher cannot be cancelled');
    delete db.vouchers[h]; coins(n, v.amount); return { refunded: v.amount };
  });

  route('post', '/api/coins/convert', (n, b) => {
    const amount = amountOf(b.amount); if (prof(n).coins < amount) fail('Not enough HP coins');
    coins(n, -amount); return { amount };
  });
  route('get', '/api/card/me', info);
  route('post', '/api/card/create', (n, b) => {
    if (!/^\d{4}$/.test(b.pin)) fail('Choose a 4-digit PIN');
    const old = db.cards[n]; if (old) checkPin(n, b.oldPin);
    const cvv = rnd(3), salt = crypto.randomBytes(8).toString('hex'), d = new Date();
    db.cards[n] = { number: '7' + rnd(15), exp: String(d.getMonth() + 1).padStart(2, '0') + '/' + String((d.getFullYear() + 4) % 100), salt, pin: sha(salt + b.pin), cvv: sha(salt + cvv), loan: old?.loan || 0, tx: old?.tx || [] };
    pMeta(); return { ...info(n), cvv };
  });
  route('post', '/api/card/pay-start', (n, b) => {
    const owner = Object.keys(db.cards).find(u => db.cards[u].number === b.number), k = db.cards[owner];
    if (!k || k.exp !== b.exp || sha(k.salt + b.cvv) !== k.cvv) fail('Card details are wrong');
    const [kind, ...rest] = String(b.to || '').split(':'), target = rest.join(':');
    let amount, label, who;
    if (kind === 'shop') { const it = Object.hasOwn(SHOP, target) && SHOP[target]; if (!it) fail('Item not found'); if (prof(n).own.includes(target)) fail('You already own this'); amount = it.price; label = it.name; }
    else { who = findUser(target); if (!who || who === owner) fail('Choose another user'); amount = amountOf(b.amount); label = 'to ' + who; }
    for (const [i, p] of pays) if (p.by === n || p.until < Date.now()) pays.delete(i);
    if ([...pays.values()].filter(p => p.owner === owner).length >= 3) fail('Too many requests for this card');
    const id = crypto.randomBytes(12).toString('hex'), otp = rnd(6);
    pays.set(id, { by: n, owner, amount, label, who, item: kind === 'shop' ? target : null, otp, tries: 0, until: Date.now() + 300000 });
    to(owner, 'card_otp', { otp, by: n, amount, merchant: label, last4: k.number.slice(-4) });
    return { id, amount, label, ownerHint: owner.slice(0, 2) + '***' };
  });
  route('post', '/api/card/pay-confirm', (n, b) => {
    const p = pays.get(b.id);
    if (!p || p.by !== n || p.until < Date.now()) fail('Payment expired. Start again.');
    if (b.otp !== p.otp) { if (++p.tries >= 5) pays.delete(b.id); fail('Wrong OTP'); }
    if (prof(p.owner).coins < p.amount) fail('Not enough coins on this card');
    pays.delete(b.id); coins(p.owner, -p.amount); log(p.owner, -p.amount, p.label);
    if (p.item) prof(n).own.push(p.item); else { coins(p.who, p.amount); log(p.who, p.amount, 'from ' + p.owner); }
    pMeta(); return { amount: p.amount, label: p.label };
  });
  route('get', '/api/card/otps', n => ({ items: [...pays.values()].filter(p => p.owner === n && p.until > Date.now()).map(p => ({ otp: p.otp, by: p.by, amount: p.amount, merchant: p.label, secLeft: Math.round((p.until - Date.now()) / 1000) })) }));
  route('post', '/api/card/loan', (n, b) => {
    const amount = amountOf(b.amount); checkPin(n, b.pin);
    const k = card(n); if (k.loan) fail('Repay your old loan first'); if (amount > 500) fail('Largest loan is 500 coins');
    k.loan = amount; log(n, amount, 'Loan'); coins(n, amount); return info(n);
  });
  route('post', '/api/card/repay', n => {
    const k = card(n); if (!k.loan) fail('You have no loan'); if (prof(n).coins < k.loan) fail('Not enough coins');
    const a = k.loan; k.loan = 0; log(n, -a, 'Loan repaid'); coins(n, -a); return info(n);
  });
};
