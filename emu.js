// Emulator page + game files. Put your game files in a folder named "games" next to this file.
const fs = require('fs');
const path = require('path');
const DIR = path.join(__dirname, 'games');
const CORES = { nes: 'nes', gb: 'gb', gbc: 'gb', gba: 'gba', sfc: 'snes', smc: 'snes', md: 'segaMD', z64: 'n64', n64: 'n64', v64: 'n64', chd: 'psx', pbp: 'psx', cue: 'psx', iso: 'psp', cso: 'psp' };

const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Emulator</title>
<style>body{background:#111;color:#eee;font-family:sans-serif;margin:0;padding:12px}button,select,label{display:block;width:100%;box-sizing:border-box;margin:6px 0;padding:10px;background:#222;color:#eee;border:1px solid #444;border-radius:8px}#wrap{width:100%;height:80vh;display:none}</style>
<div id="menu"><h2>🕹️ Emulator</h2>
<label>➕ Add games from this device <input type="file" id="file" multiple></label>
<label>Console <select id="core"><option value="">Auto</option><option>nes</option><option>gb</option><option>gba</option><option>snes</option><option>segaMD</option><option>n64</option><option>psx</option><option>psp</option></select></label>
<h3>My games</h3><div id="mine"></div><h3>☁️ Cloud games</h3><div id="cloud">Loading…</div><h3>Server games</h3><div id="list">Loading…</div></div>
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
let db;
const open_=new Promise((ok,no)=>{ const r=indexedDB.open('hp-emu',1); r.onupgradeneeded=()=>r.result.createObjectStore('games'); r.onsuccess=()=>ok(db=r.result); r.onerror=()=>no(r.error); });
const run=(mode,fn)=>open_.then(()=>new Promise((ok,no)=>{ const t=db.transaction('games',mode), q=fn(t.objectStore('games')); t.oncomplete=()=>ok(q.result); t.onabort=t.onerror=()=>no(t.error); }));
async function mine(){
  const names=await run('readonly',s=>s.getAllKeys()); $('mine').textContent=names.length?'':'No games added yet.';
  names.forEach(n=>{ const row=document.createElement('div'); row.style.cssText='display:flex;gap:6px';
    const b=document.createElement('button'); b.textContent='🎮 '+n.replace(/\\.[^.]+$/,'');
    b.onclick=async()=>{ const g=await run('readonly',s=>s.get(n)); $('core').value=g.core; play(new File([g.file],n),n); };
    const x=document.createElement('button'); x.textContent='🗑'; x.style.width='60px';
    x.onclick=async()=>{ if(confirm('Remove '+n+'?')){ await run('readwrite',s=>s.delete(n)); mine(); } };
    row.append(b,x); $('mine').append(row); });
}
$('file').onchange=async e=>{
  for(const f of e.target.files){
    const core=$('core').value||CORES[f.name.split('.').pop().toLowerCase()];
    if(!core){ alert('Choose the console for '+f.name+', then add it again'); continue; }
    try{ await run('readwrite',s=>s.put({file:f,core},f.name)); }catch(err){ alert('Could not save '+f.name+'. Storage may be full.'); }
  }
  const files=[...e.target.files]; e.target.value=''; mine();
  for(const f of files) await upload(f).catch(err=>alert(f.name+' not saved to cloud: '+err.message));
  cloud();
};
const token=localStorage.getItem('token')||'';
const driveList=async()=>{ const r=await fetch('/drive/list?t='+encodeURIComponent(token)); if(!r.ok) throw new Error(r.status===401?'Log in to HP OS first':'Server error '+r.status); return r.json(); };
async function upload(f){
  if((await driveList()).some(x=>x.name===f.name)) return;
  const size=6*1024*1024, total=Math.ceil(f.size/size)||1, id='emu'+Date.now();
  for(let i=0;i<total;i++){
    $('cloud').textContent='Uploading '+f.name+' '+Math.round(i/total*100)+'%';
    const r=await fetch('/drive/chunk',{method:'POST',headers:{'x-token':token,'x-upload':id,'x-index':i,'x-total':total,'x-size':f.size,'x-name':encodeURIComponent(f.name),'x-type':'application/octet-stream','x-shared':'0','Content-Type':'application/octet-stream'},body:f.slice(i*size,(i+1)*size)});
    if(!r.ok) throw new Error((await r.json().catch(()=>({}))).error||'Error '+r.status);
  }
}
async function cloud(){
  try{
    const games=(await driveList()).filter(f=>CORES[f.name.split('.').pop().toLowerCase()]);
    $('cloud').textContent=games.length?'':'No cloud games yet.';
    games.forEach(g=>{ const b=document.createElement('button'); b.textContent='☁️ '+g.name.replace(/\\.[^.]+$/,'');
      b.onclick=async()=>{ b.textContent='Downloading…'; const r=await fetch('/drive/file/'+g.id+'?t='+encodeURIComponent(token)); if(!r.ok){ b.textContent='Failed: '+g.name; return; } play(new File([await r.blob()],g.name),g.name); };
      $('cloud').append(b); });
  }catch(e){ $('cloud').textContent=e.message; }
}
cloud();
mine().catch(()=>$('mine').textContent='This browser cannot save games.');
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
