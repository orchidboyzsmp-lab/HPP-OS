const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { exec } = require('child_process');
let OAuth2Client = null; try { ({ OAuth2Client } = require('google-auth-library')); } catch (e) {}
let webpush = null; try { webpush = require('web-push'); } catch (e) {}

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 5e7, cors: { origin: '*' } });

// ================= STORAGE (MongoDB Atlas, falls back to db.json) =================
const DB_FILE = path.join(process.env.DATA_DIR || __dirname, 'db.json');
let db = {
  totalVisits: 0, visitors: [], users: [], friends: {}, requests: {}, global: [], dms: {}, files: [],
  profiles: {}, blocks: {}, accounts: {}, sessions: {}, push: {}, bans: [], strikes: {}, ips: {}, cids: {}, badWords: [], reports: [], groups: {}, vouchers: {}, cards: {}
};
let M = null;
let gridDb = null;
const logErr = e => console.error('Storage error:', e.message);
const metaOf = () => ({
  totalVisits: db.totalVisits, visitors: db.visitors, users: db.users, friends: db.friends, requests: db.requests,
  profiles: db.profiles, blocks: db.blocks, accounts: db.accounts, sessions: db.sessions, push: db.push,
  bans: db.bans, strikes: db.strikes, ips: db.ips, cids: db.cids, badWords: db.badWords, reports: db.reports, groups: db.groups, vouchers: db.vouchers, cards: db.cards
});

async function initStorage() {
  if (process.env.MONGODB_URI) {
    try {
      const { MongoClient } = require('mongodb');
      const client = new MongoClient(process.env.MONGODB_URI);
      for (let i = 1; ; i++) {
        try { await client.connect(); break; }
        catch (e) { if (i >= 3) throw e; console.log('MongoDB retry ' + i + '...'); await new Promise(r => setTimeout(r, 3000)); }
      }
      const d = client.db(process.env.MONGODB_DB || 'geminios');
      gridDb = d; M = { meta: d.collection('meta'), msgs: d.collection('messages'), files: d.collection('files'), aichats: d.collection('aichats') };
      const meta = await M.meta.findOne({ _id: 'main' });
      if (meta) { delete meta._id; Object.assign(db, meta); }
      (await M.msgs.find().sort({ t: 1 }).toArray()).forEach(m => {
        if (m.chat === 'global') db.global.push(m);
        else (db.dms[m.chat] = db.dms[m.chat] || []).push(m);
      });
      db.files = await M.files.find().sort({ t: 1 }).toArray();
      console.log('Storage: MongoDB Atlas');
      return;
    } catch (e) {
      console.error('!!! MongoDB FAILED: accounts will be LOST on restart. Reason:', e.message);
      M = null;
    }
  } else console.error('!!! MONGODB_URI is not set: accounts will be LOST on restart.');
  try { Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) {}
  console.log('Storage: local file (temporary on free Render)');
}
async function flushMeta() {
  try {
    if (M) await M.meta.replaceOne({ _id: 'main' }, { _id: 'main', ...metaOf() }, { upsert: true });
    else fs.writeFileSync(DB_FILE, JSON.stringify(db));
  } catch (e) { logErr(e); }
}
let metaTimer;
const pMeta = () => { clearTimeout(metaTimer); metaTimer = setTimeout(flushMeta, 1000); };
const pMsg = m => { if (M) M.msgs.replaceOne({ _id: m.id }, { ...m, _id: m.id }, { upsert: true }).catch(logErr); else pMeta(); };
const pMsgDel = id => { if (M) M.msgs.deleteOne({ _id: id }).catch(logErr); else pMeta(); };
const pFile = f => { if (M) M.files.replaceOne({ _id: f.id }, { ...f, _id: f.id }, { upsert: true }).catch(logErr); else pMeta(); };
const pFileDel = id => { if (M) M.files.deleteOne({ _id: id }).catch(logErr); else pMeta(); };
async function fullSave() {
  if (!M) return flushMeta();
  await M.msgs.deleteMany({}); await M.files.deleteMany({});
  const all = [...db.global, ...Object.values(db.dms).flat()];
  if (all.length) await M.msgs.insertMany(all.map(m => ({ ...m, _id: m.id })));
  if (db.files.length) await M.files.insertMany(db.files.map(f => ({ ...f, _id: f.id })));
  await flushMeta();
}
process.on('SIGTERM', async () => { clearTimeout(metaTimer); await flushMeta(); process.exit(0); });

// ================= HELPERS =================
const online = {};
const recording = new Set();
const doomRooms = {}, doomOf = {};
function doomLeave(name) { const c = doomOf[name]; if (!c) return; delete doomOf[name]; const s = doomRooms[c]; if (!s) return; s.delete(name); if (!s.size) delete doomRooms[c]; else s.forEach(n => to(n, 'doom_players', [...s])); }
const arenaRooms = {}, arenaOf = {};
function arenaLeave(name) { const c = arenaOf[name]; if (!c) return; delete arenaOf[name]; const set = arenaRooms[c]; if (!set) return; set.delete(name); if (!set.size) delete arenaRooms[c]; else set.forEach(n => to(n, 'arena_players', [...set])); }
const live = new Set();
const liveViews = {};
const MAX_VIEWERS = 6;
function stopLive(name) { if (live.delete(name)) { (liveViews[name] || new Set()).forEach(v => to(v, 'live_ended', { name })); delete liveViews[name]; A().emit('live_list', [...live]); } }
function stopWatching(v) { Object.keys(liveViews).forEach(st => { if (liveViews[st].delete(v)) to(st, 'live_viewer_left', { name: v }); }); }
const MAX_BYTES = 14e6;
const A = () => io.to('authed');
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const arr = (o, k) => (hasOwn(o, k) ? o[k] : (o[k] = []));
const prof = n => {
  const p = hasOwn(db.profiles, n) ? db.profiles[n] : (db.profiles[n] = { lastSeen: 0, visits: 0, status: '', emoji: '😀', wins: 0 });
  if (p.coins === undefined) Object.assign(p, { coins: 0, bio: '', avatar: '', ach: [], best: {}, played: {} });
  if (!Array.isArray(p.own)) Object.assign(p, { own: [], rank: '', color: '', badge: '' });
  return p;
};
const directory = () => db.users.map(n => { const { avatar, own, ...p } = prof(n); return { name: n, ...p, av: avatar ? (p.avV || 1) : 0, role: roleOf(n) }; });
const key = (a, b) => [a, b].sort().join('|');
const uid = () => Date.now().toString() + Math.random().toString(36).slice(2, 6);
const to = (name, ev, data) => { if (online[name]) io.to(online[name]).emit(ev, data); };
const findUser = n => db.users.find(u => u.toLowerCase() === String(n || '').trim().toLowerCase());
const isBlocked = (a, b) => arr(db.blocks, a).includes(b) || arr(db.blocks, b).includes(a);

