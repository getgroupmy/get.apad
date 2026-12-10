// Sandbox organisations against PostgreSQL, with no portal adapter enabled: sandbox keys work end to
// end against the simulated portal, special values act out portal outcomes, and nothing crosses
// between sandbox and live (keys, routes, jobs, usage).
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {GetApadClient} from '../sdk/index.js';
import {classGroup,notFoundVehicle} from '../src/portal/evp.js';

test('sandbox organisations: simulated portal, special values, and separation from live',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),port=31991,base='http://127.0.0.1:'+port,vault=randomBytes(32).toString('base64');
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'disabled',VAULT_KEY:vault,
  SANDBOX_DELAY_MS:'20',SANDBOX_POLL_MS:'100',ALERTS_ENABLED:'false',HOUSEKEEPING_MS:'3600000'};
 delete env.SUBMISSIONS_ENABLED;
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}return {status:r.status,data,headers:r.headers};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data));return r.data;}

 // Organisations: sandbox is set at creation and never changes.
 const sfx=randomBytes(3).toString('hex');
 const L=await req('/admin/tenants',{method:'POST',body:{name:'Live '+sfx}}),S=await req('/admin/tenants',{method:'POST',body:{name:'Sandbox '+sfx,sandbox:true}});
 assert.equal(L.sandbox,false);assert.equal(S.sandbox,true);
 assert.equal((await call('/admin/tenants',{method:'POST',body:{name:'x',sandbox:'yes'}})).status,400);
 const snap=await req('/admin/snapshot');assert.equal(snap.tenants.find(x=>x.id===S.id).sandbox,true);
 await assert.rejects(db.query('UPDATE tenants SET sandbox=false WHERE id=$1',[S.id]),/cannot change between sandbox and live/);

 // Sandbox accounts: a label only, no credentials, a simulated signed-in session.
 const A=(await req('/admin/accounts',{method:'POST',body:{tenantId:S.id,label:'Test fleet',username:'real-user',password:'real-password'}}));
 assert.equal(A.status,'sandbox');
 const row=(await db.query('SELECT credential_ciphertext,consent_at IS NOT NULL AS consent FROM accounts WHERE id=$1',[A.id])).rows[0];
 assert.deepEqual(row,{credential_ciphertext:'',consent:true},'given credentials are not stored');
 await assert.rejects(db.query("UPDATE accounts SET credential_ciphertext='k1.x' WHERE id=$1",[A.id]),/sandbox accounts hold no credentials/);
 assert.equal((await db.query('SELECT status FROM browser_sessions WHERE account_id=$1',[A.id])).rows[0].status,'valid');
 assert.equal((await call(`/admin/accounts/${A.id}/session`,{method:'PUT',body:{tenantId:S.id,storageState:{cookies:[{name:'a',value:'b',domain:'127.0.0.1',path:'/'}]}}})).data.error,'sandbox_account','a real session is never imported');
 const LA=(await req('/admin/accounts',{method:'POST',body:{tenantId:L.id,label:'Live fleet',username:'u',password:'p',consent:true,consentReference:'Letter'}})).id;

 // Keys: sbx_ for sandbox clients, also on rotation.
 const X=await req('/admin/apps',{method:'POST',body:{tenantId:S.id,name:'Dev client'}}),LX=await req('/admin/apps',{method:'POST',body:{tenantId:L.id,name:'Live client'}});
 assert.match(X.key,/^sbx_[0-9a-f]{64}$/);assert.match(LX.key,/^[0-9a-f]{64}$/);
 const rotated=(await req(`/admin/apps/${X.id}/rotate`,{method:'POST',body:{tenantId:S.id}})).key;assert.match(rotated,/^sbx_/);
 await req('/admin/grants',{method:'PUT',body:{tenantId:S.id,accountId:A.id,appId:X.id,permissions:['lookup','prepare','submit']}});
 await req('/admin/grants',{method:'PUT',body:{tenantId:L.id,accountId:LA,appId:LX.id,permissions:['lookup','prepare','submit']}});
 const apad=new GetApadClient({baseUrl:base,apiKey:rotated}),live=new GetApadClient({baseUrl:base,apiKey:LX.key});
 assert.equal(apad.sandbox,true);assert.equal(live.sandbox,false);

 // The same types as the live gateway would offer (the fixture's, with no adapter enabled), marked as sandbox.
 const types=await call('/v1/lookups',{key:rotated});assert.equal(types.headers.get('x-getapad-sandbox'),'true');
 assert.deepEqual(types.data.map(x=>x.type).sort(),['fixture.evp_vehicle_check','fixture.record']);
 assert.equal((await call('/v1/lookups',{key:LX.key})).headers.get('x-getapad-sandbox'),null);
 assert.deepEqual((await apad.request('GET','/v1/submission-types')).map(x=>x.type),['fixture.application','fixture.evp_registration']);
 // The live client is not served by the sandbox: no adapter, no lookups.
 assert.equal((await call(`/v1/accounts/${LA}/lookup`,{method:'POST',key:LX.key,body:{type:'fixture.evp_vehicle_check',input:{plate:'WXY1234'}}})).data.error,'portal_adapter_not_enabled');
 assert.equal((await call(`/v1/sandbox/accounts/${LA}/sign-in`,{method:'POST',key:LX.key,body:{}})).status,404,'sandbox routes do not exist for live keys');
 assert.equal((await call(`/v1/sandbox/accounts/${LA}/sign-in`,{method:'POST',key:rotated,body:{}})).status,403,'nor reach live accounts');

 // Lookups: made-up but stable results of the declared type.
 const one=await apad.lookupAndWait(A.id,'fixture.evp_vehicle_check',{plate:'WXY1234'},{intervalMs:100,timeoutMs:20000});
 assert.equal(one.status,'succeeded');assert.equal(one.result.found,true);assert.equal(one.result.plate,'WXY1234');
 assert.match(one.result.registeredOn,/^\d{4}-\d{2}-\d{2}$/);assert.equal(one.result.classGroup,classGroup(one.result.bodyType));
 assert.deepEqual((await apad.lookupAndWait(A.id,'fixture.evp_vehicle_check',{plate:'WXY1234'},{intervalMs:100})).result,one.result,'the same input gives the same result');
 const nf=await apad.lookupAndWait(A.id,'fixture.evp_vehicle_check',{plate:'SBX404'},{intervalMs:100});
 assert.deepEqual(nf.result,notFoundVehicle('SBX404'));
 const err=await apad.lookupAndWait(A.id,'fixture.record',{reference:'SBX500'},{intervalMs:100});assert.equal(err.status,'failed');assert.equal(err.error,'portal_error');
 const out=await apad.lookupAndWait(A.id,'fixture.record',{reference:'SBX401'},{intervalMs:100});assert.equal(out.status,'needs_reauth');assert.equal(out.error,'not_signed_in');
 await assert.rejects(apad.lookup(A.id,'fixture.record',{reference:'R-1'}),e=>e.status===409&&e.code==='needs_reauth');
 assert.deepEqual(await apad.sandboxSignIn(A.id),{status:'valid'});
 assert.equal((await apad.lookupAndWait(A.id,'fixture.record',{reference:'R-1'},{intervalMs:100})).status,'succeeded');
 assert.equal((await db.query("SELECT count(*)::int AS n FROM audit WHERE tenant_id=$1 AND action='session.sandbox_sign_in'",[S.id])).rows[0].n,1);

 // Submissions: the client approves its own in the sandbox; outcomes follow the payload.
 const send=async(applicant,key)=>{const s=await apad.prepareAndRequest(A.id,{type:'fixture.application',idempotencyKey:key,payload:{applicant,vehicles:2,startDate:'2027-01-15'}});
  assert.equal(s.status,'pending_approval');assert.equal((await apad.sandboxApprove(s.id,s.payloadHash)).jobId.length,36);return apad.waitForSubmission(s.id,{intervalMs:100,timeoutMs:20000});};
 const ok=await send('Alice Tan','k-ok-'+sfx);assert.equal(ok.status,'submitted');assert.match(ok.receipt.receiptNumber,/^APP-\d{5}$/);
 const rej=await send('Sbxreject Lee','k-rej-'+sfx);assert.equal(rej.status,'rejected');assert.equal(rej.error,'sandbox_rejected');
 const unc=await send('Sbxuncertain Ong','k-unc-'+sfx);assert.equal(unc.status,'submitted');assert.equal(unc.error,'confirmed_by_reconciliation');
 const lost=await send('Sbxlost Ng','k-lost-'+sfx);assert.equal(lost.status,'not_submitted');assert.equal(lost.error,'not_found_on_portal');
 const approvedBy=(await db.query('SELECT approved_by FROM submissions WHERE id=$1',[ok.id])).rows[0].approved_by;assert.equal(approvedBy,'app:'+X.id);
 const liveDraft=await live.createDraft(LA,{type:'fixture.application',idempotencyKey:'l-'+sfx,payload:{applicant:'A',vehicles:1,startDate:'2027-01-01'}}).catch(e=>e);
 assert.equal(liveDraft.code,'portal_adapter_not_enabled');
 assert.equal((await call(`/v1/sandbox/submissions/${ok.id}/approve`,{method:'POST',key:LX.key,body:{payloadHash:'a'.repeat(64)}})).status,404);

 // Bulk lookups run in the sandbox too.
 const b=await apad.lookupPlates(A.id,['abc 123','SBX404','QQ77']);
 const done=await apad.waitForBatch(b.id,{intervalMs:200,timeoutMs:30000});assert.equal(done.status,'finished');
 const items=await apad.allBatchItems(b.id);assert.deepEqual(items.map(i=>[i.input.plate,i.result?.found]),[['ABC123',true],['SBX404',false],['QQ77',true]]);

 // Usage is the sandbox organisation's own.
 assert.ok((await apad.getUsage()).lookup.used>=9);
 assert.equal((await db.query('SELECT COALESCE(sum(count),0)::int AS n FROM usage_counts WHERE tenant_id=$1',[L.id])).rows[0].n,0);

 // The portal worker never takes a sandbox job.
 const {claim}=await import('../src/jobs.js');
 await db.query("INSERT INTO jobs(id,tenant_id,account_id,kind,status,requested_by,created_at) VALUES($1,$2,$3,'session_check','queued','test',now()-interval '1 day')",[randomUUID(),S.id,A.id]);
 const taken=await claim(db,'live-worker-'+sfx,{sandbox:false});
 if(taken){assert.notEqual(taken.tenant_id,S.id);await db.query("UPDATE jobs SET status='queued',worker=NULL,started_at=NULL,lease_until=NULL WHERE id=$1",[taken.id]);}
 await assert.rejects(claim(db,'w'),/sandbox/);
 await req(`/admin/accounts/${LA}/sandbox/sign-in`,{method:'POST',body:{tenantId:L.id},status:404});
 await req(`/admin/accounts/${A.id}/sandbox/sign-in`,{method:'POST',body:{tenantId:S.id}});
});
