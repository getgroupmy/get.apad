// Portal discovery kit: masking, draft generation and replay, with a real browser. No database.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,writeFile,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from 'playwright';
import {startFakePortal} from './fixtures/fake-portal.js';
import {isolatedContext} from '../src/portal/guard.js';
import {parseOrigins} from '../src/portal/origins.js';
import {validate} from '../src/portal/schema.js';
import {snapshotPage,assertMasked} from '../src/discovery/capture.js';
import {generateDraft,camel,dateOrder} from '../src/discovery/generate.js';
import {startReplay,renderHtml} from '../src/discovery/replay.js';
import {saveSnapshot,loadRun,describeSnapshot} from '../scripts/discover.js';

const PROFILE=`<!doctype html><title>Profile of Alice Tan</title>
<header><nav><a href="/me?id=900101145678">Alice Tan</a> <a href="/logout">Log out</a> <button aria-haspopup="menu">Alice Tan</button></nav></header>
<main id="ctl00_main" class="page owner-view">
 <h1>Vehicle WXY 1234</h1>
 <form id="search" action="/vehicles/WXY1234/details?ref=abc" method="post">
  <input type="hidden" name="__VIEWSTATE" value="secret-viewstate-abc">
  <label for="plate">Plate number:</label><input id="plate" name="plate" value="WXY1234" placeholder="e.g. ABC 1234" maxlength="12" pattern="[A-Z0-9]+">
  <label for="pw">Password</label><input id="pw" name="pw" type="password">
  <select name="owner"><option value="A1">Alice Tan</option><option value="B2">Bob Lim</option></select>
  <button type="submit">Search</button>
 </form>
 <table class="details"><tr><th>Owner</th><td>Alice Tan</td></tr><tr><th>IC number</th><td>900101-14-5678</td></tr></table>
 <table class="people"><thead><tr><th>Name</th><th>Email</th></tr></thead><tbody><tr><th scope="row">Bob Lim</th><td>bob@example.com</td></tr></tbody></table>
 <div><span>Phone:</span><span>012-3456789</span></div>
 <div data-ic="900101145678" data-owner="alice" data-role="panel" aria-label="Edit Alice Tan">Summary</div>
 <a href="/vehicles/WXY1234/details?ref=abc">Details for Alice Tan</a>
</main>`;

