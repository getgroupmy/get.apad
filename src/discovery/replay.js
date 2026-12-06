// Serves masked snapshots as pages on a loopback address, so a draft adapter and its fixture tests can
// run without the portal. Masked text is replaced by stand-in characters (x -> a, X -> A, 9 -> 1),
// which keeps its shape: a masked date stays a valid-looking date.
import http from 'node:http';

const VOID=new Set(['input','br','hr','wbr','col','iframe','frame']);
const esc=s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
export const standIn=s=>s.replace(/X/g,'A').replace(/x/g,'a').replace(/9/g,'1');
const local=u=>{const p=String(u).split('?')[0];return /^https?:/.test(p)||p.includes('*')?'#':p||'#';};

function render(n){
 if('x' in n)return esc(n.k?n.x:standIn(n.x));
 const a=Object.entries(n.a||{}).filter(([k,v])=>v!=='*'&&!(k==='src')).map(([k,v])=>' '+k+'="'+esc(k==='href'||k==='action'?local(v):v)+'"').join('');
 if(n.t==='iframe'||n.t==='frame')return '';
 if(VOID.has(n.t))return `<${n.t}${a}>`;
 const inner=n.t==='select'?(n.o||[]).map(o=>`<option>${esc(standIn(o))}</option>`).join(''):(n.c||[]).map(render).join('');
 return `<${n.t}${a}>${inner}</${n.t}>`;
}

export function renderHtml(snapshot){
 const body=snapshot.body||{t:'body'};
 return '<!doctype html><meta charset="utf-8"><title>'+esc(standIn(snapshot.title||''))+'</title>'+render(body.t==='body'?body:{t:'body',c:[body]});
}

/**
 * Starts a replay server. Each snapshot answers GET and POST at its own path; when several share a
 * path, show(name) picks which one answers (the first by default). Returns {url, show, close}.
 */
export async function startReplay(snapshots){
 const byPath=new Map(),active=new Map();
 for(const s of snapshots){const p=local(s.url);if(p==='#')continue;if(!byPath.has(p))byPath.set(p,[]);byPath.get(p).push(s);}
 const server=http.createServer((req,res)=>{
  const path=new URL(req.url,'http://x').pathname,list=byPath.get(path);
  req.resume();
  if(!list||!['GET','POST'].includes(req.method)){res.writeHead(404);return res.end();}
  const snap=list.find(s=>s.name===active.get(path))||list[0];
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});res.end(renderHtml(snap));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 return {url:'http://127.0.0.1:'+server.address().port,
  show(name){const s=snapshots.find(x=>x.name===name);if(!s)throw Error('No snapshot named '+name);active.set(local(s.url),name);},
  close:()=>new Promise(r=>server.close(()=>r()))};
}