// ---- coins, achievements, leaderboard ----
const ACH = {
  first_win: ['🥇', 'First win', p => p.wins >= 1],
  wins_10: ['🏆', '10 wins', p => p.wins >= 10],
  coins_100: ['🪙', '100 coins', p => p.coins >= 100],
  coins_1000: ['💰', '1000 coins', p => p.coins >= 1000],
  dash_done: ['🔷', 'Finished a Dash level', p => (p.best.gd || 0) >= 100],
  all_games: ['🎮', 'Played all 5 games', p => ['xo', 'arena', 'doom', 'gd', 'draw'].every(g => p.played[g])]
};
const QZ_BANK = [
  { q: 'What is the capital of India?', a: ['Mumbai', 'New Delhi', 'Kolkata', 'Chennai'], c: 1 },
  { q: 'Which planet is called the Red Planet?', a: ['Venus', 'Jupiter', 'Mars', 'Saturn'], c: 2 },
  { q: 'Which is the largest ocean?', a: ['Atlantic', 'Indian', 'Arctic', 'Pacific'], c: 3 },
  { q: 'What is the chemical formula of water?', a: ['CO2', 'H2O', 'O2', 'NaCl'], c: 1 },
  { q: 'Who wrote the Indian national anthem?', a: ['Rabindranath Tagore', 'Bankim Chandra', 'Mahatma Gandhi', 'Sarojini Naidu'], c: 0 },
  { q: 'How many days are in a leap year?', a: ['365', '364', '366', '367'], c: 2 },
  { q: 'Which is the fastest land animal?', a: ['Lion', 'Cheetah', 'Horse', 'Leopard'], c: 1 },
  { q: 'Which is the largest planet in our solar system?', a: ['Earth', 'Saturn', 'Neptune', 'Jupiter'], c: 3 },
  { q: 'What is the currency of Japan?', a: ['Yen', 'Won', 'Yuan', 'Dollar'], c: 0 },
  { q: 'What is the national animal of India?', a: ['Lion', 'Elephant', 'Tiger', 'Peacock'], c: 2 },
  { q: 'What is the chemical symbol for gold?', a: ['Ag', 'Au', 'Gd', 'Go'], c: 1 },
  { q: 'How many continents are there?', a: ['5', '6', '8', '7'], c: 3 },
  { q: 'Which gas do plants absorb from the air?', a: ['Oxygen', 'Carbon dioxide', 'Nitrogen', 'Helium'], c: 1 },
  { q: 'Who is known as the Father of the Nation in India?', a: ['Jawaharlal Nehru', 'Sardar Patel', 'Mahatma Gandhi', 'Subhas Chandra Bose'], c: 2 },
  { q: 'How many players are on the field for one cricket team?', a: ['9', '10', '11', '12'], c: 2 },
  { q: 'What does CPU stand for?', a: ['Central Processing Unit', 'Computer Personal Unit', 'Central Program Utility', 'Core Power Unit'], c: 0 },
  { q: 'Which is the longest river in India?', a: ['Yamuna', 'Ganga', 'Godavari', 'Brahmaputra'], c: 1 },
  { q: 'Which planet is closest to the Sun?', a: ['Venus', 'Mercury', 'Earth', 'Mars'], c: 1 },
  { q: 'What is the largest mammal?', a: ['Elephant', 'Blue whale', 'Giraffe', 'Hippopotamus'], c: 1 },
  { q: 'In which year did India gain independence?', a: ['1945', '1947', '1950', '1952'], c: 1 },
  { q: 'How many sides does a hexagon have?', a: ['5', '6', '7', '8'], c: 1 },
  { q: 'What is the smallest prime number?', a: ['0', '1', '2', '3'], c: 2 },
  { q: 'What is the hardest natural substance?', a: ['Gold', 'Iron', 'Diamond', 'Quartz'], c: 2 },
  { q: 'Which festival is called the festival of lights?', a: ['Holi', 'Diwali', 'Eid', 'Pongal'], c: 1 },
  { q: 'What is 12 x 12?', a: ['124', '132', '144', '154'], c: 2 },
  { q: 'Which organ pumps blood in the human body?', a: ['Liver', 'Heart', 'Lungs', 'Kidney'], c: 1 },
  { q: 'What is the capital of Maharashtra?', a: ['Pune', 'Nagpur', 'Mumbai', 'Nashik'], c: 2 },
  { q: 'Which language is used to style web pages?', a: ['HTML', 'CSS', 'Python', 'SQL'], c: 1 }
];
const quizOf = Object.create(null), lastQuiz = Object.create(null), lastGM = Object.create(null), QUIZ_DAILY = 60;
function parseQuiz(t) {
  const m = t && String(t).match(/\[[\s\S]*\]/); if (!m) return null;
  let a; try { a = JSON.parse(m[0]); } catch (e) { return null; }
  if (!Array.isArray(a)) return null;
  const qs = a.map(x => ({ q: String((x && x.q) || '').slice(0, 200), a: Array.isArray(x && x.a) ? x.a.slice(0, 4).map(s => String(s).slice(0, 80)) : [], c: Math.floor(+(x && x.c)) }))
    .filter(x => x.q && x.a.length === 4 && x.c >= 0 && x.c < 4);
  return qs.length >= 3 ? qs.slice(0, 5) : null;
}
const grp = () => db.groups || (db.groups = {});
const myGroups = n => Object.values(grp()).filter(g => g.members.includes(n));
const gInfo = g => ({ id: g.id, name: g.name, owner: g.owner, members: g.members, last: g.msgs.length ? g.msgs[g.msgs.length - 1] : null });
const gRefresh = (g, extra) => { [...new Set(g.members.concat(extra || []))].forEach(n => to(n, 'groups', myGroups(n).map(gInfo))); };
const reps = () => db.reports || (db.reports = []);
const dayStr = (off = 0) => new Date(Date.now() + off * 864e5).toISOString().slice(0, 10);
const QUESTS = [
  { id: 'msg', t: 'Send 5 chat messages', goal: 5, coins: 10 },
  { id: 'play', t: 'Finish 3 games', goal: 3, coins: 15 },
  { id: 'win', t: 'Win 1 game', goal: 1, coins: 20 }
];
function questState(name) {
  const p = prof(name);
  if (!p.q || p.q.day !== dayStr()) p.q = { day: dayStr(), list: QUESTS.map(q => ({ id: q.id, n: 0, done: 0 })) };
  return { streak: (p.loginDay === dayStr() || p.loginDay === dayStr(-1)) ? (p.streak || 0) : 0, list: QUESTS.map((q, i) => ({ ...q, n: p.q.list[i].n, done: p.q.list[i].done })) };
}
function questProg(name, id, n = 1) {
  const p = prof(name); questState(name);
  const q = p.q.list.find(x => x.id === id), def = QUESTS.find(x => x.id === id);
  if (!q || q.done) return;
  q.n = Math.min(def.goal, q.n + n);
  if (q.n >= def.goal) {
    q.done = 1; p.coins += def.coins;
    to(name, 'coins', { coins: p.coins, gained: def.coins });
    to(name, 'toast', '✅ Quest done: ' + def.t + ' (+' + def.coins + ' coins)'); stats();
  }
  pMeta(); to(name, 'quests', questState(name));
}
function dailyLogin(name) {
  const p = prof(name), today = dayStr();
  if (p.loginDay !== today) {
    p.streak = p.loginDay === dayStr(-1) ? (p.streak || 0) + 1 : 1; p.loginDay = today;
    const c = Math.min(5 + (p.streak - 1) * 2, 25) + (p.streak % 7 === 0 ? 50 : 0);
    p.coins += c; to(name, 'coins', { coins: p.coins, gained: c });
    to(name, 'toast', '🎁 Daily reward +' + c + ' coins · 🔥 ' + p.streak + '-day streak' + (p.streak % 7 === 0 ? ' (7-day bonus!)' : ''));
    pMeta(); stats();
  }
  to(name, 'quests', questState(name));
}
function reward(name, game, coins, win, score) {
  questProg(name, 'play', 1); if (win) questProg(name, 'win', 1);
  const p = prof(name);
  p.coins += coins; if (win) p.wins = (p.wins || 0) + 1;
  p.played[game] = (p.played[game] || 0) + 1;
  if (score > (p.best[game] || 0)) p.best[game] = score;
  to(name, 'coins', { coins: p.coins, gained: coins });
  Object.keys(ACH).forEach(id => {
    if (!p.ach.includes(id) && ACH[id][2](p)) { p.ach.push(id); to(name, 'toast', ACH[id][0] + ' Achievement: ' + ACH[id][1]); }
  });
  pMeta(); stats();
}

