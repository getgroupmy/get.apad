// Pausing an account against PostgreSQL, on a sandbox organisation (simulated portal): clients' new work
// is refused while queued work waits and runs on resume, other accounts are untouched, the pause can end
// by itself, and every change is audited and raised as an alert.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {GetApadClient} from '../sdk/index.js';

test('pausing an account',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),port=31977,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'disabled',
  VAULT_KEY:randomBytes(32).toString('base64'),SANDBOX_DELAY_MS:'20',SANDBOX_POLL_MS:'100',ALERTS_ENABLED:'false',HOUSEKEEPING_MS:'300',WEBHOOKS_ENABLED:'false'};
 delete env.SUBMISSIONS_ENABLED;
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{...(key?{Authorization:'Bearer '+key}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data=text;try{data=JSON.parse(text);}catch{}return {status:r.status,data,headers:r.headers};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data).slice(0,300));return r.data;}
 const audits=async action=>(await db.query('SELECT actor,target FROM audit WHERE tenant_id=$1 AND action=$2 ORDER BY id',[T,action])).rows;
 async function until(fn,what){for(let i=0;i<100;i++){const v=await fn();if(v)return v;await sleep(100);}assert.fail('timed out: '+what);}

 const sfx=randomBytes(3).toString('hex');
 const T=(await req('/admin/tenants',{method:'POST',body:{name:'Pause '+sfx,sandbox:true}})).id;
 const A=(await req('/admin/accounts',{method:'POST',body:{tenantId:T,label:'Fleet A '+sfx}})).id,B=(await req('/admin/accounts',{method:'POST',body:{tenantId:T,label:'Fleet B '+sfx}})).id;
 const R=(await req('/admin/accounts',{method:'POST',body:{tenantId:T,label:'Gone '+sfx}})).id;await req(`/admin/accounts/${R}/revoke`,{method:'POST',body:{tenantId:T}});
 const X=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Client '+sfx}});
 for(const acc of [A,B])await req('/admin/grants',{method:'PUT',body:{tenantId:T,accountId:acc,appId:X.id,permissions:['lookup','prepare','submit']}});
 const apad=new GetApadClient({baseUrl:base,apiKey:X.key});
 const lookup=acc=>call(`/v1/accounts/${acc}/lookup`,{method:'POST',key:X.key,body:{type:'fixture.record',input:{reference:'R-1'}}});

 // Validation and who can be paused.
 assert.deepEqual(await req(`/admin/accounts/${A}/pause`,{method:'POST',body:{tenantId:T},status:400}),{error:'invalid_reason'});
 assert.deepEqual(await req(`/admin/accounts/${A}/pause`,{method:'POST',body:{tenantId:T,reason:'x',until:new Date(Date.now()-1000).toISOString()},status:400}),{error:'invalid_until',maxDays:30});
 assert.deepEqual(await req(`/admin/accounts/${R}/pause`,{method:'POST',body:{tenantId:T,reason:'x'},status:409}),{error:'not_active'});
 await req(`/admin/accounts/00000000-0000-4000-8000-000000000000/pause`,{method:'POST',body:{tenantId:T,reason:'x'},status:404});
 assert.deepEqual(await req(`/admin/accounts/${A}/resume`,{method:'POST',body:{tenantId:T},status:409}),{error:'not_paused'});

 // A submission waiting for approval, then the pause.
 const sub=await apad.prepareAndRequest(A,{type:'fixture.application',idempotencyKey:'p-'+sfx,payload:{applicant:'Alice Tan',vehicles:2,startDate:'2027-01-15'}});
 const draft=await apad.createDraft(A,{type:'fixture.application',idempotencyKey:'d-'+sfx,payload:{applicant:'Bob Lim',vehicles:1,startDate:'2027-01-15'}});
 const paused=await req(`/admin/accounts/${A}/pause`,{method:'POST',body:{tenantId:T,reason:'Portal maintenance'}});assert.ok(paused.pausedAt);assert.equal(paused.until,null);
 assert.deepEqual((await audits('account.pause')).map(a=>[a.actor,a.target]),[['bootstrap',`${A} until=none reason=Portal maintenance`]]);

 // Clients' new work is refused; the reason is never shown to them; other accounts work.
 let r=await lookup(A);assert.equal(r.status,409);assert.deepEqual(r.data,{error:'account_paused',until:null});assert.equal(r.headers.get('retry-after'),null);
 assert.deepEqual(await req(`/v1/accounts/${A}/batches`,{method:'POST',key:X.key,body:{type:'fixture.record',items:[{reference:'R-1'}]},status:409}),{error:'account_paused',until:null});
 await assert.rejects(apad.requestSubmission(draft.id,draft.payloadHash),e=>e.status===409&&e.code==='account_paused'&&e.until===null);
 assert.ok((await apad.createDraft(A,{type:'fixture.application',idempotencyKey:'d2-'+sfx,payload:{applicant:'C',vehicles:1,startDate:'2027-01-15'}})).id,'drafts can still be prepared');
 const list=await apad.listAccounts();assert.deepEqual(list.filter(x=>x.id===A).map(x=>[x.paused,x.pausedUntil]),[[true,null]]);assert.equal(list.find(x=>x.id===B).paused,false);
 assert.ok(!JSON.stringify(list).includes('maintenance'));
 assert.equal((await apad.lookupAndWait(B,'fixture.record',{reference:'R-1'},{intervalMs:100,timeoutMs:20000})).status,'succeeded','other accounts are untouched');

 // Queued work waits: the approved submission's job is not started while paused.
 const job=(await apad.sandboxApprove(sub.id,sub.payloadHash)).jobId;
 await sleep(1200);
 assert.equal((await db.query('SELECT status FROM jobs WHERE id=$1',[job])).rows[0].status,'queued','waits');
 assert.equal((await apad.getSubmission(sub.id)).status,'approved');

 // Alert while paused.
 let open=await req('/admin/alerts/evaluate',{method:'POST',body:{tenantId:T}});const al=open.find(a=>a.kind==='account_paused');
 assert.ok(al);assert.equal(al.severity,'info');assert.equal(al.tab,'accounts');assert.match(al.message,new RegExp(`^Account "Fleet A ${sfx}" has been paused for 0 min by bootstrap with no end set\\. 1 job is waiting\\.`));

 // Changing the pause: an end time, shown to clients with Retry-After.
 const end=new Date(Date.now()+20*60e3).toISOString();
 assert.equal((await req(`/admin/accounts/${A}/pause`,{method:'POST',body:{tenantId:T,reason:'Portal maintenance, extended',until:end}})).until,end);
 assert.equal((await audits('account.pause_update')).length,1);
 r=await lookup(A);assert.deepEqual(r.data,{error:'account_paused',until:end});const ra=Number(r.headers.get('retry-after'));assert.ok(ra>1100&&ra<=1200,String(ra));

 // Resume: the waiting job runs.
 assert.deepEqual(await req(`/admin/accounts/${A}/resume`,{method:'POST',body:{tenantId:T}}),{ok:true});
 assert.equal((await apad.waitForSubmission(sub.id,{intervalMs:100,timeoutMs:20000})).status,'submitted');
 assert.equal((await audits('account.resume')).at(-1).actor,'bootstrap');
 assert.equal((await apad.listAccounts()).find(x=>x.id===A).paused,false);
 open=await req('/admin/alerts/evaluate',{method:'POST',body:{tenantId:T}});assert.ok(!open.some(a=>a.kind==='account_paused'),'alert resolves');

 // A pause with an end stops applying at that time, and housekeeping records the resume.
 await req(`/admin/accounts/${B}/pause`,{method:'POST',body:{tenantId:T,reason:'Short',until:new Date(Date.now()+10*60e3).toISOString()}});
 assert.equal((await lookup(B)).status,409);
 await db.query("UPDATE accounts SET paused_until=now()-interval '1 second' WHERE id=$1",[B]);
 assert.equal((await lookup(B)).status,202,'no longer applies');
 await until(async()=>(await audits('account.resume')).some(a=>a.target===B+' scheduled'),'scheduled resume recorded');
 const row=(await db.query('SELECT paused_at,pause_reason,paused_until FROM accounts WHERE id=$1',[B])).rows[0];assert.deepEqual(row,{paused_at:null,pause_reason:null,paused_until:null});
 await sleep(800);assert.equal((await audits('account.resume')).filter(a=>a.target===B+' scheduled').length,1,'once');

 // Viewers cannot pause.
 const password='long-test-password-'+sfx;await req('/admin/users',{method:'POST',body:{username:'viewer-'+sfx,password,role:'viewer',tenantId:T}});
 const viewer=(await req('/admin/session/login',{method:'POST',key:'',body:{username:'viewer-'+sfx,password}})).token;
 await req(`/admin/accounts/${A}/pause`,{method:'POST',key:viewer,body:{tenantId:T,reason:'x'},status:403});
});
