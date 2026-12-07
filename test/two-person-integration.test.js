// Two-person approval against PostgreSQL, on a sandbox organisation (simulated portal): the first
// approval queues nothing, the same person cannot give the second, a lapsed first approval does not
// count, only owners can loosen the rule, and every step is audited.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {GetApadClient} from '../sdk/index.js';

test('two-person approval',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),port=31976,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'disabled',
  VAULT_KEY:randomBytes(32).toString('base64'),SANDBOX_DELAY_MS:'20',SANDBOX_POLL_MS:'100',ALERTS_ENABLED:'false',WEBHOOKS_ENABLED:'false'};
 delete env.SUBMISSIONS_ENABLED;
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{...(key?{Authorization:'Bearer '+key}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data=text;try{data=JSON.parse(text);}catch{}return {status:r.status,data};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data).slice(0,300));return r.data;}
 const audits=async action=>(await db.query('SELECT actor,target FROM audit WHERE tenant_id=$1 AND action=$2 ORDER BY id',[T,action])).rows;

 const sfx=randomBytes(3).toString('hex'),password='long-test-password-'+sfx;
 const T=(await req('/admin/tenants',{method:'POST',body:{name:'Two '+sfx,sandbox:true}})).id;
 const O=(await req('/admin/tenants',{method:'POST',body:{name:'Other '+sfx,sandbox:true}})).id;
 const A=(await req('/admin/accounts',{method:'POST',body:{tenantId:T,label:'Fleet '+sfx}})).id;
 const X=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Client '+sfx}});
 await req('/admin/grants',{method:'PUT',body:{tenantId:T,accountId:A,appId:X.id,permissions:['lookup','prepare','submit']}});
 const users={};
 for(const [name,role,tenantId] of [['ann','operator',T],['ben','operator',T],['cat','operator',T],['vic','viewer',T],['oz','owner',null],['out','operator',O]]){
  const u=await req('/admin/users',{method:'POST',body:{username:name+'-'+sfx,password,role,tenantId}});
  users[name]={id:u.id,username:name+'-'+sfx,token:(await req('/admin/session/login',{method:'POST',key:'',body:{username:name+'-'+sfx,password}})).token};
 }
 const apad=new GetApadClient({baseUrl:base,apiKey:X.key});
 let n=0;const prepare=()=>apad.prepareAndRequest(A,{type:'fixture.application',idempotencyKey:`k${++n}-${sfx}`,payload:{applicant:'Alice Tan',vehicles:n,startDate:'2027-01-15'}});
 const approve=(s,who,status)=>req(`/admin/submissions/${s.id}/approve`,{method:'POST',key:users[who].token,body:{tenantId:T,payloadHash:s.payloadHash},status});
 const rule=(body,who,status)=>req('/admin/approval-rule',{method:'PUT',key:users[who].token,body:{tenantId:T,...body},status});
 const jobsFor=async s=>(await db.query('SELECT count(*)::int AS n FROM jobs WHERE submission_id=$1',[s.id])).rows[0].n;

 // Off by default: one approval sends it, and clients see that one is needed.
 let s=await prepare();assert.deepEqual(s.approvals,{required:1,given:0});
 assert.ok((await approve(s,'ann',202)).jobId);
 assert.equal((await apad.waitForSubmission(s.id,{intervalMs:100,timeoutMs:20000})).status,'submitted');
 assert.equal((await apad.getSubmission(s.id)).approvals,null,'only while waiting');

 // Rule validation and who may set it.
 assert.deepEqual(await rule({twoPerson:true,types:['a','a']},'ann',400),{error:'invalid_rule'});
 await rule({twoPerson:true},'vic',403);await rule({twoPerson:true},'out',403);
 assert.deepEqual(await rule({twoPerson:true,types:['other.type']},'ann'),{twoPerson:true,types:['other.type'],changed:true});
 s=await prepare();assert.deepEqual(s.approvals,{required:1,given:0},'other types still need one');
 assert.deepEqual(await rule({twoPerson:true,types:[]},'ann'),{twoPerson:true,types:[],changed:true},'operators may widen it');
 assert.deepEqual(await rule({twoPerson:true,types:[]},'ann'),{twoPerson:true,types:[],changed:false});
 assert.deepEqual((await apad.getSubmission(s.id)).approvals,{required:2,given:0},'applies to submissions already waiting');

 // First approval: recorded, nothing queued, status unchanged; the same person cannot give the second.
 assert.deepEqual(await approve(s,'ann'),{approvals:{required:2,given:1}});
 assert.equal(await jobsFor(s),0);
 let c=await apad.getSubmission(s.id);assert.equal(c.status,'pending_approval');assert.deepEqual(c.approvals,{required:2,given:1});assert.ok(!JSON.stringify(c).includes('ann-'),'clients never see approvers');
 assert.deepEqual(await approve(s,'ann',409),{error:'same_approver'});
 let v=await req(`/admin/submissions/${s.id}?tenantId=${T}`,{key:users.ben.token});assert.equal(v.approvals.firstBy,users.ann.username);assert.ok(v.approvals.firstAt);
 await approve(s,'vic',403);await approve(s,'out',403);
 await req(`/admin/submissions/${s.id}/approve`,{method:'POST',body:{tenantId:T,payloadHash:s.payloadHash},status:403});
 assert.deepEqual(await req(`/admin/submissions/${s.id}/approve`,{method:'POST',key:users.ben.token,body:{tenantId:T,payloadHash:'0'.repeat(64)},status:409}),{error:'hash_mismatch'});
 // A different person sends it.
 const job=(await approve(s,'ben',202)).jobId;assert.ok(job);
 assert.equal((await apad.waitForSubmission(s.id,{intervalMs:100,timeoutMs:20000})).status,'submitted');
 const sub=(await db.query('SELECT approved_by,first_approved_by FROM submissions WHERE id=$1',[s.id])).rows[0];assert.deepEqual(sub,{approved_by:users.ben.username,first_approved_by:users.ann.username});
 assert.deepEqual((await audits('submission.approve_first')).map(a=>[a.actor,a.target]),[[users.ann.username,s.id+' '+s.payloadHash]]);
 assert.deepEqual((await audits('submission.approve')).slice(-1).map(a=>[a.actor,a.target]),[[users.ben.username,`${s.id} ${s.payloadHash} first=${users.ann.username}`]]);

 // A first approval whose giver can no longer approve does not count: the next approval is the first again.
 s=await prepare();await approve(s,'cat');
 await req(`/admin/users/${users.cat.id}/revoke`,{method:'POST',body:{}});
 assert.deepEqual(await approve(s,'ben'),{approvals:{required:2,given:1}});assert.equal(await jobsFor(s),0);
 assert.ok((await approve(s,'oz',202)).jobId,'an owner can give the second');
 await apad.waitForSubmission(s.id,{intervalMs:100,timeoutMs:20000});

 // Approving again after "not sent" is a new attempt and needs two people again.
 s=await prepare();await approve(s,'ann');await approve(s,'ben',202);await apad.waitForSubmission(s.id,{intervalMs:100,timeoutMs:20000});
 await db.query("UPDATE submissions SET status='not_submitted' WHERE id=$1",[s.id]);
 assert.deepEqual((await apad.getSubmission(s.id)).approvals,{required:2,given:0});
 assert.deepEqual(await approve(s,'ben'),{approvals:{required:2,given:1}});
 await db.query("UPDATE submissions SET status='submitted' WHERE id=$1",[s.id]);

 // Decline still works after a first approval.
 s=await prepare();await approve(s,'ann');await req(`/admin/submissions/${s.id}/decline`,{method:'POST',key:users.ann.token,body:{tenantId:T}});
 c=await apad.getSubmission(s.id);assert.equal(c.status,'declined');assert.equal(c.approvals,null);

 // The sandbox client's own shortcut approves in one step.
 s=await prepare();assert.ok((await apad.sandboxApprove(s.id,s.payloadHash)).jobId);await apad.waitForSubmission(s.id,{intervalMs:100,timeoutMs:20000});

 // Loosening needs an owner; then a waiting first approval is enough on the next approval.
 s=await prepare();await approve(s,'ann');
 assert.deepEqual(await rule({twoPerson:true,types:['fixture.application']},'ann',403),{error:'owner_required'});
 assert.deepEqual(await rule({twoPerson:false},'ben',403),{error:'owner_required'});
 assert.deepEqual(await rule({twoPerson:false},'oz'),{twoPerson:false,types:[],changed:true});
 assert.deepEqual((await apad.getSubmission(s.id)).approvals,{required:1,given:0});
 assert.ok((await approve(s,'ann',202)).jobId,'with the rule off, one approval sends it');
 await apad.waitForSubmission(s.id,{intervalMs:100,timeoutMs:20000});
 assert.deepEqual((await audits('tenant.approval_rule')).map(a=>[a.actor,a.target]),[[users.ann.username,'two_person=on types=other.type'],[users.ann.username,'two_person=on types=all'],[users.oz.username,'two_person=off']]);
 const snap=await req('/admin/snapshot',{key:users.ann.token});const tr=snap.tenants.find(x=>x.id===T);assert.equal(tr.two_person,false);assert.equal(tr.two_person_changed_by,users.oz.username);

 // The waiting alert counts those with one of two approvals.
 await rule({twoPerson:true},'ann');s=await prepare();await approve(s,'ann');const s2=await prepare();
 await db.query("UPDATE submissions SET requested_at=now()-interval '5 hours' WHERE tenant_id=$1 AND status='pending_approval'",[T]);
 const open=await req('/admin/alerts/evaluate',{method:'POST',body:{tenantId:T}});const a=open.find(x=>x.kind==='approvals_waiting');
 assert.match(a.message,/^2 submissions waiting for approval, 1 with one of two approvals, the oldest for 5 h/);assert.equal(a.subject.awaitingSecond,1);assert.ok(s2.id);
});
