// Recorded APAD authorisation against PostgreSQL (src/portal-authorisation.js): an owner records it, a
// different named person confirms it, lookups run only while it is in force, revoking it stops queued
// lookups at execution, and the expiring and unconfirmed alerts follow it. The portal is never contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {loadAdapter} from '../src/portal/adapters.js';
import {claim} from '../src/jobs.js';
import {runLiveJob} from '../src/live.js';
import {evaluateAlerts} from '../src/alerts.js';

test('recorded APAD authorisation',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),port=31973,base='http://127.0.0.1:'+port,VAULT_KEY=randomBytes(32).toString('base64');
 // APAD_TEST_PORTAL_URL keeps the adapter on loopback; no runner is started, so nothing is ever opened.
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'apad',
  APAD_TEST_PORTAL_URL:'http://127.0.0.1:9',VAULT_KEY,ALERTS_ENABLED:'false',WEBHOOKS_ENABLED:'false'};
 process.env.VAULT_KEY=VAULT_KEY;
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{...(key?{Authorization:'Bearer '+key}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,data:await r.json()};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data).slice(0,300));return r.data;}
 const day=async n=>(await db.query(`SELECT to_char((now() AT TIME ZONE 'Asia/Kuala_Lumpur')::date+$1::int,'YYYY-MM-DD') AS d`,[n])).rows[0].d;

 const sfx=randomBytes(3).toString('hex'),password='long-test-password-'+sfx;
 const T=(await req('/admin/tenants',{method:'POST',body:{name:'Auth '+sfx}})).id;
 const O=(await req('/admin/tenants',{method:'POST',body:{name:'Other '+sfx}})).id;
 const S=(await req('/admin/tenants',{method:'POST',body:{name:'Sandbox '+sfx,sandbox:true}})).id;
 const A=(await req('/admin/accounts',{method:'POST',body:{tenantId:T,label:'Fleet '+sfx,username:'u',password:'p',consent:true,consentReference:'test'}})).id;
 await db.query("INSERT INTO browser_sessions(tenant_id,account_id,state_ciphertext,status,imported_by) VALUES($1,$2,'x','valid','test')",[T,A]);
 const X=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Client '+sfx}});
 await req('/admin/grants',{method:'PUT',body:{tenantId:T,accountId:A,appId:X.id,permissions:['lookup']}});
 const users={};
 for(const [name,role,tenantId] of [['oz','owner',null],['ola','owner',null],['ann','operator',T],['vic','viewer',T],['out','operator',O]]){
  const u=await req('/admin/users',{method:'POST',body:{username:name+'-'+sfx,password,role,tenantId}});
  users[name]={id:u.id,username:name+'-'+sfx,token:(await req('/admin/session/login',{method:'POST',key:'',body:{username:name+'-'+sfx,password}})).token};
 }
 const as=who=>users[who]?.token??secret;
 const lookup=status=>req(`/v1/accounts/${A}/lookup`,{method:'POST',key:X.key,body:{type:'apad.vehicle',input:{plate:'ABC1234'}},status});
 const list=async(who='ann')=>(await req('/admin/portal-authorisations?tenantId='+T,{key:as(who)}));
 const record=(body,who='oz',status=201)=>req('/admin/portal-authorisations',{method:'POST',key:as(who),body:{tenantId:T,adapter:'apad',lookups:['apad.vehicle'],...body},status});
 const confirm=(id,who,status=200)=>req(`/admin/portal-authorisations/${id}/confirm`,{method:'POST',key:as(who),body:{tenantId:T},status});
 const revoke=(id,who,reason,status=200)=>req(`/admin/portal-authorisations/${id}/revoke`,{method:'POST',key:as(who),body:{tenantId:T,reason},status});
 const alerts=async()=>{await evaluateAlerts(db,{wait:true});return (await db.query('SELECT kind,subject FROM alerts WHERE tenant_id=$1 AND resolved_at IS NULL ORDER BY kind',[T])).rows;};

 assert.equal((await req('/admin/portal')).needsAuthorisation,true);
 // Nothing recorded: lookups and bulk lookups are refused.
 assert.equal((await lookup(403)).error,'not_authorised');
 assert.equal((await req(`/v1/accounts/${A}/batches`,{method:'POST',key:X.key,body:{type:'apad.vehicle',items:[{plate:'ABC1234'}]},status:403})).error,'not_authorised');
 assert.deepEqual((await list()).authorisations,[]);

 // Only a named gateway owner records one, and only well-formed.
 const [yesterday,in10,in11,in400,past]=await Promise.all([day(-1),day(10),day(11),day(400),day(-30)]);
 const ok={reference:'APAD/IBL/2026/0042',validFrom:yesterday,validUntil:in10,note:'Letter dated 1 Dec 2026'};
 assert.equal((await record(ok,'ann',403)).error,'forbidden');
 assert.equal((await record(ok,'bootstrap',403)).error,'named_user_required');
 assert.deepEqual((await record({reference:'',lookups:[],validFrom:'2026-02-30',validUntil:in10},'oz',400)).fields,['reference','lookups','validFrom']);
 assert.deepEqual((await record({...ok,validUntil:past},'oz',400)).fields,['validUntil'],'the last day is not before the first');
 assert.deepEqual((await record({...ok,lookups:['fixture.record']},'oz',400)).fields,['lookups'],'only the adapter\'s own lookups');
 assert.deepEqual((await record({...ok,adapter:'fixture'},'oz',400)).fields,['adapter']);
 assert.deepEqual((await record({...ok,note:'two\nlines'},'oz',400)).fields,['note']);
 assert.equal((await req('/admin/portal-authorisations',{method:'POST',key:as('oz'),body:{...ok,tenantId:S,lookups:['apad.vehicle']},status:409})).error,'sandbox_organisation');
 const first=(await record(ok)).id;
 let v=(await list()).authorisations[0];
 assert.equal(v.status,'awaiting_confirmation');assert.equal(v.recordedBy,users.oz.username);assert.equal(v.validFrom,yesterday);assert.equal(v.validUntil,in10);assert.equal(v.note,ok.note);
 assert.equal((await lookup(403)).error,'not_authorised','recorded is not enough');
 assert.deepEqual((await alerts()).map(a=>a.kind),['authorisation_unconfirmed']);

 // A different named person who manages the organisation confirms it.
 assert.equal((await confirm(first,'oz',409)).error,'same_person');
 assert.equal((await confirm(first,'vic',403)).error,'forbidden','viewers cannot');
 assert.equal((await confirm(first,'out',403)).error,'forbidden','nor operators of another organisation');
 assert.equal((await confirm(first,'bootstrap',403)).error,'named_user_required');
 assert.equal((await req(`/admin/portal-authorisations/${first}/confirm`,{method:'POST',key:as('ann'),body:{tenantId:O},status:403})).error,'forbidden');
 assert.equal((await req(`/admin/portal-authorisations/${first}/confirm`,{method:'POST',key:as('ola'),body:{tenantId:O},status:404})).error,'not_found','a record is found only in its own organisation');
 v=await confirm(first,'ann');assert.equal(v.status,'in_force');assert.equal(v.confirmedBy,users.ann.username);
 assert.equal((await confirm(first,'ola',409)).error,'already_confirmed');
 const job=(await lookup(202)).jobId;assert.ok(job);
 // Ends within 30 days with nothing to follow it.
 let open=await alerts();assert.deepEqual(open.map(a=>a.kind),['authorisation_expiring']);assert.equal(open[0].subject.until,in10);
 // A confirmed follow-on that starts the day after removes the warning; a future one is "not started".
 const next=(await record({reference:'APAD/IBL/2027/0007',validFrom:in11,validUntil:in400},'ola')).id;
 assert.deepEqual((await alerts()).map(a=>a.kind),['authorisation_expiring','authorisation_unconfirmed'],'unconfirmed does not count yet');
 assert.equal((await confirm(next,'oz')).status,'not_started');
 assert.deepEqual(await alerts(),[]);

 // Revoking the one in force stops the lookup already queued, when it runs.
 assert.equal((await revoke(first,'ann','',400)).error,'invalid_reason');
 assert.equal((await revoke(first,'vic','x',403)).error,'forbidden');
 v=await revoke(first,'ann','Letter withdrawn by APAD');assert.equal(v.status,'revoked');assert.equal(v.revokeReason,'Letter withdrawn by APAD');
 assert.equal((await revoke(first,'ann','again',409)).error,'already_revoked');
 assert.equal((await confirm(first,'ola',409)).error,'revoked');
 assert.equal((await lookup(403)).error,'not_authorised','the follow-on has not started');
 const adapter=loadAdapter('apad',{apadBaseUrl:'http://127.0.0.1:9'});
 const claimed=await claim(db,'auth-test',{sandbox:false,tenantId:T,accountId:A});assert.equal(claimed.id,job);
 await runLiveJob({db,adapter,worker:'auth-test',guard:{page:null,blocked:[],navigationBlocked:()=>false}},claimed);
 assert.deepEqual((await db.query('SELECT status,error FROM jobs WHERE id=$1',[job])).rows[0],{status:'failed',error:'not_authorised'});
 // Nothing in force now and nothing ending soon: the expiry warning does not reappear for the revoked one.
 assert.deepEqual(await alerts(),[]);

 // Every step is audited, with the reference but no note.
 const audit=(await db.query("SELECT actor,action,target FROM audit WHERE tenant_id=$1 AND action LIKE 'portal_authorisation.%' ORDER BY id",[T])).rows;
 assert.deepEqual(audit.map(a=>[a.actor,a.action]),[[users.oz.username,'portal_authorisation.record'],[users.ann.username,'portal_authorisation.confirm'],
  [users.ola.username,'portal_authorisation.record'],[users.oz.username,'portal_authorisation.confirm'],[users.ann.username,'portal_authorisation.revoke']]);
 assert.equal(audit[0].target,`${first} apad ref=APAD/IBL/2026/0042 lookups=apad.vehicle ${yesterday}..${in10}`);
 assert.ok(!audit.some(a=>a.target.includes('Letter dated')));
 // Other organisations' operators cannot read the list.
 assert.equal((await call('/admin/portal-authorisations?tenantId='+T,{key:as('out')})).status,403);
});
