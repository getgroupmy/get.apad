// A fake portal for tests. It is NOT a model of APAD: its pages, selectors and record data are
// invented for testing the gateway's own machinery (sessions, locks, origin blocking, typed lookups)
// and nothing else.
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';

const listen=server=>new Promise(res=>server.listen(0,'127.0.0.1',()=>res(server.address().port)));
const esc=s=>String(s).replace(/[&<>"']/g,c=>`&#${c.charCodeAt(0)};`);

// Fixture records. BROKEN renders a status the adapter's output schema does not allow;
// AWAY redirects the browser to another origin.
export const FIXTURE_RECORDS={
 'ABC-123':{status:'active',validUntil:'2027-01-31'},
 'OLD-1':{status:'expired',validUntil:'2025-06-30'},
 'NEW-9':{status:'pending',validUntil:''},
 'BROKEN':{status:'wibble',validUntil:'31/01/2027'},
};

export async function startFakePortal({username='fixture-user',password='fixture-pass'}={}){
 const sessions=new Set(),beacons=[],lookups=[];let homeHits=0;
 // A second origin the portal pages try to contact; the gateway must block it.
 const other=createServer((req,res)=>{beacons.push(req.url);res.end('ok');});const otherPort=await listen(other);
 const otherUrl=`http://127.0.0.1:${otherPort}`;
 const server=createServer((req,res)=>{
  const url=new URL(req.url,'http://x');
  const sid=/(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie||'')?.[1],signedIn=!!sid&&sessions.has(sid);
  const html=(body,status=200)=>{res.writeHead(status,{'Content-Type':'text/html'});res.end('<!doctype html><title>Fixture portal</title>'+body);};
  const toLogin=()=>{res.writeHead(303,{Location:'/login'});res.end();};
  if(req.method==='GET'&&url.pathname==='/login')return html('<form method="post" action="/login"><input name="u" id="u"><input name="p" id="p" type="password"><button id="go">Sign in</button></form>');
  if(req.method==='POST'&&url.pathname==='/login'){let b='';req.on('data',d=>b+=d);req.on('end',()=>{const f=new URLSearchParams(b);if(f.get('u')===username&&f.get('p')===password){const s=randomBytes(16).toString('hex');sessions.add(s);res.writeHead(303,{'Set-Cookie':`sid=${s}; Path=/; HttpOnly; SameSite=Lax`,Location:'/home'});return res.end();}html('<p id="error">Wrong details</p>',401);});return;}
  if(url.pathname==='/home'){homeHits++;if(signedIn)return html(`<main data-fixture="signed-in">Signed in</main><img src="${otherUrl}/beacon?leak=1">`);return toLogin();}
  if(url.pathname==='/records'){
   if(!signedIn)return toLogin();
   const ref=url.searchParams.get('ref')||'';lookups.push(ref);
   if(ref==='AWAY'){res.writeHead(303,{Location:otherUrl+'/elsewhere'});return res.end();}
   const rec=FIXTURE_RECORDS[ref];
   const body=rec?`<dl data-fixture="record"><dt>Reference</dt><dd data-field="reference">${esc(ref)}</dd><dt>Status</dt><dd data-field="status">${esc(rec.status)}</dd><dt>Valid until</dt><dd data-field="valid-until">${esc(rec.validUntil)}</dd></dl>`:'<p data-fixture="not-found">No record found</p>';
   return html(`<main data-fixture="signed-in">${body}</main><img src="${otherUrl}/beacon?ref=${encodeURIComponent(ref)}">`);
  }
  res.writeHead(404);res.end();
 });
 const port=await listen(server);
 return {url:`http://127.0.0.1:${port}`,otherUrl,username,password,beacons,lookups,get homeHits(){return homeHits;},
  expireAll(){sessions.clear();},close(){server.close();other.close();}};
}
