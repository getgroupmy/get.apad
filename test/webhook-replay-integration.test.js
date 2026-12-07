// Webhook replay against PostgreSQL and a local receiver: delivered and failed notices can be sent again
// (same id, X-GetApad-Replay, fresh signature), pending ones cannot, each client sees and replays only
// its own notices, bulk replay takes failed notices since a time, and client replays are rate-limited.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {verifySignature} from '../src/webhooks.js';
import {GetApadClient} from '../sdk/index.js';

test('webhook replay',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 // The receiver answers 500 while `down` is set.
 const got=[];let down=false;
 const rx=http.createServer((req,res)=>{let b='';req.on('data',d=>b+=d);req.on('end',()=>{got.push({headers:req.headers,body:b});res.writeHead(down?500:200);res.end();});});
 await new Promise(r=>rx.listen(0,'127.0.0.1',r));t.after(()=>{rx.closeAllConnections();rx.close();});
 const hookUrl='http://127.0.0.1:'+rx.address().port+'/hook';
 const secret=randomBytes(32).toString('hex'),port=31980,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'disabled',
  VAULT_KEY:randomBytes(32).toString('base64'),ALERTS_ENABLED:'false',HOUSEKEEPING_MS:'3600000',WEBHOOK_ALLOW_INSECURE_LOOPBACK:'true',WEBHOOK_POLL_MS:'100',WEBHOOK_RETRY_BASE_MS:'50'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}return {status:r.status,data,headers:r.headers};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data));return r.data;}
 const row=async id=>(await db.query('SELECT status,attempts,replays,replayed_by,last_error FROM webhook_deliveries WHERE id=$1',[id])).rows[0];
 async function until(fn,what){for(let i=0;i<100;i++){const v=await fn();if(v)return v;await sleep(100);}assert.fail('timed out: '+what);}

 const sfx=randomBytes(3).toString('hex');
 const T=(await req('/admin/tenants',{method:'POST',body:{name:'Replay '+sfx}})).id;
 const A=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Hooked '+sfx}}),B=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Other '+sfx}});
 const C=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'No hook '+sfx}});
 const hs=(await req(`/admin/apps/${A.id}/webhook`,{method:'PUT',body:{tenantId:T,url:hookUrl}})).secret;assert.ok(hs);
 await req(`/admin/apps/${B.id}/webhook`,{method:'PUT',body:{tenantId:T,url:hookUrl}});

 // A test notice is delivered once, without the replay header.
 const d1=(await req(`/admin/apps/${A.id}/webhook/test`,{method:'POST',body:{tenantId:T},status:202})).deliveryId;
 await until(async()=>(await row(d1)).status==='delivered','first delivery');
 const first=got.find(g=>g.headers['x-getapad-delivery']===d1);assert.equal(first.headers['x-getapad-replay'],undefined);

 // Administrator replay: same id, X-GetApad-Replay: 1, valid signature, attempts start again.
 got.length=0;
 assert.deepEqual(await req(`/admin/apps/${A.id}/webhook/deliveries/${d1}/replay`,{method:'POST',body:{tenantId:T}}),{deliveryId:d1});
 await until(async()=>got.length===1,'replayed delivery');
 const again=got[0];assert.equal(again.headers['x-getapad-delivery'],d1);assert.equal(again.headers['x-getapad-replay'],'1');
 assert.ok(verifySignature(again.headers['x-getapad-signature'],again.body,hs),'signed like the original');
 assert.equal(JSON.parse(again.body).id,d1);
 await until(async()=>(await row(d1)).status==='delivered','replay recorded');
 assert.deepEqual(await row(d1),{status:'delivered',attempts:1,replays:1,replayed_by:'bootstrap',last_error:null});

 // A pending notice cannot be replayed; unknown, other-client and malformed ids are not found.
 const pend=(await db.query("INSERT INTO webhook_deliveries(tenant_id,app_id,event,payload,next_attempt_at) VALUES($1,$2,'webhook.test','{}',now()+interval '1 hour') RETURNING id",[T,A.id])).rows[0].id;
 assert.deepEqual(await req(`/admin/apps/${A.id}/webhook/deliveries/${pend}/replay`,{method:'POST',body:{tenantId:T},status:409}),{error:'invalid_state',status:'pending'});
 const bd=(await db.query("INSERT INTO webhook_deliveries(tenant_id,app_id,event,payload,status) VALUES($1,$2,'webhook.test','{}','failed') RETURNING id",[T,B.id])).rows[0].id;
 for(const id of [bd,'00000000-0000-4000-8000-000000000000','nope'])
  assert.deepEqual(await req(`/admin/apps/${A.id}/webhook/deliveries/${id}/replay`,{method:'POST',body:{tenantId:T},status:404}),{error:'not_found'},id);
 await req(`/v1/webhook/deliveries/${bd}/replay`,{method:'POST',key:A.key,status:404});
 assert.equal((await row(bd)).status,'failed','the other client\'s notice is untouched');

 // Bulk replay of failed notices since a time: older ones and other clients' are left alone.
 const old=(await db.query("INSERT INTO webhook_deliveries(tenant_id,app_id,event,payload,status,created_at) VALUES($1,$2,'webhook.test','{}','failed',now()-interval '3 days') RETURNING id",[T,A.id])).rows[0].id;
 const recent=[];for(let i=0;i<3;i++)recent.push((await db.query("INSERT INTO webhook_deliveries(tenant_id,app_id,event,payload,status,attempts,last_error) VALUES($1,$2,'webhook.test',$3,'failed',8,'http_500') RETURNING id",[T,A.id,{n:i}])).rows[0].id);
 for(const since of [undefined,'yesterday','2020-01-01',new Date(Date.now()+86400e3).toISOString()])
  assert.deepEqual(await req('/v1/webhook/replay',{method:'POST',key:A.key,body:{since},status:400}),{error:'invalid_since'},String(since));
 got.length=0;
 const sdk=new GetApadClient({baseUrl:base,apiKey:A.key});
 assert.deepEqual(await sdk.replayFailedWebhooks({since:new Date(Date.now()-86400e3).toISOString()}),{queued:3,more:false});
 await until(async()=>(await Promise.all(recent.map(row))).every(x=>x.status==='delivered'),'bulk replay delivered');
 assert.equal(got.length,3);assert.ok(got.every(g=>g.headers['x-getapad-replay']==='1'));
 assert.equal((await row(old)).status,'failed','older than since');assert.equal((await row(bd)).status,'failed','other client');
 assert.equal((await row(recent[0])).replayed_by,'app:'+A.id);

 // A replay that keeps failing ends failed again after its attempts, and can be replayed a second time.
 down=true;await sdk.replayWebhookDelivery(old);
 await until(async()=>(await row(old)).status==='failed','fails again');assert.equal((await row(old)).attempts,8);
 down=false;await sdk.replayWebhookDelivery(old);await until(async()=>(await row(old)).status==='delivered','second replay');assert.equal((await row(old)).replays,2);

 // Listing: own notices only, newest first, filters and pages.
 const all=await sdk.listWebhookDeliveries();assert.ok(all.deliveries.length>=6);assert.ok(all.deliveries.every(d=>d.id!==bd));
 assert.ok(all.deliveries.find(d=>d.id===recent[2]).data.n===2,'data included');
 const failed=await req('/v1/webhook/deliveries?status=pending',{key:A.key});assert.deepEqual(failed.deliveries.map(d=>d.id),[pend]);
 const p1=await req('/v1/webhook/deliveries?limit=2',{key:A.key});assert.equal(p1.deliveries.length,2);assert.ok(p1.next);
 const p2=await req('/v1/webhook/deliveries?limit=2&before='+encodeURIComponent(p1.next),{key:A.key});
 assert.ok(p2.deliveries.every(d=>!p1.deliveries.some(x=>x.id===d.id)),'pages do not overlap');
 const seen=[];let next=null;do{const pg=await req('/v1/webhook/deliveries?limit=2'+(next?'&before='+encodeURIComponent(next):''),{key:A.key});seen.push(...pg.deliveries.map(d=>d.id));next=pg.next;}while(next);
 assert.deepEqual(seen,all.deliveries.map(d=>d.id),'paging walks every notice once');
 for(const q of ['status=done','limit=0','limit=201','before=x'])await req('/v1/webhook/deliveries?'+q,{key:A.key,status:400});
 await req('/v1/webhook/deliveries',{key:'gk_bad',status:401});
 assert.deepEqual((await req('/v1/webhook/deliveries',{key:C.key})).deliveries,[]);

 // A client without a webhook cannot replay.
 assert.deepEqual(await req('/v1/webhook/replay',{method:'POST',key:C.key,body:{since:new Date(Date.now()-3600e3).toISOString()},status:409}),{error:'no_webhook'});

 // The administrator view shows the replay count.
 const view=await req(`/admin/apps/${A.id}/webhook?tenantId=${T}`);assert.equal(view.deliveries.find(d=>d.id===old).replays,2);
 // Audited.
 const acts=(await db.query("SELECT actor,action FROM audit WHERE tenant_id=$1 AND action LIKE 'webhook.replay%' ORDER BY id",[T])).rows;
 assert.deepEqual(acts.map(a=>a.action),['webhook.replay','webhook.replay_failed','webhook.replay','webhook.replay']);
 assert.equal(acts[0].actor,'bootstrap');assert.equal(acts[1].actor,'app:'+A.id);

 // Client replays are limited (10 at once, then one every 30 seconds); administrator replays are not.
 let limited=null;for(let i=0;i<12&&!limited;i++){const r=await call(`/v1/webhook/deliveries/${pend}/replay`,{method:'POST',key:B.key});if(r.status===429)limited=r;}
 assert.ok(limited,'rate limited');assert.deepEqual(limited.data,{error:'rate_limited'});assert.ok(Number(limited.headers.get('retry-after'))>0);
 await req(`/admin/apps/${A.id}/webhook/deliveries/${pend}/replay`,{method:'POST',body:{tenantId:T},status:409});
});
