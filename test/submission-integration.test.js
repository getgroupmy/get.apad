import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {chromium} from 'playwright';
import {startFakePortal} from './fixtures/fake-portal.js';
import {loadAdapter} from '../src/portal/adapters.js';
import {openSignIn,captureSession} from '../scripts/reauth.js';
import {claim,expireLeases} from '../src/jobs.js';

test('draft, approval, submission, uncertain outcomes and reconciliation against PostgreSQL and a fake portal',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const portal=await startFakePortal();t.after(()=>portal.close());
 const secret=randomBytes(32).toString('hex'),port=31987,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,VAULT_KEY:randomBytes(32).toString('base64'),PORT:String(port),PORTAL_ADAPTER:'fixture',FIXTURE_PORTAL_URL:portal.url,MFA_REQUIRED:'false',SUBMISSIONS_ENABLED:'true'};
 process.env.VAULT_KEY=env.VAULT_KEY;const {seal}=await import('../src/vault.js');
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 const worker=spawn(process.execPath,['src/worker.js'],{env:{...env,WORKER_POLL_MS:'100',WORKER_ID:'submit-worker',WORKER_JOB_TIMEOUT_MS:'2000'},stdio:'inherit'});
 const stopWorker=()=>new Promise(res=>{if(worker.exitCode!==null)return res();worker.once('exit',res);worker.kill('SIGTERM');});t.after(stopWorker);
 async function req(path,{method='GET',body,status=200,key=secret}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();assert.equal(r.status,status,method+' '+path+' '+JSON.stringify(data));return data;}
 const sfx=randomBytes(3).toString('hex'),tenantId=(await req('/admin/tenants',{method:'POST',body:{name:'Submit '+sfx}})).id;
 const account=(await req('/admin/accounts',{method:'POST',body:{tenantId,label:'Operator account',username:'u',password:'p',consent:true,consentReference:'test'}})).id;
 const preparer=await req('/admin/apps',{method:'POST',body:{tenantId,name:'Preparer'}}),full=await req('/admin/apps',{method:'POST',body:{tenantId,name:'Full client'}}),none=await req('/admin/apps',{method:'POST',body:{tenantId,name:'No access'}}),full2=await req('/admin/apps',{method:'POST',body:{tenantId,name:'Second full client'}});
 // Each client key may burst 30 requests; `client` is the one the helpers act as.
 let client=full;
 const grant=(app,permissions)=>req('/admin/grants',{method:'PUT',body:{tenantId,accountId:account,appId:app.id,permissions}});
 await grant(preparer,['prepare']);await grant(full,['prepare','submit']);await grant(full2,['prepare','submit']);
 // Named console users: approval needs a person, not the bootstrap token.
 const password='long-test-password-'+sfx;
 for(const role of ['operator','viewer'])await req('/admin/users',{method:'POST',body:{username:role+'-'+sfx,password,role,tenantId}});
 const login=async role=>(await req('/admin/session/login',{method:'POST',key:'',body:{username:role+'-'+sfx,password}})).token;
 const operator=await login('operator'),viewer=await login('viewer');

 const adapter=loadAdapter('fixture',{baseUrl:portal.url});const browser=await chromium.launch();t.after(()=>browser.close());
 const signIn=async()=>{const s=await openSignIn(browser,adapter);const cap=captureSession(s.page,adapter,{pollMs:100,timeoutMs:20000});await s.page.fill('#u',portal.username);await s.page.fill('#p',portal.password);await s.page.click('#go');const st=await cap;await s.close();await req(`/admin/accounts/${account}/session`,{method:'PUT',body:{tenantId,storageState:st}});};
 await signIn();

 const types=await req('/v1/submission-types',{key:full.key});assert.deepEqual(types.map(x=>x.type),['fixture.application','fixture.evp_registration']);
 const payload={applicant:'Alice Tan',vehicles:3,startDate:'2027-01-01'};
 const draft=(body,{key=client.key,status=201}={})=>req(`/v1/accounts/${account}/submissions`,{method:'POST',key,status,body:{type:'fixture.application',idempotencyKey:'key-'+randomBytes(6).toString('hex'),payload,...body}});
 // Validation and permissions, before anything is stored.
 await draft({},{key:none.key,status:403});
 assert.deepEqual(await draft({payload:{...payload,vehicles:0}},{status:400}),{error:'invalid_payload',fields:['vehicles']});
 await draft({idempotencyKey:'short'},{status:400});await draft({type:'apad.anything'},{status:400});

 // Idempotency: same key and payload returns the same draft; a different payload under the key is refused.
 const key='order-'+sfx;
 const a=await draft({idempotencyKey:key},{key:preparer.key});assert.equal(a.status,'draft');assert.match(a.payloadHash,/^[0-9a-f]{64}$/);
 const again=await draft({idempotencyKey:key,payload:{startDate:'2027-01-01',vehicles:3,applicant:'Alice Tan'}},{key:preparer.key,status:200});assert.equal(again.id,a.id);
 assert.equal((await draft({idempotencyKey:key,payload:{...payload,vehicles:4}},{key:preparer.key,status:409})).error,'idempotency_conflict');
 const row=(await db.query('SELECT payload_ciphertext FROM submissions WHERE id=$1',[a.id])).rows[0];assert.ok(!row.payload_ciphertext.includes('Alice'),'payload encrypted at rest');

 // The preparing client cannot ask for submission; the full client must quote the hash.
 await req(`/v1/submissions/${a.id}/request`,{method:'POST',key:preparer.key,body:{payloadHash:a.payloadHash},status:403});
 const b=await draft({});await req(`/v1/submissions/${b.id}`,{key:preparer.key,status:404});
 await req(`/v1/submissions/${b.id}/request`,{method:'POST',key:full.key,body:{payloadHash:'0'.repeat(64)},status:409});
 const ask=async id=>{const s=await req(`/v1/submissions/${id}`,{key:client.key});return req(`/v1/submissions/${id}/request`,{method:'POST',key:client.key,body:{payloadHash:s.payloadHash}});};
 assert.equal((await ask(b.id)).status,'pending_approval');
 await req(`/v1/submissions/${b.id}/request`,{method:'POST',key:full.key,body:{payloadHash:b.payloadHash},status:409});
 assert.equal(portal.applications.length,0,'nothing sent without approval');

 // Approval: a named operator, for the exact hash.
 const approve=(id,hash,{key=operator,status=202}={})=>req(`/admin/submissions/${id}/approve`,{method:'POST',key,status,body:{tenantId,payloadHash:hash}});
 assert.equal((await approve(b.id,b.payloadHash,{key:secret,status:403})).error,'named_user_required');
 await approve(b.id,b.payloadHash,{key:viewer,status:403});
 assert.equal((await approve(b.id,'f'.repeat(64),{status:409})).error,'hash_mismatch');
 const view=await req(`/admin/submissions/${b.id}?tenantId=${tenantId}`,{key:operator});assert.deepEqual(view.payload,payload);
 const vview=await req(`/admin/submissions/${b.id}?tenantId=${tenantId}`,{key:viewer});assert.equal(vview.payload,undefined);assert.equal(vview.payloadHidden,true);assert.equal(vview.payloadHash,b.payloadHash);
 await approve(b.id,b.payloadHash);
 // Waits on the database (polling the API would hit the client rate limit), then reads the result as the client.
 const wait=async(id,done=['submitted','rejected','not_submitted','declined','cancelled'])=>{for(let i=0;i<300;i++){const q=await db.query('SELECT status FROM submissions WHERE id=$1',[id]);if(done.includes(q.rows[0]?.status))return req(`/v1/submissions/${id}`,{key:client.key});await sleep(100);}throw Error('submission did not settle');};
 const sent=await wait(b.id);assert.equal(sent.status,'submitted');assert.deepEqual(sent.receipt,{receiptNumber:'APP-00001'});assert.equal(sent.attempts,1);
 assert.deepEqual(portal.applications.map(x=>x.yourref),[b.id],'sent once, carrying the gateway reference');
 assert.equal((await approve(b.id,b.payloadHash,{status:409})).error,'invalid_state');
 const auditRows=(await db.query("SELECT actor,target FROM audit WHERE tenant_id=$1 AND action='submission.approve'",[tenantId])).rows;assert.deepEqual(auditRows,[{actor:'operator-'+sfx,target:b.id+' '+b.payloadHash}]);

 const flow=async applicant=>{const s=await draft({payload:{...payload,applicant}});await ask(s.id);await approve(s.id,s.payloadHash);return s;};
 // The portal refuses: rejected, with its reason.
 const rej=await wait((await flow('REJECT')).id);assert.equal(rej.status,'rejected');assert.equal(rej.error,'invalid_applicant');
 // The portal records it but answers too late: uncertain, then found by reconciliation. Never resent.
 const slow=await flow('SLOW');
 const slowDone=await wait(slow.id,['submitted','not_submitted']);assert.equal(slowDone.status,'submitted');assert.equal(slowDone.error,'confirmed_by_reconciliation');assert.match(slowDone.receipt.receiptNumber,/^APP-\d{5}$/);
 assert.equal(portal.applications.filter(x=>x.applicant==='SLOW').length,1,'sent exactly once');
 const slowJobs=(await db.query('SELECT kind,status,error FROM jobs WHERE submission_id=$1 ORDER BY created_at',[slow.id])).rows;
 assert.deepEqual(slowJobs.map(j=>[j.kind,j.status,j.error]),[['submit','failed','job_timeout'],['reconcile','succeeded',null]]);
 // The portal records nothing and never answers: uncertain, then not found. Not resent; a person decides.
 const lost=await flow('LOST');const lostDone=await wait(lost.id);assert.equal(lostDone.status,'not_submitted');assert.equal(lostDone.error,'not_found_on_portal');
 assert.equal((await db.query("SELECT count(*)::int AS n FROM jobs WHERE submission_id=$1 AND kind='submit'",[lost.id])).rows[0].n,1,'one submit attempt only');
 await req(`/admin/submissions/${lost.id}/decline`,{method:'POST',key:operator,body:{tenantId}});assert.equal((await req(`/v1/submissions/${lost.id}`,{key:full.key})).status,'declined');

 // A payload changed after approval is refused before the portal is contacted.
 const tampered=await draft({payload:{...payload,applicant:'Bob Lee'}});await ask(tampered.id);
 await db.query('UPDATE submissions SET payload_ciphertext=$2 WHERE id=$1',[tampered.id,seal(JSON.stringify({...payload,applicant:'Mallory'}),'submission/'+tenantId+'/'+tampered.id)]);
 await approve(tampered.id,tampered.payloadHash);const tam=await wait(tampered.id);assert.equal(tam.status,'not_submitted');assert.equal(tam.error,'integrity_check_failed');
 assert.ok(!portal.applications.some(x=>['Mallory','Bob Lee'].includes(x.applicant)));

 // Signed out before the form: certainly not sent. Re-approval waits for a person to sign in again.
 portal.expireAll();const out=await flow('Carol Ng');const outDone=await wait(out.id);assert.equal(outDone.status,'not_submitted');assert.equal(outDone.error,'not_signed_in');
 assert.equal((await approve(out.id,out.payloadHash,{status:409})).error,'needs_reauth');
 await signIn();await approve(out.id,out.payloadHash);const second=await wait(out.id);assert.equal(second.status,'submitted');assert.equal(second.attempts,2);
 assert.equal(portal.applications.filter(x=>x.applicant==='Carol Ng').length,1);

 // The client can withdraw a draft; the client without access cannot see it.
 const c=await draft({});await req(`/v1/submissions/${c.id}`,{key:none.key,status:404});
 assert.equal((await req(`/v1/submissions/${c.id}/cancel`,{method:'POST',key:full.key})).status,'cancelled');await ask(c.id).catch(()=>{});
 await stopWorker();client=full2;

 // A worker lost mid-submission: the outcome is unknown, so the submission is uncertain and only reconciled.
 const lose=async name=>{const s=await draft({payload:{...payload,applicant:name}});await ask(s.id);await approve(s.id,s.payloadHash);return s;};
 const mid=await lose('Dan Ho');const job=await claim(db,'crashed',{sandbox:false});assert.equal(job.submission_id,mid.id);
 await db.query("UPDATE submissions SET status='submitting' WHERE id=$1",[mid.id]);await db.query("UPDATE jobs SET lease_until=now()-interval '1 second' WHERE id=$1",[job.id]);
 await expireLeases(db);
 assert.equal((await req(`/v1/submissions/${mid.id}`,{key:client.key})).status,'uncertain');
 assert.deepEqual((await db.query("SELECT kind,status FROM jobs WHERE submission_id=$1 ORDER BY created_at",[mid.id])).rows,[{kind:'submit',status:'failed'},{kind:'reconcile',status:'queued'}]);
 assert.equal((await req(`/admin/submissions/${mid.id}/reconcile`,{method:'POST',key:operator,body:{tenantId},status:409})).error,'already_queued');
 // (Cancel that reconciliation so the next claim picks the next scenario's job.)
 await db.query("UPDATE jobs SET status='cancelled',finished_at=now() WHERE submission_id=$1 AND status='queued'",[mid.id]);
 // Lost before it reached the portal: certainly not sent.
 const early=await lose('Eve Lim');const job2=await claim(db,'crashed',{sandbox:false});assert.equal(job2.submission_id,early.id);
 await db.query("UPDATE jobs SET lease_until=now()-interval '1 second' WHERE id=$1",[job2.id]);await expireLeases(db);
 const e=await req(`/v1/submissions/${early.id}`,{key:client.key});assert.equal(e.status,'not_submitted');assert.equal(e.error,'worker_lost_before_submit');

 // Revoking the account withdraws open drafts.
 const open=await draft({});await req(`/admin/accounts/${account}/revoke`,{method:'POST',body:{tenantId}});
 assert.equal((await db.query('SELECT status FROM submissions WHERE id=$1',[open.id])).rows[0].status,'cancelled');
 const snap=await req('/admin/snapshot');assert.ok(snap.submissions.length>=8);assert.ok(snap.submissions.every(s=>!('payload_ciphertext' in s)&&!('receipt_ciphertext' in s)));
});
