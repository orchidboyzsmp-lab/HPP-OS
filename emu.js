// Emulator page + game files. Put your game files in a folder named "games" next to this file.
const fs = require('fs');
const path = require('path');
const DIR = path.join(__dirname, 'games');
const CORES = { nes: 'nes', gb: 'gb', gbc: 'gb', gba: 'gba', sfc: 'snes', smc: 'snes', md: 'segaMD', z64: 'n64', n64: 'n64', v64: 'n64', chd: 'psx', pbp: 'psx', cue: 'psx', iso: 'psp', cso: 'psp' };

const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Emulator</title>
<style>body{background:#111;color:#eee;font-family:sans-serif;margin:0;padding:12px}button,select,label{display:block;width:100%;box-sizing:border-box;margin:6px 0;padding:10px;background:#222;color:#eee;border:1px solid #444;border-radius:8px}#wrap{width:100%;height:80vh;display:none}</style>
<div id="menu"><h2>🕹️ Emulator</h2>
<label>Open a game from this device <input type="file" id="file"></label>
<label>Console <select id="core"><option value="">Auto</option><option>nes</option><option>gb</option><option>gba</option><option>snes</option><option>segaMD</option><option>n64</option><option>psx</option><option>psp</option></select></label>
<h3>Server games</h3><div id="list">Loading…</div></div>
<div id="wrap"><div id="game"></div></div>
<script>
const $=id=>document.getElementById(id), CORES=${JSON.stringify(CORES)};
const auth={Authorization:'Bearer '+(localStorage.getItem('token')||'')};
function play(data,name){
  const core=$('core').value||CORES[name.split('.').pop().toLowerCase()];
  if(!core) return alert('Choose the console first');
  $('menu').style.display='none'; $('wrap').style.display='block';
  window.EJS_player='#game'; window.EJS_core=core; window.EJS_gameUrl=data; window.EJS_gameName=name.replace(/\\.[^.]+$/,'');
  window.EJS_pathtodata='https://cdn.emulatorjs.org/4.2.3/data/'; window.EJS_threads=core==='psp'; window.EJS_startOnLoaded=true;
  const s=document.createElement('script'); s.src=window.EJS_pathtodata+'loader.js'; document.body.append(s);
}
$('file').onchange=e=>{ const f=e.target.files[0]; if(f) play(f,f.name); };
fetch('/emu/games',{headers:auth}).then(async r=>{
  if(!r.ok) throw new Error(r.status===401?'Log in to HP OS first':'Server error '+r.status);
  const games=await r.json(); $('list').textContent=games.length?'':'No games on the server yet.';
  games.forEach(n=>{ const b=document.createElement('button'); b.textContent=n; b.onclick=async()=>{
    b.textContent='Downloading '+n+'…';
    const r=await fetch('/emu/game/'+encodeURIComponent(n),{headers:auth});
    if(!r.ok){ b.textContent='Failed: '+n; return; }
    play(new File([await r.blob()],n),n);
  }; $('list').append(b); });
}).catch(e=>$('list').textContent=e.message);
</script>`;

module.exports = (app, nameOfToken) => {
  const user = req => nameOfToken(String(req.headers.authorization || '').replace(/^Bearer /, ''));
  const list = () => { try { return fs.readdirSync(DIR).filter(n => CORES[n.split('.').pop().toLowerCase()]); } catch (e) { return []; } };
  app.get('/emu', (req, res) => {
    res.set({ 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' });
    res.type('html').send(PAGE);
  });
  app.get('/emu/games', (req, res) => user(req) ? res.json(list()) : res.status(401).json({ error: 'Log in first' }));
  app.get('/emu/game/:name', (req, res) => {
    if (!user(req)) return res.status(401).end();
    if (!list().includes(req.params.name)) return res.status(404).end();
    res.sendFile(path.join(DIR, req.params.name));
  });
};
