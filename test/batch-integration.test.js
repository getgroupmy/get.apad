// Bulk lookups against PostgreSQL, the worker and the fake portal: validation, idempotency, feeding a
// few items at a time, quotas, stops, cancelling, results, CSV, the console view, webhooks and audit.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {chromium} from 'playwright';
import {resetSignInLimits} from './fixtures/limits.js';
import {startFakePortal} from './fixtures/fake-portal.js';
import {loadAdapter} from '../src/portal/adapters.js';
import {openSignIn,captureSession} from '../scripts/reauth.js';
import {GetApadClient,GetApadError} from '../sdk/index.js';

test('bulk lookups: fed a few at a time, rechecked per item, counted, cancellable, with results and CSV',{skip:!process.env.TEST_DATABASE_URL,timeout:180000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const portal=await startFakePortal();t.after(()=>portal.close());
 const got=[],receiver=http.createServer((q,s)=>{let body='';q.on('data',d=>body+=d);q.on('end',()=>{got.push(JSON.parse(body));s.writeHead(204);s.end();});});
 await new Promise(r=>receiver.listen(0,'127.0.0.1',r));t.after(()=>receiver.close());
 const secret=randomBytes(32).toString('hex'),port=31994,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,VAULT_KEY:randomBytes(32).toString('base64'),PORT:String(port),PORTAL_ADAPTER:'fixture',FIXTURE_PORTAL_URL:portal.url,MFA_REQUIRED:'false',
  WEBHOOK_ALLOW_INSECURE_LOOPBACK:'true',WEBHOOK_POLL_MS:'100'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 let worker=null;
 t.after(()=>new Promise(res=>{if(!worker||worker.exitCode!==null)return res();worker.once('exit',res);worker.kill('SIGTERM');}));
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}return {status:r.status,data,headers:r.headers};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data));return r.data;}

 const sfx=randomBytes(3).toString('hex'),tenantId=(await req('/admin/tenants',{method:'POST',body:{name:'Batches '+sfx}})).id;
 const otherTenant=(await req('/admin/tenants',{method:'POST',body:{name:'Other '+sfx}})).id;
 const acct=async label=>(await req('/admin/accounts',{method:'POST',body:{tenantId,label,username:'u',password:'p',consent:true,consentReference:'test'}})).id;
 const A=await acct('Fleet A'),B=await acct('Fleet B'),N=await acct('No session');
 const X=await req('/admin/apps',{method:'POST',body:{tenantId,name:'Client X'}}),Y=await req('/admin/apps',{method:'POST',body:{tenantId,name:'Client Y'}});
 const grant=(app,acc,permissions)=>req('/admin/grants',{method:'PUT',body:{tenantId,accountId:acc,appId:app.id,permissions}});
 for(const acc of [A,B,N])await grant(X,acc,['lookup']);await grant(Y,A,['prepare']);
 await req(`/admin/apps/${X.id}/webhook`,{method:'PUT',body:{tenantId,url:`http://127.0.0.1:${receiver.address().port}/hook`}});
 const password='long-test-password-'+sfx;
 for(const [role,tid] of [['operator',tenantId],['viewer',tenantId],['outsider',otherTenant]])await req('/admin/users',{method:'POST',body:{username:role+'-'+sfx,password,role:role==='outsider'?'operator':role,tenantId:tid}});
 const login=async role=>(await req('/admin/session/login',{method:'POST',key:'',body:{username:role+'-'+sfx,password}})).token;
 const operator=await login('operator'),viewer=await login('viewer'),outsider=await login('outsider');
 const adapter=loadAdapter('fixture',{baseUrl:portal.url});const browser=await chromium.launch();t.after(()=>browser.close());
 {const s=await openSignIn(browser,adapter);const cap=captureSession(s.page,adapter,{pollMs:100,timeoutMs:20000});await s.page.fill('#u',portal.username);await s.page.fill('#p',portal.password);await s.page.click('#go');const st=await cap;await s.close();
  for(const acc of [A,B])await req(`/admin/accounts/${acc}/session`,{method:'PUT',body:{tenantId,storageState:st}});}
 const sdk=new GetApadClient({baseUrl:base,apiKey:X.key});
 const plates=n=>Array.from({length:n},(_,i)=>({plate:i===0?'WXY1234':i===1?'JKL88':'ZZ'+String(i).padStart(3,'0')}));
 const batch=(acc,body,o={})=>call(`/v1/accounts/${acc}/batches`,{method:'POST',key:X.key,body:{type:'fixture.evp_vehicle_check',...body},...o});

 // Refused before anything is stored.
 assert.equal((await batch(A,{type:'nope',items:plates(1)})).data.error,'unknown_lookup');
 assert.equal((await batch(A,{items:[]})).data.error,'invalid_items');
 assert.deepEqual((await batch(A,{items:plates(501)})).data,{error:'invalid_items',max:500});
 const bad=await batch(A,{items:[{plate:'WXY1234'},{plate:'WXY1234'},{plate:'not a plate!'}]});assert.equal(bad.status,400);assert.equal(bad.data.error,'invalid_input');assert.equal(bad.data.index,2);
 assert.equal((await batch(N,{items:plates(1)})).data.error,'no_session');
 assert.equal((await batch(A,{items:plates(1)},{key:Y.key})).status,403,'prepare is not lookup');
 assert.equal((await batch(A,{items:plates(1),idempotencyKey:'x'})).data.error,'invalid_idempotency_key');
 await assert.rejects(sdk.lookupPlates(A,['WXY 1234','!']),e=>e instanceof GetApadError&&e.code==='invalid_plate'&&e.index===1);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM batches WHERE tenant_id=$1',[tenantId])).rows[0].n,0);

 // Before the worker runs: a batch that will stop on its quota, one that will stop when its grant goes,
 // and the per-client limit on running batches.
 await req('/admin/quotas',{method:'PUT',key:operator,body:{tenantId,kind:'lookup',appId:X.id,accountId:B,monthlyLimit:3}});
 const over=await batch(B,{items:plates(4)});assert.equal(over.status,429);assert.equal(over.data.error,'quota_exceeded');assert.equal(over.data.scope,'grant');
 const Q=(await batch(B,{items:plates(3)})).data;assert.equal(Q.status,'running');assert.equal(Q.total,3);assert.equal(Q.counts.pending,3);
 // A single lookup takes one of the three, so the batch can queue two and stops on the third.
 assert.equal((await call(`/v1/accounts/${B}/lookup`,{method:'POST',key:X.key,body:{type:'fixture.evp_vehicle_check',input:{plate:'WXY1234'}}})).status,202);
 const S=(await batch(A,{items:plates(4)})).data;
 const sealed=(await db.query('SELECT input_ciphertext FROM batch_items WHERE batch_id=$1',[S.id])).rows;
 assert.ok(sealed.every(r=>r.input_ciphertext&&!r.input_ciphertext.includes('WXY')&&!r.input_ciphertext.includes('ZZ0')),'inputs are sealed');
 const extra=[];for(let i=0;i<3;i++)extra.push((await batch(A,{items:plates(2)})).data);
 const full=await batch(A,{items:plates(1)});assert.equal(full.status,429);assert.deepEqual(full.data,{error:'too_many_batches',max:5});
 // Cancelling: by the client, then by an operator; a viewer and another organisation cannot.
 const C1=await sdk.cancelBatch(extra[0].id);assert.equal(C1.status,'cancelled');assert.deepEqual([C1.counts.cancelled,C1.counts.pending],[2,0]);
 assert.equal((await call(`/v1/batches/${extra[0].id}/cancel`,{method:'POST',key:X.key,body:{}})).data.error,'invalid_state');
 await req(`/admin/batches/${extra[1].id}/cancel`,{method:'POST',key:viewer,body:{tenantId},status:403});
 await req(`/admin/batches/${extra[1].id}/cancel`,{method:'POST',key:outsider,body:{tenantId},status:403});
 await req(`/admin/batches/${extra[1].id}/cancel`,{method:'POST',key:operator,body:{tenantId:otherTenant},status:403});
 assert.equal((await req(`/admin/batches/${extra[1].id}/cancel`,{method:'POST',key:operator,body:{tenantId}})).status,'cancelled');
 await req(`/admin/batches/${extra[2].id}/cancel`,{method:'POST',key:operator,body:{tenantId}});
 assert.ok((await db.query("SELECT bool_and(input_ciphertext IS NULL) AS ok FROM batch_items WHERE batch_id=ANY($1)",[extra.map(e=>e.id)])).rows[0].ok,'cancelled items keep no input');
 // The grant loses lookup before S is fed: S stops without queueing anything.
 await grant(X,A,['prepare']);
 worker=spawn(process.execPath,['src/worker.js'],{env:{...env,WORKER_POLL_MS:'50',WORKER_ID:'batch-worker',WORKER_JOB_TIMEOUT_MS:'5000'},stdio:'inherit'});
 const adminBatch=async id=>(await req(`/admin/batches?tenantId=${tenantId}`,{key:viewer})).find(b=>b.id===id);
 let s;for(let i=0;i<100;i++){s=await adminBatch(S.id);if(s.status!=='running')break;await sleep(100);}
 assert.equal(s.status,'stopped');assert.equal(s.stopReason,'forbidden');assert.equal(s.counts.skipped,4);assert.equal(s.appName,'Client X');assert.equal(s.accountLabel,'Fleet A');
 assert.equal((await db.query('SELECT count(*)::int AS n FROM jobs WHERE batch_id=$1',[S.id])).rows[0].n,0);
 await assert.rejects(sdk.getBatch(S.id),e=>e.status===403,'no lookup access, no batch');
 await grant(X,A,['lookup']);
 const q=await sdk.waitForBatch(Q.id,{intervalMs:200,timeoutMs:60000});
 assert.equal(q.status,'stopped');assert.equal(q.stopReason,'quota_exceeded');assert.deepEqual([q.counts.succeeded,q.counts.skipped],[2,1]);

 // The main batch: 12 plates, with an idempotency key. The account's queue never holds more than three
 // of its items, so a single lookup still gets through while it runs.
 const key='batch-'+sfx,M=await sdk.createBatch(A,'fixture.evp_vehicle_check',plates(12),{idempotencyKey:key});
 assert.equal((await sdk.createBatch(A,'fixture.evp_vehicle_check',plates(12),{idempotencyKey:key})).id,M.id,'same key and request: same batch');
 await assert.rejects(sdk.createBatch(A,'fixture.evp_vehicle_check',plates(11),{idempotencyKey:key}),e=>e.status===409&&e.code==='idempotency_conflict');
 let most=0,single=null;
 for(let i=0;i<600;i++){
  most=Math.max(most,(await db.query("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND account_id=$2 AND status='queued' AND batch_id IS NOT NULL",[tenantId,A])).rows[0].n);
  if(!single){const r=await call(`/v1/accounts/${A}/lookup`,{method:'POST',key:X.key,body:{type:'fixture.record',input:{reference:'ABC-123'}}});assert.equal(r.status,202,JSON.stringify(r.data));single=r.data.jobId;}
  if((await db.query('SELECT status FROM batches WHERE id=$1',[M.id])).rows[0].status!=='running')break;await sleep(50);
 }
 assert.ok(most<=3,'at most three batch items queued at once, saw '+most);
 const m=await sdk.waitForBatch(M.id,{intervalMs:200,timeoutMs:60000});
 assert.equal(m.status,'finished');assert.equal(m.stopReason,null);assert.equal(m.counts.succeeded,12);assert.ok(m.finishedAt);
 const items=await sdk.allBatchItems(M.id);assert.equal(items.length,12);assert.deepEqual(items.map(i=>i.index),[...Array(12).keys()]);
 assert.equal(items[0].input.plate,'WXY1234');assert.equal(items[0].result.found,true);assert.equal(items[0].result.model,'TEST BUS');
 assert.equal(items[2].result.found,false);assert.ok(items.every(i=>i.jobId&&i.status==='succeeded'&&i.error===null));
 const page=await sdk.getBatchItems(M.id,{offset:10,limit:5});assert.deepEqual(page.items.map(i=>i.index),[10,11]);
 await assert.rejects(sdk.getBatchItems(M.id,{limit:0}),e=>e.status===400);
 assert.ok((await db.query('SELECT bool_and(input_ciphertext IS NULL) AS ok FROM batch_items WHERE batch_id=$1',[M.id])).rows[0].ok,'queued items hand their input to the job');
 const csv=(await sdk.getBatchResultsCsv(M.id)).trimEnd().split('\r\n');
 assert.equal(csv.length,13);assert.match(csv[0],/^index,status,error,input\.plate,/);assert.ok(csv[0].includes('classGroup'));assert.match(csv[1],/^0,succeeded,,WXY1234,/);
 assert.deepEqual((await sdk.listBatches({status:'finished'})).map(b=>b.id),[M.id]);
 await assert.rejects(sdk.listBatches({status:'nope'}),e=>e.status===400);
 assert.equal((await call(`/v1/batches/${M.id}`,{key:Y.key})).status,404,'another client cannot see it');
 // Each item counted as one lookup; refusals and skipped items were not.
 const usage=await sdk.getUsage();assert.equal(usage.accounts.find(a=>a.accountId===A).lookup.used,13);assert.equal(usage.accounts.find(a=>a.accountId===B).lookup.used,3);

 // Webhooks: one batch.finished per ended batch, no lookup.finished for batch items.
 for(let i=0;i<100&&got.filter(e=>e.event==='batch.finished').length<6;i++)await sleep(100);
 const fin=got.filter(e=>e.event==='batch.finished');
 assert.deepEqual(fin.map(e=>e.data.batchId).sort(),[M.id,Q.id,S.id,...extra.map(e=>e.id)].sort());
 const mEvent=fin.find(e=>e.data.batchId===M.id).data;assert.equal(mEvent.status,'finished');assert.equal(mEvent.counts.succeeded,12);assert.equal(mEvent.total,12);
 assert.equal(fin.find(e=>e.data.batchId===Q.id).data.stopReason,'quota_exceeded');
 const batchJobs=new Set((await db.query('SELECT id FROM jobs WHERE batch_id IS NOT NULL AND tenant_id=$1',[tenantId])).rows.map(r=>r.id));
 assert.ok(!got.some(e=>e.event==='lookup.finished'&&batchJobs.has(e.data.jobId)));
 assert.ok(!JSON.stringify(got).includes('WXY1234'),'notices carry no inputs');

 // Audit: creation, cancels and stops, never the plates.
 const audit=(await db.query("SELECT actor,action,target FROM audit WHERE tenant_id=$1 AND action LIKE 'batch.%' ORDER BY id",[tenantId])).rows;
 assert.ok(audit.some(a=>a.action==='batch.create'&&a.actor==='app:'+X.id&&a.target===`${M.id} ${A} fixture.evp_vehicle_check 12`));
 assert.ok(audit.some(a=>a.action==='batch.cancel'&&a.actor==='app:'+X.id&&a.target===extra[0].id));
 assert.ok(audit.some(a=>a.action==='batch.cancel'&&a.actor==='operator-'+sfx));
 assert.ok(audit.some(a=>a.action==='batch.stop'&&a.actor==='system'&&a.target===`${S.id} forbidden`));
 assert.ok(audit.some(a=>a.action==='batch.stop'&&a.target===`${Q.id} quota_exceeded`));
 assert.ok(!JSON.stringify(audit).includes('WXY'));
 await req(`/admin/batches?tenantId=${tenantId}`,{key:outsider,status:403});
 await req(`/admin/batches/${M.id}/cancel`,{method:'POST',key:operator,body:{tenantId},status:409});
 for(let i=0;i<200&&(await db.query("SELECT 1 FROM jobs WHERE tenant_id=$1 AND status IN ('queued','running')",[tenantId])).rowCount;i++)await sleep(100);
});