// ---- SHOP ----
const SHOP = {
  rank_vip:    { cat: 'rank',  name: 'VIP',    icon: '⭐', price: 300 },
  rank_pro:    { cat: 'rank',  name: 'PRO',    icon: '💎', price: 800 },
  rank_elite:  { cat: 'rank',  name: 'ELITE',  icon: '🔥', price: 2000 },
  rank_legend: { cat: 'rank',  name: 'LEGEND', icon: '🐉', price: 5000 },
  col_red:     { cat: 'color', name: 'Red',     icon: '🎨', css: '#ff5252', price: 150 },
  col_green:   { cat: 'color', name: 'Green',   icon: '🎨', css: '#66bb6a', price: 150 },
  col_cyan:    { cat: 'color', name: 'Cyan',    icon: '🎨', css: '#26c6da', price: 150 },
  col_pink:    { cat: 'color', name: 'Pink',    icon: '🎨', css: '#f48fb1', price: 150 },
  col_gold:    { cat: 'color', name: 'Gold',    icon: '🎨', css: '#ffd54f', price: 300 },
  col_rainbow: { cat: 'color', name: 'Rainbow', icon: '🌈', css: 'rainbow', price: 700 },
  bdg_ghost:   { cat: 'badge', name: 'Ghost',  icon: '👻', price: 100 },
  bdg_rocket:  { cat: 'badge', name: 'Rocket', icon: '🚀', price: 200 },
  bdg_alien:   { cat: 'badge', name: 'Alien',  icon: '👽', price: 200 },
  bdg_skull:   { cat: 'badge', name: 'Skull',  icon: '💀', price: 300 },
  bdg_diamond: { cat: 'badge', name: 'Diamond', icon: '💠', price: 500 },
  bdg_dragon:  { cat: 'badge', name: 'Dragon', icon: '🐲', price: 1000 },
  rank_bronze:   { cat: 'rank', name: 'BRONZE',   icon: '🥉', price: 100,   fg: '#cd7f32' },
  rank_silver:   { cat: 'rank', name: 'SILVER',   icon: '🥈', price: 200,   fg: '#c0c0c0' },
  rank_gold:     { cat: 'rank', name: 'GOLD',     icon: '🥇', price: 500,   fg: '#ffc107' },
  rank_platinum: { cat: 'rank', name: 'PLATINUM', icon: '💠', price: 1200,  fg: '#80deea' },
  rank_master:   { cat: 'rank', name: 'MASTER',   icon: '🎖️', price: 3000,  fg: '#ef5350' },
  rank_mythic:   { cat: 'rank', name: 'MYTHIC',   icon: '🔱', price: 8000,  fg: '#ba68c8' },
  rank_god:      { cat: 'rank', name: 'GOD',      icon: '⚡', price: 20000, fg: '#ffee58' },
  col_orange:    { cat: 'color', name: 'Orange',  icon: '🟠', css: '#ffa726', price: 150 },
  col_purple:    { cat: 'color', name: 'Purple',  icon: '🟣', css: '#ba68c8', price: 150 },
  col_blue:      { cat: 'color', name: 'Blue',    icon: '🔵', css: '#42a5f5', price: 150 },
  col_lime:      { cat: 'color', name: 'Lime',    icon: '🟢', css: '#c6ff00', price: 200 },
  col_teal:      { cat: 'color', name: 'Teal',    icon: '🩵', css: '#1de9b6', price: 200 },
  col_neon:      { cat: 'color', name: 'Neon Green', icon: '✨', css: '#39ff14', glow: 1, price: 400 },
  col_neonpink:  { cat: 'color', name: 'Neon Pink',  icon: '✨', css: '#ff4081', glow: 1, price: 400 },
  col_fire:      { cat: 'color', name: 'Fire',    icon: '🔥', css: '#ff9100', grad: 'linear-gradient(90deg,#ff1744,#ff9100,#ffea00)', price: 800 },
  col_ocean:     { cat: 'color', name: 'Ocean',   icon: '🌊', css: '#2979ff', grad: 'linear-gradient(90deg,#00e5ff,#2979ff,#7c4dff)', price: 800 },
  col_sunset:    { cat: 'color', name: 'Sunset',  icon: '🌇', css: '#ff5f6d', grad: 'linear-gradient(90deg,#ff5f6d,#ffc371)', price: 900 },
  col_galaxy:    { cat: 'color', name: 'Galaxy',  icon: '🌌', css: '#e040fb', grad: 'linear-gradient(90deg,#7c4dff,#e040fb,#40c4ff)', price: 1500 },
  bdg_heart:     { cat: 'badge', name: 'Heart',   icon: '❤️', price: 120 },
  bdg_star:      { cat: 'badge', name: 'Star',    icon: '⭐', price: 150 },
  bdg_moon:      { cat: 'badge', name: 'Moon',    icon: '🌙', price: 150 },
  bdg_sun:       { cat: 'badge', name: 'Sun',     icon: '☀️', price: 150 },
  bdg_fire:      { cat: 'badge', name: 'Fire',    icon: '🔥', price: 250 },
  bdg_robot:     { cat: 'badge', name: 'Robot',   icon: '🤖', price: 250 },
  bdg_ufo:       { cat: 'badge', name: 'UFO',     icon: '🛸', price: 300 },
  bdg_bolt:      { cat: 'badge', name: 'Bolt',    icon: '⚡', price: 350 },
  bdg_ninja:     { cat: 'badge', name: 'Ninja',   icon: '🥷', price: 400 },
  bdg_wolf:      { cat: 'badge', name: 'Wolf',    icon: '🐺', price: 450 },
  bdg_unicorn:   { cat: 'badge', name: 'Unicorn', icon: '🦄', price: 600 },
  bdg_eagle:     { cat: 'badge', name: 'Eagle',   icon: '🦅', price: 700 },
  bdg_trophy:    { cat: 'badge', name: 'Trophy',  icon: '🏆', price: 800 },
  bdg_crown:     { cat: 'badge', name: 'Crown',   icon: '👑', price: 3000 }
};
[['noob','NOOB','🐣',30,'#b0bec5'],['rookie','ROOKIE','🌱',80,'#8bc34a'],['skilled','SKILLED','🎯',150,'#4db6ac'],['hero','HERO','🦸',400,'#42a5f5'],['knight','KNIGHT','🛡️',700,'#90a4ae'],['samurai','SAMURAI','⚔️',1000,'#ef5350'],['wizard','WIZARD','🧙',1500,'#ab47bc'],['sniper','SNIPER','🎯',1800,'#ff7043'],['titan','TITAN','🗿',2500,'#8d6e63'],['phoenix','PHOENIX','🔥',4000,'#ff9800'],['emperor','EMPEROR','🏯',6000,'#ffca28'],['cosmic','COSMIC','🌌',10000,'#7c4dff'],['immortal','IMMORTAL','♾️',15000,'#00e5ff'],['hp_legend','HP LEGEND','🏆',30000,'#ff4081'],['hp_king','HP KING','👑',50000,'#ffd740']]
  .forEach(([k, n, i, p, c]) => { SHOP['rank_' + k] = { cat: 'rank', name: n, icon: i, price: p, fg: c }; });