test('snapshots keep page structure and labels, and mask what the page says about people',{timeout:60000},async t=>{
 const site=http.createServer((req,res)=>{res.writeHead(200,{'Content-Type':'text/html'});res.end(PROFILE);});
 await new Promise(r=>site.listen(0,'127.0.0.1',r));t.after(()=>site.close());
 const origin='http://127.0.0.1:'+site.address().port;
 const browser=await chromium.launch();t.after(()=>browser.close());
 const g=await isolatedContext(browser,parseOrigins([origin]));t.after(()=>g.close());
 await g.page.goto(origin+'/profile');await g.page.fill('#pw','hunter2-password');
 const snap=await snapshotPage(g.page,{name:'profile'});
 const all=JSON.stringify(snap);
 for(const secret of ['Alice','alice','Bob','900101','5678','3456789','WXY','bob@','secret-viewstate','hunter2','ref=abc','A1','B2'])assert.ok(!all.includes(secret),'leaked '+secret);
 assert.doesNotMatch(all,/\bTan\b|\bLim\b/);
 // Structure and labels survive.
 assert.equal(snap.url,'/profile');assert.equal(snap.title,'Xxxxxxx xx Xxxxx Xxx');
 const f=snap.forms[0];assert.equal(f.method,'post');assert.equal(f.action,'/vehicles/*/details?ref=*');assert.equal(f.hiddenFields,1);
 assert.deepEqual(f.fields.map(x=>[x.label,x.s[0],x.type]),[['Plate number','#plate','text'],['Password','#pw','password'],[null,'select[name="owner"]','select']]);
 assert.equal(f.fields[0].maxlength,12);assert.equal(f.fields[0].pattern,'[A-Z0-9]+');
 assert.deepEqual(f.fields[2].options.map(o=>o.text),['Xxxxx Xxx','Xxx Xxx']);
 assert.deepEqual(f.submit.map(b=>[b.s[0],b.text]),[['#search > button','Search']]);
 assert.deepEqual(snap.pairs.map(p=>[p.label,p.sample,p.how]),[['Owner','Xxxxx Xxx','table-row'],['IC number','999999-99-9999','table-row'],['Name','Xxx Xxx','table-column'],['Email','xxx@xxxxxxx.xxx','table-column'],['Phone','999-9999999','colon']]);
 // Selectors are unique on the live page; attribute values that look like data are masked.
 for(const p of snap.pairs)assert.equal(await g.page.locator(p.s[0]).count(),1,p.s[0]);
 const find=(n,f)=>{if(!n||'x' in n)return null;if(f(n))return n;for(const c of n.c||[]){const r=find(c,f);if(r)return r;}return null;};
 const div=find(snap.body,n=>n.a&&'data-ic' in n.a);assert.deepEqual(div.c,[{x:'Xxxxxxx'}],'unlabelled text is masked');
 assert.deepEqual(div.a,{'data-ic':'*','data-owner':'*','data-role':'panel','aria-label':'Xxxx Xxxxx Xxx'});
 assert.match(all,/"a\[href=\\"\/logout\\"\]","href"/,'sign-out link found by its href');
 // The person can opt in to keeping option texts (lists of values), and nothing else changes.
 const kept=await snapshotPage(g.page,{name:'profile',keepOptions:true});assert.deepEqual(kept.forms[0].fields[2].options.map(o=>o.text),['Alice Tan','Bob Lim']);
 // A snapshot with unmasked text is refused.
 assert.throws(()=>assertMasked({body:{t:'body',c:[{x:'Alice'}]},pairs:[]}),/masking check failed/);
 assert.throws(()=>assertMasked({body:{t:'body',c:[{x:'IC 900101',k:1}]},pairs:[]}),/masking check failed/);
 await assert.rejects(snapshotPage(g.page,{name:'../x'}),/lowercase/);
 assert.equal(g.blocked.length,0);
});

test('helpers: field names and date shapes',()=>{
 const used=new Set();assert.equal(camel('Valid until',used),'validUntil');assert.equal(camel('Valid until',used),'validUntil2');assert.equal(camel('No. Pendaftaran',used),'noPendaftaran');assert.equal(camel('—',used),'field');
 assert.equal(dateOrder('9999-99-99'),'ymd');assert.equal(dateOrder('99/99/9999'),'dmy');assert.equal(dateOrder('9/9/9999'),'dmy');assert.equal(dateOrder('999-9999999'),null);
});

