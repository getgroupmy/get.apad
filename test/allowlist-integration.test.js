// Client IP allowlists against PostgreSQL. The server trusts X-Forwarded-For (TRUST_PROXY=true) so the
// test can send requests "from" any address.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {GetApadClient} from '../sdk/index.js';

test('IP allowlists: refused outside the list, recorded, audited once an hour, alerted',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),port=31990,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'disabled',
  VAULT_KEY:randomBytes(32).toString('base64'),TRUST_PROXY:'true',ALERTS_ENABLED:'false',HOUSEKEEPING_MS:'3600000'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret,from}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(from?{'X-Forwarded-For':from}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}return {status:r.status,data};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data));return r.data;}

 const sfx=randomBytes(3).toString('hex');
 const T=(await req('/admin/tenants',{method:'POST',body:{name:'Allowlist '+sfx}})).id,U=(await req('/admin/tenants',{method:'POST',body:{name:'Other '+sfx}})).id;
 const A=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Restricted '+sfx}}),B=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Open '+sfx}});
 const path=`/admin/apps/${A.id}/ip-allowlist`;

 // No list: any address.
 assert.deepEqual(await req(path+'?tenantId='+T),{ranges:[],refusals:[],maxRanges:50});
 await req('/v1/lookups',{key:A.key,from:'198.51.100.9'});
 assert.equal((await req('/admin/snapshot')).apps.find(x=>x.id===A.id).allowed_ip_count,0);

 // Validation: bad entries are named; nothing is stored.
 assert.deepEqual((await call(path,{method:'PUT',body:{tenantId:T,ranges:['203.0.113.0/24','not-an-address']}})).data,{error:'invalid_range',entry:'not-an-address'});
 assert.equal((await call(path,{method:'PUT',body:{tenantId:T,ranges:Array(51).fill('203.0.113.7')}})).data.error,'too_many_ranges');
 assert.equal((await call(path,{method:'PUT',body:{tenantId:T}})).data.error,'invalid_ranges');
 assert.equal((await call(path,{method:'PUT',body:{tenantId:U,ranges:[]}})).status,404,'another organisation\'s client');
 await assert.rejects(db.query(`UPDATE apps SET allowed_ips=array_fill('203.0.113.7'::cidr,ARRAY[51]) WHERE id=$1`,[A.id]),/apps_allowed_ips_limit/);

 // Stored normalised: host bits cleared, duplicates removed, sorted.
 const saved=await req(path,{method:'PUT',body:{tenantId:T,ranges:['2001:db8::/48','203.0.113.9/24','203.0.113.0/24','198.51.100.77']}});
 assert.deepEqual(saved,{ranges:['198.51.100.77/32','203.0.113.0/24','2001:db8::/48']});
 assert.equal((await req('/admin/snapshot')).apps.find(x=>x.id===A.id).allowed_ip_count,3);

 // Inside the list; an IPv4 client seen as IPv4-mapped IPv6 matches IPv4 ranges.
 for(const from of ['203.0.113.50','::ffff:203.0.113.50','198.51.100.77','2001:db8:0:1::5'])await req('/v1/lookups',{key:A.key,from});
 // Outside: refused before the route runs, without saying what is allowed.
 for(const from of ['198.51.100.9','198.51.100.9','192.0.2.1','2001:db9::1'])assert.deepEqual((await call('/v1/accounts',{key:A.key,from})).data,{error:'ip_not_allowed'},from);
 assert.equal((await call('/v1/lookups',{key:A.key,from:'198.51.100.9'})).status,403);
 // Other keys are unaffected; an unknown key is still unauthorized, not refused.
 await req('/v1/lookups',{key:B.key,from:'198.51.100.9'});
 assert.equal((await call('/v1/lookups',{key:'not-a-key',from:'198.51.100.9'})).status,401);
 // The SDK (from 127.0.0.1, outside the list) reports the refusal and does not retry it.
 const sdk=new GetApadClient({baseUrl:base,apiKey:A.key});
 await assert.rejects(sdk.listAccounts(),e=>e.status===403&&e.code==='ip_not_allowed');

 // Recorded per address; audited once for the client this hour.
 const view=await req(path+'?tenantId='+T);
 assert.deepEqual(view.refusals.map(f=>[f.address,f.count]).sort(),[['127.0.0.1',1],['192.0.2.1',1],['198.51.100.9',3],['2001:db9::1',1]]);
 assert.ok(view.refusals.every(f=>f.firstAt&&f.lastAt));
 const audits=(await db.query("SELECT action,target,actor FROM audit WHERE tenant_id=$1 AND action LIKE 'app.ip%' ORDER BY id",[T])).rows;
 assert.deepEqual(audits.map(a=>a.action),['app.ip_allowlist','app.ip_refused']);
 assert.equal(audits[1].target,A.id+' 198.51.100.9');assert.equal(audits[1].actor,'system');
 assert.match(audits[0].target,/198\.51\.100\.77\/32,203\.0\.113\.0\/24,2001:db8::\/48$/);
 // An hour later the next refusal is audited again.
 await db.query("UPDATE app_ip_refusals SET audited_at=audited_at-interval '61 minutes' WHERE app_id=$1 AND audited_at IS NOT NULL",[A.id]);
 await call('/v1/lookups',{key:A.key,from:'192.0.2.1'});
 assert.equal((await db.query("SELECT count(*)::int AS n FROM audit WHERE tenant_id=$1 AND action='app.ip_refused'",[T])).rows[0].n,2);

 // Alert while there are refusals in the last 24 hours.
 const open=await req('/admin/alerts/evaluate',{method:'POST',body:{tenantId:T}});
 const alert=open.find(a=>a.kind==='key_ip_refused');
 assert.ok(alert,JSON.stringify(open));
 assert.equal(alert.tab,'clients');assert.equal(alert.subject.appId,A.id);assert.equal(alert.subject.addresses,4);assert.equal(alert.subject.latest,'192.0.2.1');
 assert.match(alert.message,new RegExp(`The key of client "Restricted ${sfx}" was used from 4 addresses outside its IP allowlist`));
 await db.query("UPDATE app_ip_refusals SET last_at=now()-interval '25 hours' WHERE app_id=$1",[A.id]);
 assert.ok(!(await req('/admin/alerts/evaluate',{method:'POST',body:{tenantId:T}})).some(a=>a.kind==='key_ip_refused'),'resolves after 24 hours');

 // Removing the list lets the key work anywhere again.
 assert.deepEqual(await req(path,{method:'PUT',body:{tenantId:T,ranges:[]}}),{ranges:[]});
 await req('/v1/lookups',{key:A.key,from:'198.51.100.9'});
 assert.equal((await db.query("SELECT target FROM audit WHERE tenant_id=$1 AND action='app.ip_allowlist' ORDER BY id DESC LIMIT 1",[T])).rows[0].target,A.id+' any address');

 // A revoked client's list cannot be changed.
 await req(`/admin/apps/${B.id}/revoke`,{method:'POST',body:{tenantId:T}});
 assert.equal((await call(`/admin/apps/${B.id}/ip-allowlist`,{method:'PUT',body:{tenantId:T,ranges:['203.0.113.7']}})).status,404);
});