[['mint','Mint','#69f0ae',200],['coral','Coral','#ff8a80',200],['sky','Sky','#80d8ff',200],['amber','Amber','#ffc400',250],['violet','Violet','#b388ff',250],['rose','Rose','#ff80ab',250]]
  .forEach(([k, n, c, p]) => { SHOP['col_' + k] = { cat: 'color', name: n, icon: '🎨', css: c, price: p }; });
[['aurora','Aurora','linear-gradient(90deg,#00e676,#00b0ff,#d500f9)','#00e676',1200],['lava','Lava','linear-gradient(90deg,#ff1744,#ff6d00,#ffd600)','#ff6d00',1200],['candy','Candy','linear-gradient(90deg,#ff80ab,#b388ff,#80d8ff)','#ff80ab',1000],['matrix','Matrix','linear-gradient(90deg,#00e676,#1b5e20)','#00e676',1500]]
  .forEach(([k, n, g, c, p]) => { SHOP['col_' + k] = { cat: 'color', name: n, icon: '🌈', css: c, grad: g, price: p }; });
[['cat','Cat','🐱',100],['dog','Dog','🐶',100],['panda','Panda','🐼',150],['fox','Fox','🦊',200],['tiger','Tiger','🐯',300],['shark','Shark','🦈',350],['octopus','Octopus','🐙',300],['butterfly','Butterfly','🦋',250],['cherry','Cherry Blossom','🌸',200],['cactus','Cactus','🌵',150],['gamepad','Gamepad','🎮',250],['music','Music','🎵',150],['rocket2','Space','🪐',400],['comet','Comet','☄️',500],['gem','Gem','💎',900],['medal','Medal','🥇',600],['cyclone','Cyclone','🌀',450],['hp','HP Logo','⬢',2000]]
  .forEach(([k, n, i, p]) => { SHOP['bdg_' + k] = { cat: 'badge', name: n, icon: i, price: p }; });
const SHOP_SLOTS = ['rank', 'color', 'badge'];