test('capture, generate and replay: a draft plate lookup that works on the portal it was discovered from',{timeout:90000},async t=>{
 const portal=await startFakePortal();t.after(()=>portal.close());
 const origins=parseOrigins([portal.url]);
 const browser=await chromium.launch();t.after(()=>browser.close());
 const dir=await mkdtemp(join(tmpdir(),'discover-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const manifest={run:'test',origins:[...origins],authorisation:'TEST-ONLY fixture portal',snapshots:[]};

 // What an operator does by hand: sign in, open pages, snapshot them.
 const g=await isolatedContext(browser,origins);t.after(()=>g.close());
 const p=g.page,snap=async(name,o)=>{const s=await snapshotPage(p,{name,...o});await saveSnapshot(dir,manifest,s);return s;};
 await p.goto(portal.url+'/login');await snap('sign-in',{login:true});
 await p.fill('#u',portal.username);await p.fill('#p',portal.password);await Promise.all([p.waitForURL('**/home'),p.click('#go')]);
 const search=async plate=>{await p.goto(portal.url+'/vehicles/search');await p.fill('#plate',plate);await Promise.all([p.waitForURL('**/vehicles?**'),p.click('button[type=submit]')]);};
 await p.goto(portal.url+'/vehicles/search');await snap('search');
 await search('WXY1234');const found=await snap('found');
 await search('ZZZ9');await snap('not-found');
 const storageState=await g.context.storageState();

 const {snapshots,manifest:m}=await loadRun(dir);assert.equal(snapshots.length,4);assert.equal(m.snapshots.length,4);
 const raw=JSON.stringify(snapshots);for(const secret of ['WXY1234','Alice','900101','14/02/2019','Bus','ZZZ9','token'+'="t-'])assert.ok(!raw.includes(secret),'snapshot leaked '+secret);
 assert.equal(((await stat(join(dir,'snapshots','found.json'))).mode&0o777),0o600);
 assert.equal(found.url,'/vehicles?token=*&plate=*');
 assert.match(describeSnapshot(found),/Owner ID = 999999-99-9999/);

 const out=generateDraft({type:'fixture.discovered',manifest:m,snapshots,search:'search',result:'found',notFound:'not-found'});
 assert.deepEqual(out.plan.inputs,['plate']);
 assert.deepEqual(out.plan.outputs,['plate','status','validUntil','type','owner','ownerId','registered']);
 assert.equal(out.plan.signed.selector,'a[href="/logout"]');assert.equal(out.plan.notFound.selector,'p[data-fixture="not-found"]');
 assert.equal(out.plan.searchPath,'/vehicles/search');
 // The <dl>'s data-fixture="vehicle" repeats a word of the (masked) heading, so it is masked too and
 // the selector falls back to the page structure, flagged for review.
 assert.match(out.review,/Owner ID \| `main\[data-fixture="signed-in"\] > dl > dd:nth-of-type\(6\)` \| path/);
 assert.match(out.review,/depends on page structure/);
 assert.match(out.review,/confirm the order/);assert.match(out.code,/^\/\/ DRAFT portal adapter/);assert.match(out.code,/NOT VERIFIED/);
 const file=join(dir,'adapter-draft.js');await writeFile(file,out.code);
 const {createDraftAdapter}=await import(pathToFileURL(file).href);

 // The draft drives the portal it came from, through the same origin guard as the worker.
 const draft=createDraftAdapter(portal.url),lookup=draft.lookups['fixture.discovered'];
 assert.deepEqual(validate(lookup.input,{plate:'WXY1234'}).ok,true);assert.equal(validate(lookup.input,{plate:'wxy 1234'}).ok,false);
 const run=async(adapter,plate,state=storageState)=>{const x=await isolatedContext(browser,adapter.origins,{storageState:state});try{return await adapter.lookups['fixture.discovered'].run(x.page,{plate});}finally{await x.close();}};
 const hit=await run(draft,'WXY1234');assert.equal(hit.signedIn,true);
 const v=validate(lookup.output,hit.record);assert.ok(v.ok,JSON.stringify(v));
 assert.deepEqual(hit.record,{found:true,plate:'WXY1234',status:'active',validUntil:'2027-03-31',type:'Bus',owner:'Alice Tan',ownerId:'900101-14-5678',registered:'2019-02-14'});
 assert.deepEqual((await run(draft,'ZZZ9')).record,{found:false,plate:null,status:null,validUntil:null,type:null,owner:null,ownerId:null,registered:null});
 assert.deepEqual(await run(draft,'WXY1234',{cookies:[],origins:[]}),{signedIn:false});

 // Replay: the masked pages stand in for the portal, so fixture tests need no portal at all.
 const replay=await startReplay(snapshots);t.after(()=>replay.close());
 assert.ok(!renderHtml(found).includes('*'));
 const offline=createDraftAdapter(replay.url);
 replay.show('found');const r1=await run(offline,'WXY1234');assert.equal(r1.signedIn,true);assert.ok(validate(lookup.output,r1.record).ok);
 assert.deepEqual(r1.record,{found:true,plate:'AAA1111',status:'aaaaaa',validUntil:'1111-11-11',type:'Aaa',owner:'Aaaaa Aaa',ownerId:'111111-11-1111',registered:'1111-11-11'});
 replay.show('not-found');assert.equal((await run(offline,'WXY1234')).record.found,false);
 assert.equal(portal.beacons.length,0,'other origin never contacted');
 // Errors that need a person.
 assert.throws(()=>generateDraft({type:'bad',manifest:m,snapshots,search:'search',result:'found'}),/--type/);
 assert.throws(()=>generateDraft({type:'fixture.other',manifest:m,snapshots,search:'found',result:'found'}),/no form/);
 assert.match(generateDraft({type:'fixture.other',manifest:m,snapshots:snapshots.filter(s=>!s.login),search:'search',result:'found'}).review,/No signed-in marker[\s\S]*No not-found page/);
});
