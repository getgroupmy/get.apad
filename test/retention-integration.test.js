// Data retention and erasure against PostgreSQL: per-organisation periods, what the purge removes and
// keeps, one organisation at a time, the lock, and erasing a revoked account.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';

test('retention periods per organisation, purge, and erasure of a revoked account',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 process.env.VAULT_KEY=randomBytes(32).toString('base64');
 const {seal}=await import('../src/vault.js');const {jobContext,submissionContext,receiptContext,sessionContext,batchItemContext}=await import('../src/portal/session.js');
 const {runRetention}=await import('../src/retention.js');
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),port=31993,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'fixture',FIXTURE_PORTAL_URL:'http://127.0.0.1:9',SUBMISSIONS_ENABLED:'true',
  JOB_RESULT_TTL_HOURS:'24',SUBMISSION_RETENTION_DAYS:'90',BATCH_RETENTION_DAYS:'90',WEBHOOK_RETENTION_DAYS:'30',HOUSEKEEPING_MS:'3600000'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}return {status:r.status,data};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data));return r.data;}

 const sfx=randomBytes(3).toString('hex');
 const T=(await req('/admin/tenants',{method:'POST',body:{name:'Retention '+sfx}})).id,O=(await req('/admin/tenants',{method:'POST',body:{name:'Retention other '+sfx}})).id;
 const acct=async(tenantId,label)=>(await req('/admin/accounts',{method:'POST',body:{tenantId,label,username:'u',password:'p',consent:true,consentReference:'Letter from '+label}})).id;
 const A=await acct(T,'Fleet A'),R=await acct(T,'Fleet R'),OA=await acct(O,'Other fleet');
 const X=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Client X'}}),OX=await req('/admin/apps',{method:'POST',body:{tenantId:O,name:'Other client'}});
 for(const acc of [A,R])await req('/admin/grants',{method:'PUT',body:{tenantId:T,accountId:acc,appId:X.id,permissions:['lookup','prepare','submit']}});
 const password='long-test-password-'+sfx;
 for(const [role,tid] of [['operator',T],['viewer',T],['outsider',O]])await req('/admin/users',{method:'POST',body:{username:role+'-'+sfx,password,role:role==='outsider'?'operator':role,tenantId:tid}});
 const login=async role=>(await req('/admin/session/login',{method:'POST',key:'',body:{username:role+'-'+sfx,password}})).token;
 const operator=await login('operator'),viewer=await login('viewer'),outsider=await login('outsider');

 // Seeded data, backdated. Values are sealed as the gateway seals them.
 const job=async(tenantId,accountId,appId,{hoursAgo=0,status='succeeded',batchId=null}={})=>{const id=randomUUID();
  await db.query(`INSERT INTO jobs(id,tenant_id,account_id,app_id,kind,status,requested_by,lookup,input_ciphertext,output_ciphertext,created_at,finished_at,batch_id)
   VALUES($1,$2,$3,$4,'lookup',$5,'test','fixture.record',$6,$7,now()-make_interval(hours=>$8),CASE WHEN $5 IN ('queued','running') THEN NULL ELSE now()-make_interval(hours=>$8) END,$9)`,
   [id,tenantId,accountId,appId,status,seal('{"reference":"ABC-123"}',jobContext(tenantId,id)),status==='succeeded'?seal('{"name":"Alice"}',jobContext(tenantId,id)):null,hoursAgo,batchId]);return id;};
 const submission=async(accountId,status,daysAgo)=>{const id=randomUUID(),approved=!['draft','pending_approval','declined','cancelled'].includes(status);
  await db.query(`INSERT INTO submissions(id,tenant_id,account_id,app_id,type,idempotency_key,payload_ciphertext,payload_hash,status,approved_by,approved_hash,receipt_ciphertext,updated_at)
   VALUES($1,$2,$3,$4,'fixture.application',$5,$6,$7,$8,$9,$7,$10,now()-make_interval(days=>$11))`,
   [id,T,accountId,X.id,'key-'+id,seal('{"applicant":"Alice Tan"}',submissionContext(T,id)),'a'.repeat(64),status,approved?'operator-'+sfx:null,status==='submitted'?seal('{"receipt":"R-1"}',receiptContext(T,id)):null,daysAgo]);return id;};
 const batch=async(accountId,{status='finished',daysAgo=0}={})=>{const id=randomUUID();
  await db.query(`INSERT INTO batches(id,tenant_id,app_id,account_id,lookup,status,total,counts,created_at,finished_at) VALUES($1,$2,$3,$4,'fixture.record',$5,2,'{}',now()-make_interval(days=>$6),CASE WHEN $5='running' THEN NULL ELSE now()-make_interval(days=>$6) END)`,[id,T,X.id,accountId,status,daysAgo]);
  const j=await job(T,accountId,X.id,{hoursAgo:daysAgo*24,batchId:id});
  await db.query("INSERT INTO batch_items(tenant_id,batch_id,idx,status,job_id) VALUES($1,$2,0,'queued',$3)",[T,id,j]);
  await db.query(`INSERT INTO batch_items(tenant_id,batch_id,idx,status,input_ciphertext) VALUES($1,$2,1,$3,$4)`,[T,id,status==='running'?'pending':'skipped',status==='running'?seal('{"reference":"X-1"}',batchItemContext(T,id,1)):null]);return {id,job:j};};
 const delivery=async(appId,tenantId,status,daysAgo)=>(await db.query("INSERT INTO webhook_deliveries(tenant_id,app_id,event,payload,status,created_at) VALUES($1,$2,'lookup.finished','{}',$3,now()-make_interval(days=>$4)) RETURNING id",[tenantId,appId,status,daysAgo])).rows[0].id;
 const has=async(sql,args)=>(await db.query(sql,args)).rows[0];

 // Settings: defaults, validation, permissions, audit.
 const r0=await req(`/admin/retention?tenantId=${T}`,{key:viewer});
 assert.deepEqual(r0.effective,{jobDataHours:24,submissionContentDays:90,batchDays:90,webhookDays:30,requestLogDays:30,personalDataLogDays:365});assert.deepEqual(r0.overrides,{jobDataHours:null,submissionContentDays:null,batchDays:null,webhookDays:null,requestLogDays:null,personalDataLogDays:null});
 for(const body of [{jobDataHours:0},{webhookDays:366},{batchDays:1.5},{auditDays:5},{}])assert.equal((await call('/admin/retention',{method:'PUT',key:operator,body:{tenantId:T,...body}})).data.error,'invalid_retention',JSON.stringify(body));
 await req('/admin/retention',{method:'PUT',key:viewer,body:{tenantId:T,jobDataHours:48},status:403});
 await req('/admin/retention',{method:'PUT',key:outsider,body:{tenantId:T,jobDataHours:48},status:403});
 await req(`/admin/retention?tenantId=${T}`,{key:outsider,status:403});
 const r1=await req('/admin/retention',{method:'PUT',key:operator,body:{tenantId:T,jobDataHours:48,batchDays:10}});
 assert.deepEqual(r1.effective,{jobDataHours:48,submissionContentDays:90,batchDays:10,webhookDays:30,requestLogDays:30,personalDataLogDays:365});assert.equal(r1.updatedBy,'operator-'+sfx);
 assert.equal((await req('/admin/retention',{method:'PUT',key:operator,body:{tenantId:T,batchDays:null}})).effective.batchDays,90,'null returns to the default');
 await req('/admin/retention',{method:'PUT',key:operator,body:{tenantId:T,batchDays:10}});

 const j30=await job(T,A,X.id,{hoursAgo:30}),j50=await job(T,A,X.id,{hoursAgo:50}),jRun=await job(T,A,X.id,{hoursAgo:100,status:'running'});
 const jOther=await job(O,OA,OX.id,{hoursAgo:50});
 const sOld=await submission(A,'submitted',100),sNew=await submission(A,'submitted',10),sPending=await submission(A,'pending_approval',200),sNot=await submission(A,'not_submitted',100);
 const bOld=await batch(A,{daysAgo:20}),bNew=await batch(A,{daysAgo:5}),bRun=await batch(A,{status:'running',daysAgo:30});
 const dOld=await delivery(X.id,T,'delivered',40),dFail=await delivery(X.id,T,'failed',31),dPend=await delivery(X.id,T,'pending',40),dNew=await delivery(X.id,T,'delivered',5);

 // Purge one organisation now.
 await req('/admin/retention/run',{method:'POST',key:viewer,body:{tenantId:T},status:403});
 const run=await req('/admin/retention/run',{method:'POST',key:operator,body:{tenantId:T}});
 // Lookup data: the 50 h job and the finished item jobs of all three batches (5, 20 and 30 days old; an item's
 // result follows the lookup period even while its batch is kept). Submissions: old submitted and not_submitted.
 // Batches: only the 20-day one (10-day period; the 5-day one is newer, the other still running). Deliveries: old delivered and failed.
 assert.deepEqual(run.purged,{jobData:4,submissionContent:2,batches:1,webhookDeliveries:2,requestLog:0,personalDataLog:0});
 const jobRow=id=>has('SELECT input_ciphertext IS NOT NULL AS input,output_ciphertext IS NOT NULL AS output,batch_id FROM jobs WHERE id=$1',[id]);
 assert.deepEqual(await jobRow(j50),{input:false,output:false,batch_id:null});assert.equal((await jobRow(j30)).output,true,'within 48 h');assert.equal((await jobRow(jRun)).input,true,'running work is never purged');
 assert.equal((await jobRow(jOther)).output,true,'another organisation is not touched');
 const subRow=id=>has('SELECT payload_ciphertext IS NOT NULL AS payload,receipt_ciphertext IS NOT NULL AS receipt,content_purged_at IS NOT NULL AS purged,status,payload_hash FROM submissions WHERE id=$1',[id]);
 assert.deepEqual(await subRow(sOld),{payload:false,receipt:false,purged:true,status:'submitted',payload_hash:'a'.repeat(64)});
 assert.equal((await subRow(sNew)).payload,true);assert.equal((await subRow(sPending)).payload,true,'not final: kept');assert.equal((await subRow(sNot)).payload,false);
 assert.equal((await has('SELECT count(*)::int AS n FROM batches WHERE id=$1',[bOld.id])).n,0);assert.equal((await has('SELECT count(*)::int AS n FROM batch_items WHERE batch_id=$1',[bOld.id])).n,0);
 assert.deepEqual(await jobRow(bOld.job),{input:false,output:false,batch_id:null},'the batch job stays as a record');
 for(const b of [bNew,bRun])assert.equal((await has('SELECT count(*)::int AS n FROM batches WHERE id=$1',[b.id])).n,1);
 const left=(await db.query('SELECT id FROM webhook_deliveries WHERE id=ANY($1)',[[dOld,dFail,dPend,dNew]])).rows.map(r=>r.id).sort();assert.deepEqual(left,[dPend,dNew].sort());
 // What clients and operators see afterwards.
 const view=await req('/v1/submissions/'+sOld,{key:X.key});assert.equal(view.contentPurged,true);assert.equal(view.receipt,null);assert.equal((await req('/v1/submissions/'+sNew,{key:X.key})).contentPurged,false);
 const appr=await call(`/admin/submissions/${sNot}/approve`,{method:'POST',key:operator,body:{tenantId:T,payloadHash:'a'.repeat(64)}});assert.equal(appr.status,409);assert.equal(appr.data.error,'content_purged');
 assert.equal((await req(`/admin/submissions/${sOld}?tenantId=${T}`,{key:operator})).payload,null);
 // Nothing more is due; the last purge is recorded once.
 assert.deepEqual((await req('/admin/retention/run',{method:'POST',key:operator,body:{tenantId:T}})).purged,{jobData:0,submissionContent:0,batches:0,webhookDeliveries:0,requestLog:0,personalDataLog:0});
 const r2=await req(`/admin/retention?tenantId=${T}`,{key:viewer});assert.ok(r2.lastPurgeAt);assert.deepEqual(r2.lastPurge,run.purged);
 // The scheduled purge covers every organisation, one instance at a time.
 const holder=await db.connect();await holder.query('BEGIN');await holder.query("SELECT pg_advisory_xact_lock(hashtext('getapad_retention'))");
 assert.equal(await runRetention(db),null,'another instance is purging');await holder.query('ROLLBACK');holder.release();
 const all=await runRetention(db);assert.equal(all[O].jobData,1);assert.equal((await jobRow(jOther)).output,false);

 // Erasure: only a revoked account, only once nothing is in progress, by an operator, counts audited.
 const er=(key,body,status)=>req(`/admin/accounts/${R}/erase`,{method:'POST',key,body:{tenantId:T,...body},status});
 assert.equal((await er(operator,{reference:'DSR-2026-014'},409)).error,'not_revoked');
 const rJob=await job(T,R,X.id,{hoursAgo:1}),rSub=await submission(R,'submitted',1),rBatch=await batch(R,{daysAgo:1});
 await req(`/admin/accounts/${R}/revoke`,{method:'POST',key:operator,body:{tenantId:T}});
 await db.query("INSERT INTO browser_sessions(tenant_id,account_id,state_ciphertext,imported_by) VALUES($1,$2,$3,'test')",[T,R,seal('{"cookies":[]}',sessionContext(T,R))]);
 const busy=await job(T,R,X.id,{status:'queued'});assert.equal((await er(operator,{reference:'DSR-2026-014'},409)).error,'work_in_progress');
 await db.query("UPDATE jobs SET status='cancelled',finished_at=now() WHERE id=$1",[busy]);
 await er(viewer,{reference:'DSR-2026-014'},403);await er(outsider,{reference:'DSR-2026-014'},403);
 for(const reference of ['',undefined,'x'.repeat(101),'<script>'])assert.equal((await er(operator,{reference},400)).error,'invalid_reference');
 const erased=await er(operator,{reference:'DSR-2026-014'});
 assert.deepEqual(erased,{erased:true,counts:{jobData:3,submissionContent:1,batches:1,portalSession:1,personalDataLogSubjects:0}});
 const acc=await has('SELECT label,consent_reference,credential_ciphertext,erased_by,erasure_reference FROM accounts WHERE id=$1',[R]);
 assert.deepEqual(acc,{label:'Erased account',consent_reference:null,credential_ciphertext:'',erased_by:'operator-'+sfx,erasure_reference:'DSR-2026-014'});
 assert.deepEqual(await jobRow(rJob),{input:false,output:false,batch_id:null});assert.equal((await subRow(rSub)).payload,false);
 assert.equal((await has('SELECT count(*)::int AS n FROM batches WHERE id=$1',[rBatch.id])).n,0);
 assert.equal((await has('SELECT count(*)::int AS n FROM browser_sessions WHERE account_id=$1',[R])).n,0);
 assert.equal((await er(operator,{reference:'DSR-2026-014'},409)).error,'already_erased');
 await req(`/admin/accounts/${randomUUID()}/erase`,{method:'POST',key:operator,body:{tenantId:T,reference:'DSR-1'},status:404});
 assert.equal((await req('/admin/snapshot',{key:viewer})).accounts.find(a=>a.id===R).erased_at!==null,true);
 assert.equal((await jobRow(j30)).output,true,'another account of the same organisation is not touched');

 // Audit: settings, purges and erasure, with counts only.
 const audit=(await db.query("SELECT actor,action,target FROM audit WHERE tenant_id=$1 AND action IN ('retention.set','retention.purge','account.erase') ORDER BY id",[T])).rows;
 assert.ok(audit.some(a=>a.action==='retention.set'&&a.target==='jobDataHours=48 batchDays=10'&&a.actor==='operator-'+sfx));
 assert.ok(audit.some(a=>a.action==='retention.set'&&a.target==='batchDays=default'));
 assert.ok(audit.some(a=>a.action==='retention.purge'&&a.actor==='operator-'+sfx&&a.target==='jobData=4 submissionContent=2 batches=1 webhookDeliveries=2 requestLog=0 personalDataLog=0'));
 assert.equal(audit.filter(a=>a.action==='retention.purge').length,1,'a purge that removed nothing is not recorded');
 assert.ok(audit.some(a=>a.action==='account.erase'&&a.target===`${R} jobData=3 submissionContent=1 batches=1 portalSession=1 personalDataLogSubjects=0`));
 assert.ok(!JSON.stringify(audit).includes('DSR-2026-014'),'the reference is not written to the audit log');
 assert.equal((await req('/admin/audit/verify')).ok,true,'the audit chain is intact');
});