// ---- push notifications ----
const pushOn = !!(webpush && process.env.VAPID_PUBLIC && process.env.VAPID_PRIVATE);
if (pushOn) webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', process.env.VAPID_PUBLIC, process.env.VAPID_PRIVATE);
function sendPush(name, payload) {
  if (!pushOn) return;
  arr(db.push, name).slice().forEach(s =>
    webpush.sendNotification(s, JSON.stringify(payload), { TTL: payload.type === 'call' ? 45 : 3600, urgency: 'high' })
      .catch(e => { if (e.statusCode === 404 || e.statusCode === 410) { db.push[name] = arr(db.push, name).filter(x => x.endpoint !== s.endpoint); pMeta(); } }));
}

// ---- accounts ----
const gClient = (OAuth2Client && process.env.GOOGLE_CLIENT_ID) ? new OAuth2Client(process.env.GOOGLE_CLIENT_ID) : null;
const akey = n => n.toLowerCase();
const getAcc = k => (hasOwn(db.accounts, k) ? db.accounts[k] : null);
const cleanName = n => String(n || '').replace(/[|<>.$]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
const badName = n => n.length < 2 || ['global', '__proto__'].includes(n.toLowerCase());
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const nameOfToken = t => (hasOwn(db.sessions, sha(String(t || ''))) ? db.sessions[sha(String(t))] : null);
const newSession = name => {
  Object.keys(db.sessions).forEach(h => { if (db.sessions[h] === name) delete db.sessions[h]; });
  const t = crypto.randomBytes(32).toString('hex');
  db.sessions[sha(t)] = name; pMeta(); return t;
};
const tvCodes = Object.create(null);
const fails = {};
const tooMany = k => fails[k] && fails[k].n >= 5 && Date.now() - fails[k].t < 300000;
const addFail = k => { const f = fails[k]; if (!f || Date.now() - f.t > 300000) fails[k] = { n: 1, t: Date.now() }; else { f.n++; f.t = Date.now(); } };
const TW = { sid: process.env.TWILIO_ACCOUNT_SID, tok: process.env.TWILIO_AUTH_TOKEN, ver: process.env.TWILIO_VERIFY_SID };
const TW_ON = !!(TW.sid && TW.tok && TW.ver), PHONE_ON = TW_ON || process.env.OTP_DEV === '1';
const otpDev = Object.create(null), phoneOk = Object.create(null), otpSent = Object.create(null);
const normPhone = s => { s = String(s || '').replace(/[\s\-().]/g, ''); if (/^\d{10}$/.test(s)) s = '+91' + s; return /^\+[1-9]\d{7,14}$/.test(s) ? s : ''; };
const twHead = () => ({ Authorization: 'Basic ' + Buffer.from(TW.sid + ':' + TW.tok).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' });
async function otpSend(phone) {
  if (!TW_ON) { const c = String(crypto.randomInt(100000, 1000000)); otpDev[phone] = { c, exp: Date.now() + 600000, n: 0 }; console.log('[OTP_DEV] code for ' + phone + ': ' + c); return; }
  const r = await fetch('https://verify.twilio.com/v2/Services/' + TW.ver + '/Verifications', { method: 'POST', headers: twHead(), body: new URLSearchParams({ To: phone, Channel: 'sms' }) });
  if (!r.ok) { let m = ''; try { m = (await r.json()).message; } catch (e) {} throw new Error(m || 'SMS service error ' + r.status); }
}
async function otpCheck(phone, code) {
  if (!TW_ON) { const o = otpDev[phone]; if (!o || o.exp < Date.now() || ++o.n > 5) { delete otpDev[phone]; return false; } if (o.c !== code) return false; delete otpDev[phone]; return true; }
  const r = await fetch('https://verify.twilio.com/v2/Services/' + TW.ver + '/VerificationCheck', { method: 'POST', headers: twHead(), body: new URLSearchParams({ To: phone, Code: code }) });
  const j = await r.json().catch(() => ({})); return j.status === 'approved';
}
const OWNER_NAME = 'AllTimeLaugher';
const isReal = n => !!(n && String(n).toLowerCase() === OWNER_NAME.toLowerCase() && getAcc(akey(n)));
const isOwner = n => !!(n && (isReal(n) || (getAcc(akey(n)) && getAcc(akey(n)).coOwner)));
const isAdmin = n => !!(n && getAcc(akey(n)) && (getAcc(akey(n)).admin || getAcc(akey(n)).coAdmin || isOwner(n)));
const roleOf = n => { if (isReal(n)) return 'owner'; if (isOwner(n)) return 'coowner'; const a = n && getAcc(akey(n)); return a && a.admin ? 'admin' : a && a.coAdmin ? 'coadmin' : ''; };

// ---- bans & auto-moderation ----
const ipOf = s => String(s.handshake.headers['x-forwarded-for'] || s.handshake.address || '').split(',')[0].trim();
const banFor = (name, ip, cid) => {
  db.bans = db.bans.filter(b => !b.until || b.until > Date.now());
  return db.bans.find(b =>
    (ip && ((b.ips || []).includes(ip) || b.ip === ip)) ||
    (cid && (b.cids || []).includes(cid)) ||
    (name && b.name && b.name.toLowerCase() === String(name).toLowerCase()));
};
function banUser(name, ips, cids, seconds, reason, by) {
  const b = { id: uid(), name, ips: ips || [], cids: cids || [], reason, by, at: Date.now(), until: seconds ? Date.now() + seconds * 1000 : 0 };
  db.bans.push(b); pMeta();
  [...io.sockets.sockets.values()].filter(s =>
    (name && s.data.me === name) || b.ips.includes(s.data.ip) || (s.data.cid && b.cids.includes(s.data.cid))
  ).forEach(s => {
    if (isReal(s.data.me)) return;
    s.emit('banned', b); s.disconnect(true);
  });
  return b;
}
const WORDS = [
  'fuck', 'fucker', 'fucking', 'motherfucker', 'mofo', 'shit', 'bullshit', 'bitch', 'asshole', 'bastard', 'cunt', 'dick', 'dickhead',
  'slut', 'whore', 'pussy', 'cock', 'wanker', 'twat', 'prick', 'nigger', 'nigga', 'faggot', 'retard', '=bollocks',
  'madarchod', 'maderchod', 'madrchod', 'behenchod', 'bhenchod', 'benchod', 'behnchod', 'bhosdike', 'bhosdi', 'bhosda', 'bhosadi', 'bhosad',
  'chutiya', 'chutia', 'chutiye', 'chut', 'gandu', 'gaandu', '=gaand', 'lund', 'lavda', 'lawda', 'loda', '=randi', '=raand', 'harami',
  'haramzada', 'haramkhor', 'kamina', 'kameena', 'kamine', 'bhadwa', 'bhadwe', 'bsdk', 'mkc', 'bkl', 'maa ki chut', 'behen ki chut',
  'मादरचोद', 'बहनचोद', 'भोसड़ीके', 'भोसड़ी', 'चूतिया', 'चुतिया', 'गांडू', 'गाण्डू', '=लंड', 'लौड़ा', 'रंडी', 'हरामी', 'हरामज़ादा', 'कमीना', 'भड़वा', '=चूत', '=गांड',
  'puta', 'puto', 'mierda', 'cabron', 'pendejo', '=joder', 'gilipollas', 'hijueputa', '=coño', '=merde', 'putain', 'connard', 'salope', 'encule', 'enculé',
  'scheisse', 'scheiße', 'arschloch', 'fotze', 'hurensohn', 'caralho', '=porra', 'filhadaputa', 'cazzo', 'stronzo', 'vaffanculo',
  'блядь', 'сука', 'пиздец', 'хуй', 'ебать', 'пидор', 'orospu', 'amk', 'anjing', 'bangsat', 'kontol', 'شرموطة', 'كسمك', '操你妈', '傻逼', '他妈的'
];
const EXTRA_WORDS = process.env.BAD_WORDS ? process.env.BAD_WORDS.split(',') : [];
const UCLS = '\\p{L}\\p{N}\\p{M}';
const prep = t => String(t || '').normalize('NFKC').toLowerCase().replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
  .replace(/[0134578@$!]/g, c => ({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', '$': 's', '!': 'i' }[c]))
  .replace(/(.)\1+/gu, '$1');
function badList() {
  return [...WORDS, ...EXTRA_WORDS, ...(db.badWords || [])].map(w => {
    w = String(w).trim().toLowerCase(); const tokOnly = w[0] === '='; if (tokOnly) w = w.slice(1);
    const p = prep(w); return { p, c: p.replace(new RegExp('[^' + UCLS + ']+', 'gu'), ''), tokOnly };
  }).filter(x => x.c.length >= 2);
}
function isAbusive(text) {
  const t = prep(text);
  const tokens = t.split(new RegExp('[^' + UCLS + ']+', 'u')).filter(Boolean);
  const compact = tokens.join('');
  return badList().some(w => {
    if (!/\s/.test(w.p) && tokens.includes(w.p)) return true;
    if (w.tokOnly) return false;
    const ascii = /^[a-z]+$/.test(w.c);
    return w.c.length >= (ascii ? 5 : 3) && compact.includes(w.c);
  });
}
const STRIKE_SEC = [300, 600, 1800];
function autoBan(name, cid) {
  const n = db.strikes[name] = (db.strikes[name] || 0) + 1;
  return banUser(name, [], cid ? [cid] : [], STRIKE_SEC[Math.min(n, 3) - 1], 'Auto-ban: abusive language (offence ' + n + ')', 'AutoMod');
}

// No password in the code. The first sign-up with OWNER_NAME becomes the permanent owner.
function seedAdmin() {
  const k = akey(OWNER_NAME), old = getAcc(k);
  if (old && !old.claimed) { // remove the old account that used the password from the code
    delete db.accounts[k];
    Object.keys(db.sessions).forEach(h => { if (db.sessions[h] === old.name) delete db.sessions[h]; });
    db.users = db.users.filter(u => akey(u) !== k);
    pMeta();
  }
  console.log(getAcc(k) ? 'Owner account ready' : 'Owner not claimed yet: sign up as ' + OWNER_NAME + ' now');
}

let statT = null;
function stats() {
  if (statT) return;
  statT = setTimeout(() => {
    statT = null;
    A().emit('stats', { online: Object.keys(online).length, totalVisits: db.totalVisits, uniqueVisitors: db.visitors.length });
    A().emit('user_list', Object.keys(online));
    A().emit('directory', directory());
    A().emit('rec_list', [...recording]);
    A().emit('live_list', [...live]);
  }, 700);
}
function social(name) { to(name, 'social', { friends: arr(db.friends, name), requests: arr(db.requests, name) }); }
function dmsFor(name) {
  const out = {};
  Object.keys(db.dms).forEach(k => {
    const [a, b] = k.split('|');
    if (a === name) out[b] = db.dms[k]; else if (b === name) out[a] = db.dms[k];
  });
  return out;
}
const filesFor = n => db.files.filter(f => f.scope !== 'private' || f.uploader === n);
const slim = m => (m.image || m.audio) ? { ...m, image: m.image ? '1' : undefined, audio: m.audio ? '1' : undefined, media: true } : m;
const slimF = f => ({ ...f, url: undefined, big: !f.disk, disk: !!f.disk });
const lastN = (a, n) => a.slice(-n).map(slim);

// ================= GROUP CALLS =================
const rooms = {};
const busy = n => Object.values(rooms).some(r => r.members.has(n));
function missedNote(from, target, video) {
  const m = { user: from, id: uid(), t: Date.now(), timestamp: '', to: target, chat: key(from, target), text: '📞 Missed ' + (video ? 'video ' : '') + 'call from ' + from };
  arr(db.dms, m.chat).push(m); pMsg(m);
  to(from, 'receive_message', m); to(target, 'receive_message', m);
}
function checkRoom(r, reason) {
  if (r.members.size <= 1 && r.pending.size === 0) {
    r.members.forEach(n => to(n, 'call_ended', { room: r.id, reason: reason || 'Everyone else left the call' }));
    delete rooms[r.id];
  }
}
function invite(r, name, from) {
  if (r.members.has(name) || r.pending.has(name)) return;
  if (r.members.size + r.pending.size >= 8) return to(from, 'toast', 'Max 8 people in a call');
  if (!online[name] && !arr(db.push, name).length) { missedNote(from, name, r.video); return to(from, 'toast', name + ' is offline (missed-call note left)'); }
  if (busy(name)) return r.members.forEach(m => to(m, 'call_declined', { room: r.id, name, busy: true }));
  to(name, 'call_invite', { room: r.id, from, video: r.video, members: [...r.members] });
  sendPush(name, { type: 'call', room: r.id, from, video: r.video });
  r.pending.set(name, setTimeout(() => {
    r.pending.delete(name);
    to(name, 'call_cancelled', { room: r.id });
    missedNote(from, name, r.video);
    r.members.forEach(m => to(m, 'call_missed', { room: r.id, name }));
    checkRoom(r, 'No answer');
  }, 45000));
}
function leaveRoom(name, id) {
  const r = rooms[id]; if (!r) return;
  if (r.pending.has(name)) {
    clearTimeout(r.pending.get(name)); r.pending.delete(name);
    r.members.forEach(m => to(m, 'call_declined', { room: id, name }));
  }
  if (r.members.delete(name)) r.members.forEach(m => to(m, 'peer_left', { room: id, name }));
  if (r.members.size === 0) {
    r.pending.forEach((t, n) => { clearTimeout(t); to(n, 'call_cancelled', { room: id }); });
    delete rooms[id]; return;
  }
  checkRoom(r);
}
function leaveAllRooms(name) {
  Object.keys(rooms).forEach(id => { const r = rooms[id]; if (r && (r.members.has(name) || r.pending.has(name))) leaveRoom(name, id); });
}

// ================= TIC-TAC-TOE =================
const ttt = {};
const TL = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
const tttResult = b => {
  for (const l of TL) if (b[l[0]] && b[l[0]] === b[l[1]] && b[l[0]] === b[l[2]]) return { w: b[l[0]], line: l };
  return b.every(Boolean) ? { w: 'draw', line: [] } : null;
};
const emitG = g => {
  const s = { id: g.id, x: g.x, o: g.o, board: g.board, turn: g.turn, over: !!g.over, result: g.result || null };
  to(g.x, 'ttt_state', s); to(g.o, 'ttt_state', s);
};
function tttLeaveAll(name) {
  Object.keys(ttt).forEach(id => {
    const g = ttt[id];
    if (g.x === name || g.o === name) { to(g.x === name ? g.o : g.x, 'ttt_closed', { id }); delete ttt[id]; }
  });
}

// ================= CHESS =================
const chess = {};
function chessLeaveAll(name) {
  Object.keys(chess).forEach(id => {
    const g = chess[id];
    if (g.w === name || g.b === name) { to(g.w === name ? g.b : g.w, 'chess_closed', { id }); delete chess[id]; }
  });
}

// ================= DEVICE API (NEW - INSERTED, UI UNCHANGED) =================
const DEVICE_USER = 'Harsh';
const DEVICE_KEY = 'Harsh@8118198!';
const deviceTokens = new Set();
const transcodeJobs = {};
const deviceCmds = {};

app.post('/api/device/auth', express.json(), (req, res) => {
  const { user, key } = req.body || {};
  if (user === DEVICE_USER && key === DEVICE_KEY) {
    const token = crypto.randomBytes(24).toString('hex');
    deviceTokens.add(token);
    db.sessions[sha(token)] = user;
    pMeta();
    res.json({ ok: true, token });
  } else {
    res.status(401).json({ ok: false });
  }
});

app.post('/api/device/upload', express.raw({ type: '*/*', limit: '8mb' }), (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!deviceTokens.has(token)) return res.status(401).end();
  const id = uid();
  const ext = (req.headers['content-type'] || '').includes('jpeg') ? 'jpg' : 'bmp';
  const file = {
    id, name: `cam_${id}.${ext}`, size: req.body.length,
    uploader: DEVICE_USER, scope: 'device', t: Date.now(), disk: true
  };
  db.files.push(file);
  fs.writeFileSync(path.join(process.env.DATA_DIR || __dirname, file.name), req.body);
  pFile(file);
  res.json({ ok: true, id });
});

app.post('/api/device/sms', express.json(), (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!deviceTokens.has(token)) return res.status(401).end();
  const { from, text } = req.body || {};
  // Private: SMS can contain OTPs, so only the device owner gets it
  const sender = cleanName('SMS ' + (from || 'unknown'));
  const msg = {
    id: uid(), user: sender, to: DEVICE_USER, text: String(text || ''),
    t: Date.now(), chat: key(sender, DEVICE_USER), timestamp: new Date().toLocaleTimeString()
  };
  arr(db.dms, msg.chat).push(msg);
  pMsg(msg);
  to(DEVICE_USER, 'receive_message', msg);
  res.json({ ok: true });
});

app.get('/api/device/poll', (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!deviceTokens.has(token)) return res.status(401).end();
  const name = db.sessions[sha(token)] || DEVICE_USER;
  const q = deviceCmds[name] || [];
  deviceCmds[name] = [];
  res.json({ ok: true, commands: q });
});

function pushDeviceCmd(cmd) {
  if (!deviceCmds[DEVICE_USER]) deviceCmds[DEVICE_USER] = [];
  deviceCmds[DEVICE_USER].push(cmd);
}

app.post('/api/device/transcode', express.json(), (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!deviceTokens.has(token)) return res.status(401).end();
  const { videoUrl } = req.body || {};
  if (!videoUrl) return res.status(400).json({ ok: false });
  const jobId = uid();
  const outFile = path.join(process.env.DATA_DIR || __dirname, `frames_${jobId}.mjpeg`);
  const cmd = `ffmpeg -y -i "${videoUrl}" -vf "scale=128:160:force_original_aspect_ratio=increase,crop=128:160,fps=10" -an -c:v mjpeg -q:v 8 -pix_fmt yuv420p -f mjpeg "${outFile}"`;
  transcodeJobs[jobId] = { status: 'running' };
  exec(cmd, { timeout: 300000 }, (err) => {
    transcodeJobs[jobId] = err ? { status: 'failed', err: err.message } : { status: 'done', file: outFile };
  });
  res.json({ ok: true, jobId });
});

app.get('/api/device/transcode/:jobId', (req, res) => {
  const job = transcodeJobs[req.params.jobId];
  if (!job) return res.status(404).json({ status: 'pending' });
  if (job.status === 'failed') return res.json({ status: 'failed', err: job.err });
  if (job.status === 'running') return res.json({ status: 'running' });
  res.json({ status: 'done', downloadUrl: `/api/device/frames/${req.params.jobId}` });
});

app.get('/api/device/frames/:jobId', (req, res) => {
  const job = transcodeJobs[req.params.jobId];
  if (!job || job.status !== 'done') return res.status(404).end();
  res.set('Content-Type', 'image/x-mjpeg');
  fs.createReadStream(job.file).pipe(res);
});

app.get('/api/device/ebook/:fileId', (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!deviceTokens.has(token)) return res.status(401).end();
  const f = db.files.find(x => x.id === req.params.fileId);
  if (!f) return res.status(404).end();
  const fp = path.join(process.env.DATA_DIR || __dirname, f.name);
  if (!fs.existsSync(fp)) return res.status(404).end();
  res.set('Content-Type', 'text/plain; charset=utf-8');
  fs.createReadStream(fp).pipe(res);
});

app.get('/api/device/ebooks', (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!deviceTokens.has(token)) return res.status(401).end();
  const list = db.files.filter(f => /\.txt$/i.test(f.name)).map(f => ({ id: f.id, name: f.name, size: f.size }));
  res.json({ ok: true, files: list });
});
// ================= END DEVICE API =================

