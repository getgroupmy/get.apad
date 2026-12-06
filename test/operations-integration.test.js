import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import http from 'node:http';
import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {startFakePortal} from './fixtures/fake-portal.js';
import {verifySignature} from '../src/webhooks.js';

test('signed webhooks with retries and secret rotation, metrics and status against PostgreSQL',{skip:!process.env.TEST_DATABASE_URL,timeout:90000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const portal=await startFakePortal();t.after(()=>portal.close());
 // Receiver: answers 500 to the first delivery it sees of each id when failFirst is set.
 const got=[];let failFirst=false;const seen=new Set();
 const receiver=http.createServer((req,res)=>{let body='';req.on('data',d=>body+=d);req.on('end',()=>{const id=req.headers['x-getapad-delivery'];if(failFirst&&!seen.has(id)){seen.add(id);res.writeHead(500);return res.end();}got.push({headers:req.headers,body,json:JSON.parse(body)});res.writeHead(204);res.end();});});
 await new Promise(r=>receiver.listen(0,'127.0.0.1',r));t.after(()=>receiver.close());
 const hookUrl='http://127.0.0.1:'+receiver.address().port+'/hooks/apad';
 const secret=randomBytes(32).toString('hex'),metricsToken=randomBytes(24).toString('hex'),port=31988,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,VAULT_KEY:randomBytes(32).toString('base64'),PORT:String(port),PORTAL_ADAPTER:'fixture',FIXTURE_PORTAL_URL:portal.url,MFA_REQUIRED:'false',
  WEBHOOK_ALLOW_INSECURE_LOOPBACK:'true',WEBHOOK_RETRY_BASE_MS:'300',WEBHOOK_POLL_MS:'100',METRICS_TOKEN:metricsToken,PUBLIC_URL:'https://gateway.example.org',TRUST_PROXY:'127.0.0.1'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function req(path,{method='GET',body,status=200,key=secret}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();assert.equal(r.status,status,method+' '+path+' '+JSON.stringify(data));return data;}
 const waitFor=async(fn,what)=>{for(let i=0;i<100;i++){const v=await fn();if(v)return v;await sleep(100);}assert.fail('timed out waiting for '+what);};

 // TLS deployment headers.
 const h=await fetch(base+'/health');assert.match(h.headers.get('strict-transport-security')||'',/max-age=31536000/);

 const sfx=randomBytes(3).toString('hex'),tenantId=(await req('/admin/tenants',{method:'POST',body:{name:'Ops '+sfx}})).id;
 const account=(await req('/admin/accounts',{method:'POST',body:{tenantId,label:'Ops account',username:'u',password:'p',consent:true,consentReference:'test'}})).id;
 const app=await req('/admin/apps',{method:'POST',body:{tenantId,name:'Hooked client'}}),other=await req('/admin/apps',{method:'POST',body:{tenantId,name:'No hook'}});
 await req('/admin/grants',{method:'PUT',body:{tenantId,accountId:account,appId:app.id,permissions:['prepare','submit','lookup']}});
 await req('/admin/grants',{method:'PUT',body:{tenantId,accountId:account,appId:other.id,permissions:['prepare']}});

 // URL rules and permissions.
 for(const url of ['http://hooks.example.com/x','https://10.0.0.5/x','https://localhost/x','javascript:alert(1)'])await req(`/admin/apps/${app.id}/webhook`,{method:'PUT',body:{tenantId,url},status:400});
 await req(`/admin/apps/${app.id}/webhook`,{method:'PUT',body:{tenantId:randomUUID(),url:hookUrl},status:404});
 const password='long-test-password-'+sfx;await req('/admin/users',{method:'POST',body:{username:'viewer-'+sfx,password,role:'viewer',tenantId}});
 const viewer=(await req('/admin/session/login',{method:'POST',key:'',body:{username:'viewer-'+sfx,password}})).token;
 await req(`/admin/apps/${app.id}/webhook`,{method:'PUT',key:viewer,body:{tenantId,url:hookUrl},status:403});

 // Register: the secret is returned once, stored sealed, never shown again.
 const set=await req(`/admin/apps/${app.id}/webhook`,{method:'PUT',body:{tenantId,url:hookUrl}});
 assert.match(set.secret,/^whsec_[0-9a-f]{64}$/);
 const stored=(await db.query('SELECT webhook_secret_ciphertext FROM apps WHERE id=$1',[app.id])).rows[0].webhook_secret_ciphertext;assert.ok(stored.startsWith('k1.')&&!stored.includes(set.secret.slice(6)));
 const again=await req(`/admin/apps/${app.id}/webhook`,{method:'PUT',body:{tenantId,url:hookUrl+'?v=2'}});assert.equal(again.secret,undefined,'changing the URL keeps the secret');
 const view=await req(`/admin/apps/${app.id}/webhook?tenantId=${tenantId}`,{key:viewer});assert.equal(view.url,hookUrl+'?v=2');assert.ok(!JSON.stringify(view).includes('whsec_'));
 const snap=await req('/admin/snapshot');assert.ok(!JSON.stringify(snap).includes('whsec_')&&!JSON.stringify(snap).includes(stored));

 // Test event, signed with the current secret.
 const test1=await req(`/admin/apps/${app.id}/webhook/test`,{method:'POST',body:{tenantId},status:202});
 const d1=await waitFor(()=>got.find(g=>g.json.id===test1.deliveryId),'test delivery');
 assert.equal(d1.headers['x-getapad-event'],'webhook.test');assert.equal(d1.headers['x-getapad-delivery'],test1.deliveryId);
 assert.ok(verifySignature(d1.headers['x-getapad-signature'],d1.body,set.secret));assert.equal(verifySignature(d1.headers['x-getapad-signature'],d1.body,'whsec_wrong'),false);

 // Submission events, with identifiers and status only; a failed delivery is retried with the same id.
 failFirst=true;
 const payload={applicant:'Alice Tan',vehicles:3,startDate:'2027-01-01'};
 const draft=await req(`/v1/accounts/${account}/submissions`,{method:'POST',key:app.key,status:201,body:{type:'fixture.application',idempotencyKey:'ops-'+sfx,payload}});
 const created=await waitFor(()=>got.find(g=>g.json.event==='submission.updated'&&g.json.data.submissionId===draft.id&&g.json.data.status==='draft'),'draft event');
 assert.ok(seen.has(created.json.id),'first attempt was refused and retried');
 assert.deepEqual(Object.keys(created.json.data).sort(),['accountId','attempts','previousStatus','status','submissionId','type']);
 assert.ok(!created.body.includes('Alice'),'no payload in webhooks');
 // The receiver records a notice before answering, so the gateway may not have marked it delivered yet.
 const row=await waitFor(async()=>(await db.query("SELECT attempts,status,last_status FROM webhook_deliveries WHERE id=$1 AND status='delivered'",[created.json.id])).rows[0],'delivered status');assert.equal(row.attempts,2);
 failFirst=false;
 await req(`/v1/submissions/${draft.id}/request`,{method:'POST',key:app.key,body:{payloadHash:draft.payloadHash}});
 const asked=await waitFor(()=>got.find(g=>g.json.data.submissionId===draft.id&&g.json.data.status==='pending_approval'),'pending_approval event');assert.equal(asked.json.data.previousStatus,'draft');
 // The other client's drafts do not reach this client's webhook.
 const otherDraft=await req(`/v1/accounts/${account}/submissions`,{method:'POST',key:other.key,status:201,body:{type:'fixture.application',idempotencyKey:'ops2-'+sfx,payload}});

 // lookup.finished fires when a lookup job reaches a final status.
 const jobId=randomUUID();
 await db.query("INSERT INTO jobs(id,tenant_id,account_id,app_id,kind,requested_by,lookup) VALUES($1,$2,$3,$4,'lookup','test','fixture.record')",[jobId,tenantId,account,app.id]);
 await db.query("UPDATE jobs SET status='failed',error='portal_error',finished_at=now() WHERE id=$1",[jobId]);
 const lk=await waitFor(()=>got.find(g=>g.json.event==='lookup.finished'&&g.json.data.jobId===jobId),'lookup event');assert.equal(lk.json.data.status,'failed');

 // Rotation: both signatures for 24 hours, then the old secret can be dropped by the receiver.
 const rot=await req(`/admin/apps/${app.id}/webhook/rotate`,{method:'POST',body:{tenantId}});assert.notEqual(rot.secret,set.secret);assert.ok(new Date(rot.previousSecretValidUntil)>new Date(Date.now()+23*3600e3));
 const test2=await req(`/admin/apps/${app.id}/webhook/test`,{method:'POST',body:{tenantId},status:202});
 const d2=await waitFor(()=>got.find(g=>g.json.id===test2.deliveryId),'post-rotation delivery');
 assert.equal((d2.headers['x-getapad-signature'].match(/v1=/g)||[]).length,2);
 assert.ok(verifySignature(d2.headers['x-getapad-signature'],d2.body,rot.secret));assert.ok(verifySignature(d2.headers['x-getapad-signature'],d2.body,set.secret));
 await db.query("UPDATE apps SET webhook_previous_until=now()-interval '1 second' WHERE id=$1",[app.id]);
 const test3=await req(`/admin/apps/${app.id}/webhook/test`,{method:'POST',body:{tenantId},status:202});
 const d3=await waitFor(()=>got.find(g=>g.json.id===test3.deliveryId),'after rotation window');
 assert.ok(verifySignature(d3.headers['x-getapad-signature'],d3.body,rot.secret));assert.equal(verifySignature(d3.headers['x-getapad-signature'],d3.body,set.secret),false);

 // A receiver that keeps failing exhausts retries and the delivery ends as failed.
 receiver.closeAllConnections?.();
 await req(`/admin/apps/${app.id}/webhook`,{method:'PUT',body:{tenantId,url:'http://127.0.0.1:1/unreachable'}});
 await db.query("UPDATE webhook_deliveries SET attempts=7 WHERE app_id=$1 AND status='pending'",[app.id]);
 const test4=await req(`/admin/apps/${app.id}/webhook/test`,{method:'POST',body:{tenantId},status:202});
 // Skip ahead to the last attempt, but only while the delivery is not in flight: a dispatcher that has
 // already claimed it (next_attempt_at pushed 60 s ahead) writes back the count it read, which would
 // undo this and leave seven slow retries. Retry the update until it lands between attempts.
 await waitFor(async()=>(await db.query("UPDATE webhook_deliveries SET attempts=7,next_attempt_at=now() WHERE id=$1 AND status='pending' AND attempts<7 AND next_attempt_at<now()+interval '30 seconds'",[test4.deliveryId])).rowCount===1,'delivery between attempts');
 const failed=await waitFor(async()=>(await db.query("SELECT status,last_error,attempts FROM webhook_deliveries WHERE id=$1 AND status='failed'",[test4.deliveryId])).rows[0],'failed delivery');
 assert.equal(failed.last_error,'connection_failed');assert.equal(failed.attempts,8);
 const hist=await req(`/admin/apps/${app.id}/webhook?tenantId=${tenantId}`);assert.ok(hist.deliveries.some(d=>d.id===test4.deliveryId&&d.status==='failed'));

 // Status summary and metrics.
 const st=await req('/admin/status');assert.ok(st.webhooks.failed24h>=1);assert.match(st.vault.currentKeyId,/^[0-9a-f]{8}$/);assert.ok(st.submissions.pendingApproval>=1);
 const vst=await req('/admin/status',{key:viewer});assert.equal(vst.vault,undefined,'tenant users do not see vault state');assert.equal(vst.submissions.pendingApproval,1);
 assert.equal((await fetch(base+'/metrics')).status,401);assert.equal((await fetch(base+'/metrics',{headers:{Authorization:'Bearer wrong'}})).status,401);
 const m=await fetch(base+'/metrics',{headers:{Authorization:'Bearer '+metricsToken}});assert.equal(m.status,200);const text=await m.text();
 assert.match(text,/^getapad_database_up 1$/m);assert.match(text,/^getapad_submissions\{status="pending_approval"\} \d+$/m);assert.match(text,/^getapad_webhook_deliveries\{status="failed"\} \d+$/m);assert.match(text,/^getapad_workers_live \d+$/m);
 assert.ok(!text.includes(tenantId)&&!text.includes(app.id),'no identifiers in metrics');

 // Removing the webhook fails anything pending and stops new events.
 await req(`/admin/apps/${app.id}/webhook/remove`,{method:'POST',body:{tenantId}});
 assert.equal((await db.query("SELECT count(*)::int AS n FROM webhook_deliveries WHERE app_id=$1 AND status='pending'",[app.id])).rows[0].n,0);
 await req(`/v1/submissions/${draft.id}/cancel`,{method:'POST',key:app.key});
 assert.equal((await db.query("SELECT count(*)::int AS n FROM webhook_deliveries WHERE app_id=$1 AND payload->>'status'='cancelled'",[app.id])).rows[0].n,0);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM webhook_deliveries WHERE app_id=$1',[other.id])).rows[0].n,0,'apps without a webhook get no deliveries');
 const actions=(await db.query('SELECT action FROM audit WHERE tenant_id=$1',[tenantId])).rows.map(r=>r.action);
 for(const a of ['webhook.set','webhook.test','webhook.rotate_secret','webhook.remove'])assert.ok(actions.includes(a),a);
 assert.ok(otherDraft.id);
});

test('metrics are off without METRICS_TOKEN',{skip:!process.env.TEST_DATABASE_URL,timeout:30000},async t=>{
 const port=31990,base='http://127.0.0.1:'+port,env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:randomBytes(32).toString('hex'),VAULT_KEY:randomBytes(32).toString('base64'),PORT:String(port),METRICS_TOKEN:'',WEBHOOKS_ENABLED:'false'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready);
 assert.equal((await fetch(base+'/metrics',{headers:{Authorization:'Bearer x'}})).status,404);
 assert.equal((await fetch(base+'/health')).headers.get('strict-transport-security'),null);
});
