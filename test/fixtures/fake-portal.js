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

// Fixture eVP vehicles (invented), for the eVP types (src/portal/evp.js). The pages are the fixture's own,
// not iSPKP's: only the shape of the data follows the findings in docs/ISPKP-EVP-FINDINGS.md. Address,
// chassis and engine number are on the page so tests can check the adapter does not read them.
// TST3003 has a body type with no class mapping; EVPBROKEN renders a year the output type refuses.
// WXY1234 and JKL88 are the general plate-lookup vehicles other tests use.
export const FIXTURE_EVP_VEHICLES={
 'TST1001':{status:'A',colour:'PTH',make:'PRO',model:'TEST SEDAN 1.6',yearMade:'2021',engineCc:'1597',registeredOn:'2021-03-15',bodyType:'MKR',usageType:'AB',seats:'5',ownerName:'ALICE TAN',address:'1 JALAN UJIAN ',chassisNo:'TESTCHASSIS0001',engineNo:'TESTENG0001'},
 'TST2002':{status:'A',colour:'HTM',make:'TOY',model:'TEST SUV 2.0',yearMade:'2019',engineCc:'1998',registeredOn:'2019-11-02',bodyType:'JIP',usageType:'AD',seats:'7',ownerName:'SYARIKAT UJIAN SDN. BHD.',address:'2 JALAN CONTOH ',chassisNo:'TESTCHASSIS0002',engineNo:'TESTENG0002'},
 'TST3003':{status:'A',colour:'BRU',make:'HIN',model:'TEST LORRY',yearMade:'2015',engineCc:'7684',registeredOn:'2015-06-30',bodyType:'LRY',usageType:'AB',seats:'3',ownerName:'BOB LIM',address:'3 JALAN SAMPEL ',chassisNo:'TESTCHASSIS0003',engineNo:'TESTENG0003'},
 'WXY1234':{status:'A',colour:'PTH',make:'HIN',model:'TEST BUS',yearMade:'2019',engineCc:'7961',registeredOn:'2019-02-14',bodyType:'BAS',usageType:'AB',seats:'40',ownerName:'ALICE TAN',address:'4 JALAN UJIAN ',chassisNo:'TESTCHASSIS0004',engineNo:'TESTENG0004'},
 'JKL88':{status:'X',colour:'KNG',make:'PRO',model:'TEST TAXI',yearMade:'2015',engineCc:'1597',registeredOn:'2015-07-01',bodyType:'MKR',usageType:'TX',seats:'5',ownerName:'BOB LIM',address:'5 JALAN UJIAN ',chassisNo:'TESTCHASSIS0005',engineNo:'TESTENG0005'},
 'EVPBROKEN':{status:'A',colour:'PTH',make:'PRO',model:'TEST',yearMade:'twenty',engineCc:'1000',registeredOn:'2020-01-01',bodyType:'MKR',usageType:'AB',seats:'5',ownerName:'CARL NG',address:'',chassisNo:'',engineNo:''},
};
const EVP_FIELDS=[['status','Vehicle status'],['colour','Colour'],['make','Vehicle make'],['model','Vehicle model'],['yearMade','Year made','year-made'],['engineCc','Engine (cc)','engine-cc'],['registeredOn','Registration date','registered-on'],['bodyType','Vehicle Body Type','body-type'],['usageType','Usage type','usage-type'],['seats','Seating Capacity'],['ownerName',"Owner's Name",'owner-name']];