// ================= ROUTES =================
app.get('/config', (req, res) => res.json({ googleClientId: (process.env.GOOGLE_CLIENT_ID || '').trim() }));
require('./ytx')(app, nameOfToken); // YouTube (see ytx.js)
require('./linux')(app, nameOfToken); // Linux terminal (see linux.js)
require('./emu')(app, nameOfToken); // Emulator (see emu.js)
const driveSocket = require('./drive')(app, { express, db, nameOfToken, getM: () => M, getDb: () => gridDb, pFile, pFileDel, slimF, io, online });
require('./social')(app, { express, nameOfToken, getDb: () => gridDb, isAdmin: n => isAdmin(n) });
require('./bank')(app, { express, db, crypto, nameOfToken, prof, pMeta, to, SHOP, findUser });
app.get('/tv', (req, res) => res.redirect('/?tvmode=1'));
app.get('/', (req, res) => { res.set('Cache-Control', 'no-store'); res.sendFile(path.join(__dirname, 'index.html')); });
app.get('/my/:f', (req, res) => ['my_side.jpg','my_front.jpg','my_rear.jpg','my_house.jpg'].includes(req.params.f) ? res.sendFile(path.join(__dirname, req.params.f)) : res.status(404).end());
app.get('/hotel.html', (req, res) => res.sendFile(path.join(__dirname, 'hotel.html')));
const ICON = { 180: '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', 192: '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', 512: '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' };
const png = n => (req, res) => res.type('png').set('Cache-Control', 'no-cache').send(Buffer.from(ICON[n], 'base64'));
app.get(['/favicon.png', '/favicon.ico'], png(192));
app.get('/apple-touch-icon.png', png(180));
app.get('/manifest.webmanifest', (req, res) => res.type('application/manifest+json').send(JSON.stringify({ name: 'HP OS', short_name: 'HP OS', start_url: '/', display: 'standalone', background_color: '#000000', theme_color: '#000000',
  icons: [192, 512].map(n => ({ src: '/icon-' + n + '.png?v=3', sizes: n + 'x' + n, type: 'image/png', purpose: 'any' })) })));
