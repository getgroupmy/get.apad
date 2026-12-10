// API request log against PostgreSQL. TRUST_PROXY=true lets the test send requests "from" any address.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {GetApadClient} from '../sdk/index.js';

test('API request log: what is logged, who can read it, paging, retention',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),port=31982,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'disabled',
  VAULT_KEY:randomBytes(32).toString('base64'),TRUST_PROXY:'true',ALERTS_ENABLED:'false',HOUSEKEEPING_MS:'3600000'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret,from='198.51.100.1'}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,'X-Forwarded-For':from,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}return {status:r.status,data,headers:r.headers};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data));return r.data;}
 const logged=async(tenantId,n)=>{for(let i=0;i<50;i++){const c=(await db.query('SELECT count(*)::int AS n FROM api_requests WHERE tenant_id=$1',[tenantId])).rows[0].n;if(c>=n)return c;await sleep(50);}assert.fail('expected '+n+' log entries');};

 const sfx=randomBytes(3).toString('hex');
 const T=(await req('/admin/tenants',{method:'POST',body:{name:'Log '+sfx}})).id,U=(await req('/admin/tenants',{method:'POST',body:{name:'Other '+sfx}})).id;
 const A=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'A '+sfx}}),B=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'B '+sfx}}),C=await req('/admin/apps',{method:'POST',body:{tenantId:U,name:'C '+sfx}});
 const ghost=randomUUID();

 // A's requests: success, a refused lookup on an account it has no access to, an invalid query, an unknown route.
 const first=await call('/v1/lookups',{key:A.key,from:'203.0.113.5'});assert.equal(first.status,200);
 const denied=await call(`/v1/accounts/${ghost}/lookup`,{method:'POST',key:A.key,body:{type:'fixture.evp_vehicle_check',input:{plate:'PLATE123'}}});assert.ok(denied.status>=400);
 assert.equal((await call('/v1/batches?status=SECRETQUERY',{key:A.key})).status,400);
 assert.equal((await call('/v1/no-such-route/PLATE456',{key:A.key})).status,404);
 await call('/v1/lookups',{key:B.key});await call('/v1/lookups',{key:C.key});
 // Not logged: no key, an unknown key, admin routes.
 await call('/v1/lookups',{key:'nope'});await fetch(base+'/v1/lookups');await req('/admin/snapshot');
 await logged(T,5);await logged(U,1);
 await sleep(200);assert.equal((await db.query('SELECT count(*)::int AS n FROM api_requests WHERE tenant_id=$1',[T])).rows[0].n,5,'only requests from known clients');

 const all=await req('/admin/requests?tenantId='+T);
 assert.equal(all.requests.length,5);assert.equal(all.next,null);
 assert.deepEqual(all.requests.map(e=>e.appId),[B.id,A.id,A.id,A.id,A.id],'newest first');
 const [, unknown, invalid, lookup, ok]=all.requests;
 assert.deepEqual({method:ok.method,route:ok.route,status:ok.status,error:ok.error,address:ok.address,key:ok.key,resourceId:ok.resourceId},
  {method:'GET',route:'/v1/lookups',status:200,error:null,address:'203.0.113.5',key:'current',resourceId:null});
 assert.equal(ok.requestId,first.headers.get('x-request-id'));assert.ok(Number.isInteger(ok.durationMs));
 assert.equal(lookup.route,'/v1/accounts/:id/lookup');assert.equal(lookup.resourceId,ghost);assert.equal(lookup.status,denied.status);assert.equal(lookup.error,denied.data.error);
 assert.deepEqual([invalid.route,invalid.status,invalid.error],['/v1/batches',400,'invalid_request']);
 assert.deepEqual([unknown.route,unknown.status,unknown.error],['(unknown route)',404,'not_found']);
 const raw=JSON.stringify((await db.query('SELECT * FROM api_requests WHERE tenant_id=$1',[T])).rows);
 for(const s of ['PLATE123','PLATE456','SECRETQUERY',A.key,B.key])assert.ok(!raw.includes(s),'never logged: '+s.slice(0,12));

 // IP allowlist refusals and the old key of a rotation are visible.
 await req(`/admin/apps/${A.id}/ip-allowlist`,{method:'PUT',body:{tenantId:T,ranges:['203.0.113.0/24']}});
 assert.equal((await call('/v1/lookups',{key:A.key,from:'192.0.2.66'})).status,403);
 const R=await req(`/admin/apps/${A.id}/rotate`,{method:'POST',body:{tenantId:T,overlapHours:1}});
 await req('/v1/lookups',{key:A.key,from:'203.0.113.5'});await req('/v1/lookups',{key:R.key,from:'203.0.113.5'});
 await logged(T,8);
 const [cur,prev,refused]=(await req(`/admin/requests?tenantId=${T}&appId=${A.id}&limit=3`)).requests;
 assert.deepEqual([refused.status,refused.error,refused.address],[403,'ip_not_allowed','192.0.2.66']);
 assert.equal(prev.key,'previous');assert.equal(cur.key,'current');

 // Filters and paging.
 const errs=await req(`/admin/requests?tenantId=${T}&outcome=errors`);assert.ok(errs.requests.length===4&&errs.requests.every(e=>e.status>=400));
 assert.equal((await req(`/admin/requests?tenantId=${T}&outcome=ok`)).requests.length,4);
 assert.deepEqual((await req(`/admin/requests?tenantId=${T}&error=ip_not_allowed`)).requests.map(e=>e.id),[refused.id]);
 const p1=await req(`/admin/requests?tenantId=${T}&limit=3`),p2=await req(`/admin/requests?tenantId=${T}&limit=3&before=${p1.next}`),p3=await req(`/admin/requests?tenantId=${T}&limit=3&before=${p2.next}`);
 assert.deepEqual([p1.requests.length,p2.requests.length,p3.requests.length,p3.next],[3,3,2,null]);
 assert.equal(new Set([...p1.requests,...p2.requests,...p3.requests].map(e=>e.id)).size,8);
 for(const q of ['limit=0','limit=201','before=abc','outcome=x','error=Bad%20Code','appId=x'])assert.equal((await call(`/admin/requests?tenantId=${T}&${q}`)).status,400,q);
 assert.equal((await call('/admin/requests')).status,400);
 assert.equal((await req(`/admin/requests?tenantId=${U}`)).requests.length,1,'organisations are separate');

 // A client reads only its own entries, without the client id.
 const own=await req('/v1/requests?limit=200',{key:B.key});assert.equal(own.requests.length,1);assert.equal(own.requests[0].appId,undefined);assert.equal(own.requests[0].route,'/v1/lookups');
 assert.equal((await call('/v1/requests?appId='+A.id,{key:B.key})).data.requests.length,2,'appId is ignored for clients; own entries only (including the last read)');
 assert.equal((await call('/v1/requests?limit=0',{key:B.key})).status,400);
 // The SDK runs from 127.0.0.1, so lift A's allowlist first (a refused key cannot read the log either).
 await req(`/admin/apps/${A.id}/ip-allowlist`,{method:'PUT',body:{tenantId:T,ranges:[]}});
 const sdk=new GetApadClient({baseUrl:base,apiKey:R.key});
 const mine=await sdk.listRequests({outcome:'errors',limit:10});assert.ok(mine.requests.length>=3&&mine.requests.every(e=>e.status>=400));
 assert.equal((await sdk.listRequests({error:'ip_not_allowed'})).requests[0].address,'192.0.2.66');

 // Retention: entries older than the organisation's period are removed.
 await req('/admin/retention',{method:'PUT',body:{tenantId:T,requestLogDays:7}});
 assert.equal((await req('/admin/retention?tenantId='+T)).effective.requestLogDays,7);
 assert.equal((await call('/admin/retention',{method:'PUT',body:{tenantId:T,requestLogDays:366}})).data.error,'invalid_retention');
 await db.query("UPDATE api_requests SET at=now()-interval '8 days' WHERE tenant_id=$1 AND app_id=$2",[T,B.id]);
 const bRows=(await db.query('SELECT count(*)::int AS n FROM api_requests WHERE tenant_id=$1 AND app_id=$2',[T,B.id])).rows[0].n;assert.equal(bRows,4,'its lookup and its three log reads');
 const run=await req('/admin/retention/run',{method:'POST',body:{tenantId:T}});assert.equal(run.purged.requestLog,4);
 assert.equal((await req(`/admin/requests?tenantId=${T}&appId=${B.id}`)).requests.length,0);
});