export async function startFakePortal({username='fixture-user',password='fixture-pass'}={}){
 const sessions=new Set(),beacons=[],lookups=[],applications=[],evps=[];let homeHits=0;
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
  // eVP (fixture): a Verify form, its result, the registration form, and a list to find a registration by reference.
  if(url.pathname==='/evp'){
   if(!signedIn)return toLogin();
   return html('<main data-fixture="signed-in"><h1>Add eVP</h1><form action="/evp/check" method="get"><label for="evp-regno">Vehicle Reg No.</label><input id="evp-regno" name="regno" maxlength="12"><button id="evp-verify">Verify</button></form></main>');
  }
  if(url.pathname==='/evp/check'){
   if(!signedIn)return toLogin();
   const regno=url.searchParams.get('regno')||'',v=FIXTURE_EVP_VEHICLES[regno];lookups.push('evp:'+regno);
   const body=v?`<p data-fixture="jpj-ok">JPJ check successful</p><dl data-fixture="evp-vehicle"><dt>Vehicle Reg No.</dt><dd data-field="regno">${esc(regno)}</dd>${EVP_FIELDS.map(([k,label,f])=>`<dt>${esc(label)}</dt><dd data-field="${f||k}">${esc(v[k])}</dd>`).join('')}<dt>Address</dt><dd>${esc(v.address)}</dd><dt>Chassis</dt><dd>${esc(v.chassisNo)}</dd><dt>Engine</dt><dd>${esc(v.engineNo)}</dd></dl>`:'<p data-fixture="not-found">JPJ check failed</p>';
   return html(`<main data-fixture="signed-in">${body}</main>`);
  }
  if(url.pathname==='/evp/new'){
   if(!signedIn)return toLogin();
   return html('<main data-fixture="signed-in"><form method="post" action="/evp/applications"><input id="evp-regno" name="regno"><select id="evp-class" name="cls"><option>PERSENDIRIAN MOTOKAR INDIVIDU</option><option>PSDN JIP/VAN/ BAS/KVN INDIVIDU</option><option>PSDN MOTOKAR SYARIKAT</option><option>PSDN JIP/VAN/ BAS/KVN SYARIKAT</option></select><input id="evp-state" name="state"><input id="evp-owner" name="owner"><input id="evp-phone" name="phone"><input id="evp-date" name="date" type="date"><select id="evp-idtype" name="idtype"><option>NO KAD PENGENALAN</option><option>NO PERMASTAUTIN TETAP</option><option>TENTERA</option><option>POLIS</option><option>SYARIKAT</option></select><input id="evp-idno" name="idno"><input id="evp-owner-driver" name="ownerdriver" type="checkbox" value="1"><input id="evp-yourref" name="yourref"><button id="evp-save">Save</button></form></main>');
  }
  if(req.method==='POST'&&url.pathname==='/evp/applications'){
   if(!signedIn)return toLogin();
   let b='';req.on('data',d=>b+=d);req.on('end',()=>{
    const f=new URLSearchParams(b),regno=f.get('regno')||'',v=FIXTURE_EVP_VEHICLES[regno],cls=f.get('cls')||'';
    const refuse=reason=>html(`<main data-fixture="signed-in"><p data-fixture="rejected" data-reason="${esc(reason)}">Not saved</p></main>`,422);
    // The fixture's own refusals, named after the checks the findings list (JPJ check, name check, duplicate, body type).
    if(!v)return refuse('jpj_check_failed');
    if((f.get('owner')||'').trim().toUpperCase()!==v.ownerName)return refuse('name_mismatch');
    if(f.get('ownerdriver')!=='1')return refuse('driver_details_required');
    if(!({MKR:'MOTOKAR',JIP:'JIP/VAN'}[v.bodyType]&&cls.includes({MKR:'MOTOKAR',JIP:'JIP/VAN'}[v.bodyType])))return refuse('invalid_body_type');
    if(evps.some(e=>e.regno===regno))return refuse('duplicate_vehicle');
    const receipt='EVP-TEST-'+String(evps.length+1).padStart(5,'0');
    evps.push({receipt,regno,cls,state:f.get('state'),owner:f.get('owner'),phone:f.get('phone'),date:f.get('date'),idtype:f.get('idtype'),idno:f.get('idno'),yourref:f.get('yourref')||''});
    html(`<main data-fixture="signed-in"><p data-fixture="receipt">${esc(receipt)}</p></main>`);
   });return;
  }
  if(url.pathname==='/evp/applications'){
   if(!signedIn)return toLogin();
   const ref=url.searchParams.get('yourref')||'',hit=evps.find(e=>e.yourref&&e.yourref===ref);
   return html('<main data-fixture="signed-in">'+(hit?`<p data-fixture="receipt">${esc(hit.receipt)}</p>`:'<p data-fixture="not-found">No registration</p>')+'</main>');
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
 return {url:`http://127.0.0.1:${port}`,otherUrl,username,password,beacons,lookups,applications,evps,get homeHits(){return homeHits;},
  expireAll(){sessions.clear();},close(){server.close();other.close();}};
}