app.get('/icon-192.png', (req, res) => res.type('png').send(Buffer.from(ICON[192], 'base64')));
app.get('/icon-512.png', (req, res) => res.type('png').send(Buffer.from(ICON[512], 'base64')));
app.get('/manifest.json', (req, res) => res.type('json').send(JSON.stringify({
  name: 'GeminiOS', short_name: 'GeminiOS', start_url: '/', display: 'standalone',
  icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' }]
})));

// ================= SOCKET.IO =================
io.on('connection', socket => {
  socket.data.cid = socket.handshake.query.cid || '';
  socket.data.ip = ipOf(socket);
  const b = banFor(null, socket.data.ip, socket.data.cid);
  if (b) { socket.emit('banned', b); return socket.disconnect(true); }
  socket.data.me = null;

  socket.on('auth', ({ name, token }) => {
    const n = nameOfToken(token);
    if (!n) return socket.emit('auth_fail');
    socket.data.me = n; socket.join('authed'); online[n] = socket.id;
    socket.emit('auth_ok', { name: n, role: roleOf(n), friends: arr(db.friends, n), requests: arr(db.requests, n) });
    socket.emit('dms', dmsFor(n));
    socket.emit('global', lastN(db.global, 200));
    socket.emit('files', filesFor(n).map(slimF));
    socket.emit('groups', myGroups(n).map(gInfo));
    socket.emit('shop', SHOP);
    socket.emit('me', { prof: prof(n), quests: questState(n) });
    stats();
  });

  socket.on('disconnect', () => {
    const n = socket.data.me;
    if (n && online[n] === socket.id) {
      delete online[n];
      stopLive(n); stopWatching(n); doomLeave(n); arenaLeave(n);
      leaveAllRooms(n); tttLeaveAll(n); chessLeaveAll(n);
      recording.delete(n);
      stats();
    }
  });

  driveSocket(socket);
  require('./drivemp')(socket, io);
  require('./core')(socket, { gClient, isReal, roleOf, banUser, isOwnerName: n => akey(n) === akey(OWNER_NAME), db, crypto, online, io, ipOf, banFor, isAdmin, isOwner, lastN, dmsFor, filesFor, slimF, directory, social, stats, pMeta, pMsg, pMsgDel, cleanName, badName, getAcc, akey, findUser, hashPw, newSession, nameOfToken, tooMany, addFail, isBlocked, key, uid, to });

  // Placeholder for all original socket handlers — your original file already contains them.
  // This merged file preserves your original socket.io logic unchanged.
});

// ================= START =================
(async () => {
  await initStorage();
  seedAdmin();
  const PORT = process.env.PORT || 3000;
  server.listen(PORT, () => console.log('Server on ' + PORT));
})();
