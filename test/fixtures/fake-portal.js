// A fake portal for tests. It is NOT a model of APAD: its pages, selectors and record data are
// invented for testing the gateway's own machinery (sessions, locks, origin blocking, typed lookups)
// and nothing else.
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';

const listen=server=>new Promise(res=>server.listen(0,'127.0.0.1',()=>res(server.address().port)));
const esc=s=>String(s).replace(/[&<>"']/g,c=>`&#${c.charCodeAt(0)};`);

// Fixture applications (invented): applicant names that trigger special behaviour.
//  REJECT: the portal refuses the form (nothing recorded).
//  SLOW:   the portal records the application, then answers too late (the gateway cannot tell).
//  LOST:   the portal records nothing and never answers.
export const FIXTURE_SLOW_MS=4000;

// Fixture records. BROKEN renders a status the adapter's output schema does not allow;
// AWAY redirects the browser to another origin.
export const FIXTURE_RECORDS={
 'ABC-123':{status:'active',validUntil:'2027-01-31'},
 'OLD-1':{status:'expired',validUntil:'2025-06-30'},
 'NEW-9':{status:'pending',validUntil:''},
 'BROKEN':{status:'wibble',validUntil:'31/01/2027'},
};

// Fixture vehicles, keyed by plate with spaces removed. Invented test data, not APAD's fields.
export const FIXTURE_VEHICLES={
 'WXY1234':{status:'active',validUntil:'2027-03-31',vehicleType:'Bus',owner:'Alice Tan',ownerId:'900101-14-5678',registered:'14/02/2019'},
 'JKL88':{status:'expired',validUntil:'2025-12-31',vehicleType:'Taxi',owner:'Bob Lim',ownerId:'850505-10-1234',registered:'01/07/2015'},
};

export async function startFakePortal({username='fixture-user',password='fixture-pass'}={}){
 const sessions=new Set(),beacons=[],lookups=[],applications=[];let homeHits=0;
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
  if(url.pathname==='/applications/new'){
   if(!signedIn)return toLogin();
   return html('<main data-fixture="signed-in"><form method="post" action="/applications"><input id="applicant" name="applicant"><input id="vehicles" name="vehicles"><input id="start" name="start" type="date"><input id="yourref" name="yourref"><button id="submit">Submit application</button></form></main>');
  }
  if(req.method==='POST'&&url.pathname==='/applications'){
   if(!signedIn)return toLogin();
   let b='';req.on('data',d=>b+=d);req.on('end',()=>{
    const f=new URLSearchParams(b),applicant=f.get('applicant')||'',yourref=f.get('yourref')||'';
    if(applicant==='LOST')return; // never answers, records nothing
    if(applicant==='REJECT'||!/^\d+$/.test(f.get('vehicles')||''))return html('<main data-fixture="signed-in"><p data-fixture="rejected" data-reason="invalid_applicant">Application refused</p></main>',422);
    const receipt='APP-'+String(applications.length+1).padStart(5,'0');
    applications.push({receipt,applicant,vehicles:Number(f.get('vehicles')),start:f.get('start'),yourref});
    const done=()=>html(`<main data-fixture="signed-in"><p data-fixture="receipt">${esc(receipt)}</p></main>`);
    if(applicant==='SLOW')return setTimeout(done,FIXTURE_SLOW_MS);
    done();
   });return;
  }
  if(url.pathname==='/applications'){
   if(!signedIn)return toLogin();
   const ref=url.searchParams.get('yourref')||'',hit=applications.find(a=>a.yourref&&a.yourref===ref);
   return html('<main data-fixture="signed-in">'+(hit?`<p data-fixture="receipt">${esc(hit.receipt)}</p>`:'<p data-fixture="not-found">No application</p>')+'</main>');
  }
  // Signed-in pages for the discovery kit: a navigation bar and a search form.
  const nav='<header><nav><a href="/home">Home</a> <a href="/vehicles/search">Vehicles</a> <a href="/logout">Sign out</a></nav></header>';
  if(url.pathname==='/vehicles/search'){
   if(!signedIn)return toLogin();
   return html(`${nav}<main data-fixture="signed-in"><h1>Vehicle search</h1><form action="/vehicles" method="get"><input type="hidden" name="token" value="t-${randomBytes(4).toString('hex')}"><label for="plate">Plate number</label><input id="plate" name="plate" maxlength="12" required><button type="submit">Search</button></form></main>`);
  }
  if(url.pathname==='/vehicles'){
   if(!signedIn)return toLogin();
   const plate=url.searchParams.get('plate')||'';lookups.push('plate:'+plate);
   const v=FIXTURE_VEHICLES[plate];
   const body=v?`<dl data-fixture="vehicle"><dt>Plate</dt><dd data-field="plate">${esc(plate)}</dd><dt>Status</dt><dd data-field="status">${esc(v.status)}</dd><dt>Valid until</dt><dd data-field="valid-until">${esc(v.validUntil)}</dd><dt>Type</dt><dd data-field="vehicle-type">${esc(v.vehicleType)}</dd><dt>Owner</dt><dd>${esc(v.owner)}</dd><dt>Owner ID</dt><dd>${esc(v.ownerId)}</dd><dt>Registered</dt><dd>${esc(v.registered)}</dd></dl>`:'<p data-fixture="not-found">No vehicle found</p>';
   return html(`${nav}<main data-fixture="signed-in"><h1>Vehicle ${esc(plate)}</h1>${body}</main>`);
  }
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
 return {url:`http://127.0.0.1:${port}`,otherUrl,username,password,beacons,lookups,applications,get homeHits(){return homeHits;},
  expireAll(){sessions.clear();},close(){server.close();other.close();}};
}
