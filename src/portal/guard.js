// Restricts a portal browser context to approved origins, in two layers.
//
// 1. Network: every context gets its own local forward proxy that only connects to approved
//    origins (CONNECT host:port for https, absolute-form requests for loopback http). Everything
//    the browser does goes through it, including each hop of a redirect chain, frames and workers.
//    This layer is needed because page.route() sees only the FIRST url of a redirect chain: a
//    portal response redirecting elsewhere would otherwise be followed unchecked.
// 2. Routing: page.route() refuses unapproved requests before they leave the browser and records
//    which origins were refused and whether a top-level navigation was among them.
import http from 'node:http';
import net from 'node:net';
import {allowedUrl} from './origins.js';

const hostPort=u=>u.hostname+':'+(u.port||(u.protocol==='https:'?'443':'80'));

// A forward proxy for one browser context. blocked lists refused destinations.
export async function startOriginProxy(origins){
 // sockets: browser-side connections and upstream connections, all destroyed on close so that a
 // portal that never answers cannot keep the worker process alive.
 const blocked=[],sockets=new Set(),track=s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));};
 const tunnels=new Set([...origins].filter(o=>o.startsWith('https:')).map(o=>hostPort(new URL(o))));
 const server=http.createServer((req,res)=>{
  let u;try{u=new URL(req.url);}catch{return req.socket.destroy();}
  if(u.protocol!=='http:'||!origins.has(u.origin)){blocked.push(u.origin);return req.socket.destroy();}
  const headers={...req.headers};delete headers['proxy-connection'];delete headers['proxy-authorization'];
  const up=http.request({host:u.hostname,port:u.port||80,method:req.method,path:u.pathname+u.search,headers,agent:false},r=>{res.writeHead(r.statusCode,r.rawHeaders);r.pipe(res);});
  up.on('socket',track);up.on('error',()=>req.socket.destroy());req.pipe(up);
 });
 server.on('connect',(req,sock,head)=>{
  sock.on('error',()=>{});
  if(!tunnels.has(req.url)){blocked.push('https://'+req.url.replace(/:443$/,''));return sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');}
  const i=req.url.lastIndexOf(':'),up=net.connect(Number(req.url.slice(i+1)),req.url.slice(0,i).replace(/^\[|\]$/g,''),()=>{sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head?.length)up.write(head);up.pipe(sock);sock.pipe(up);});
  track(up);up.on('error',()=>sock.destroy());sock.on('close',()=>up.destroy());
 });
 // WebSocket upgrades and anything else are refused.
 server.on('upgrade',(req,sock)=>{blocked.push('(upgrade)');sock.destroy();});
 server.on('connection',track);
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 return {url:`http://127.0.0.1:${server.address().port}`,blocked,close:()=>new Promise(r=>{for(const s of sockets)s.destroy();server.close(()=>r());})};
}

// A fresh context restricted to `origins`. Returns {context, page, blocked, redirectBlocked, navigationBlocked(), close()}.
// blocked lists every refused origin (both layers); navigationBlocked() is true if a top-level
// navigation was refused or the page ended up anywhere unapproved.
export async function isolatedContext(browser,origins,{storageState}={}){
 const proxy=await startOriginProxy(origins);
 let context;
 try{context=await browser.newContext({storageState,serviceWorkers:'block',acceptDownloads:false,proxy:{server:proxy.url}});}
 catch(e){await proxy.close();throw e;}
 const refused=[];let navigation=false;
 await context.route('**/*',route=>{const req=route.request(),url=req.url();if(allowedUrl(url,origins))return route.continue();let origin='(invalid)';try{origin=new URL(url).origin;}catch{}refused.push(origin);if(req.isNavigationRequest())navigation=true;return route.abort('blockedbyclient');});
 // One page per context: pop-ups are closed at once.
 const page=await context.newPage();
 context.on('page',p=>{if(p!==page)p.close().catch(()=>{});});
 return {context,page,
  get blocked(){return [...new Set([...refused,...proxy.blocked])];},
  // Refused by the proxy: only requests the routing layer never saw, i.e. redirect hops (and frames).
  get redirectBlocked(){return proxy.blocked.length>0;},
  navigationBlocked:()=>navigation||!allowedUrl(page.url(),origins),
  async close(){await context.close().catch(()=>{});await proxy.close();}};
}
