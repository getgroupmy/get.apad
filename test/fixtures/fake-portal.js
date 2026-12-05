// A fake portal for tests. It is NOT a model of APAD: its pages and selectors are invented for
// testing the gateway's own machinery (sessions, locks, origin blocking) and nothing else.
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';

const listen=server=>new Promise(res=>server.listen(0,'127.0.0.1',()=>res(server.address().port)));

export async function startFakePortal({username='fixture-user',password='fixture-pass'}={}){
 const sessions=new Set(),beacons=[];let homeHits=0;
 // A second origin the signed-in page tries to contact; the gateway must block it.
 const other=createServer((req,res)=>{beacons.push(req.url);res.end('ok');});const otherPort=await listen(other);
 const server=createServer((req,res)=>{
  const sid=/(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie||'')?.[1];
  const html=(body,status=200)=>{res.writeHead(status,{'Content-Type':'text/html'});res.end('<!doctype html><title>Fixture portal</title>'+body);};
  if(req.method==='GET'&&req.url==='/login')return html('<form method="post" action="/login"><input name="u" id="u"><input name="p" id="p" type="password"><button id="go">Sign in</button></form>');
  if(req.method==='POST'&&req.url==='/login'){let b='';req.on('data',d=>b+=d);req.on('end',()=>{const f=new URLSearchParams(b);if(f.get('u')===username&&f.get('p')===password){const s=randomBytes(16).toString('hex');sessions.add(s);res.writeHead(303,{'Set-Cookie':`sid=${s}; Path=/; HttpOnly; SameSite=Lax`,Location:'/home'});return res.end();}html('<p id="error">Wrong details</p>',401);});return;}
  if(req.url==='/home'){homeHits++;if(sid&&sessions.has(sid))return html(`<main data-fixture="signed-in">Signed in</main><img src="http://127.0.0.1:${otherPort}/beacon?leak=1">`);res.writeHead(303,{Location:'/login'});return res.end();}
  res.writeHead(404);res.end();
 });
 const port=await listen(server);
 return {url:`http://127.0.0.1:${port}`,otherUrl:`http://127.0.0.1:${otherPort}`,username,password,beacons,get homeHits(){return homeHits;},
  expireAll(){sessions.clear();},close(){server.close();other.close();}};
}
