// API key rotation with overlap against PostgreSQL: both keys work during the overlap, the old key's
// responses say when it ends, last use is recorded per key, and the old key can be ended early.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {GetApadClient} from '../sdk/index.js';

test('key rotation with overlap',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),port=31984,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'disabled',
  VAULT_KEY:randomBytes(32).toString('base64'),ALERTS_ENABLED:'false',HOUSEKEEPING_MS:'3600000'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}return {status:r.status,data,headers:r.headers};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data));return r.data;}
 const appRow=async id=>(await db.query('SELECT key_last_used_at,previous_key_hash,previous_key_until,previous_key_last_used_at FROM apps WHERE id=$1',[id])).rows[0];
 const snap=async id=>(await req('/admin/snapshot')).apps.find(x=>x.id===id);

 const sfx=randomBytes(3).toString('hex');
 const T=(await req('/admin/tenants',{method:'POST',body:{name:'Rotation '+sfx}})).id,U=(await req('/admin/tenants',{method:'POST',body:{name:'Other '+sfx}})).id;
 const A=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Client '+sfx}});
 const acct=(await req('/admin/accounts',{method:'POST',body:{tenantId:T,label:'Fleet '+sfx,username:'u',password:'p',consent:true,consentReference:'Letter'}})).id;
 await req('/admin/grants',{method:'PUT',body:{tenantId:T,accountId:acct,appId:A.id,permissions:['lookup']}});
 assert.equal((await snap(A.id)).key_last_used_at,null,'not used yet');

 // Last use is recorded for the current key; no expiry header.
 let r=await call('/v1/accounts',{key:A.key});assert.equal(r.status,200);assert.equal(r.headers.get('x-getapad-key-expires'),null);
 assert.ok((await appRow(A.id)).key_last_used_at);assert.ok((await snap(A.id)).key_last_used_at);

 // Validation.
 for(const overlapHours of [-1,169,1.5,'24'])assert.deepEqual((await call(`/admin/apps/${A.id}/rotate`,{method:'POST',body:{tenantId:T,overlapHours}})).data,{error:'invalid_overlap',max:168},String(overlapHours));
 assert.equal((await call(`/admin/apps/${A.id}/rotate`,{method:'POST',body:{tenantId:U,overlapHours:24}})).status,404,'another organisation');
 r=await call('/v1/accounts',{key:A.key});assert.equal(r.status,200,'a refused rotation changes nothing');

 // Rotation with a 24-hour overlap: both keys work; the old key says when it ends.
 const R1=await req(`/admin/apps/${A.id}/rotate`,{method:'POST',body:{tenantId:T,overlapHours:24}});
 assert.ok(R1.key&&R1.key!==A.key);const until=new Date(R1.previousKeyValidUntil);
 assert.ok(Math.abs(until-Date.now()-24*3600e3)<60e3,'about 24 hours');
 const row=await appRow(A.id);assert.ok(row.previous_key_last_used_at,'the old key keeps its last use');assert.equal(row.key_last_used_at,null,'the new key is not used yet');
 r=await call('/v1/accounts',{key:A.key});assert.equal(r.status,200);assert.equal(r.headers.get('x-getapad-key-expires'),until.toISOString());
 assert.deepEqual(r.data.map(x=>x.id),[acct],'the old key reaches the same accounts');
 r=await call('/v1/accounts',{key:R1.key});assert.equal(r.status,200);assert.equal(r.headers.get('x-getapad-key-expires'),null);
 // Grant checks work with the old key too.
 assert.notEqual((await call(`/v1/accounts/${acct}/lookup`,{method:'POST',key:A.key,body:{type:'fixture.evp_vehicle_check',input:{plate:'WXY1234'}}})).status,401);
 // The SDK exposes the expiry.
 const old=new GetApadClient({baseUrl:base,apiKey:A.key}),cur=new GetApadClient({baseUrl:base,apiKey:R1.key});
 assert.equal(old.keyExpiresAt,null);await old.listAccounts();assert.equal(old.keyExpiresAt.toISOString(),until.toISOString());
 await cur.listAccounts();assert.equal(cur.keyExpiresAt,null);
 const s1=await snap(A.id);assert.equal(new Date(s1.previous_key_until).toISOString(),until.toISOString());assert.ok(s1.previous_key_last_used_at&&s1.key_last_used_at);
 assert.equal(s1.previous_key_hash,undefined,'hashes are not listed');

 // Alert: old key used in the last hour and ending within 24 hours.
 await db.query("UPDATE apps SET previous_key_until=now()+interval '3 hours' WHERE id=$1",[A.id]);
 let open=await req('/admin/alerts/evaluate',{method:'POST',body:{tenantId:T}});
 const alert=open.find(a=>a.kind==='old_key_in_use');assert.ok(alert,JSON.stringify(open));
 assert.equal(alert.subject.appId,A.id);assert.equal(alert.tab,'clients');
 assert.match(alert.message,new RegExp(`^The client "Client ${sfx}" still uses its old key, which stops working in (2 h 59 min|3 h)\\.`));
 await db.query("UPDATE apps SET previous_key_last_used_at=now()-interval '2 hours' WHERE id=$1",[A.id]);
 assert.ok(!(await req('/admin/alerts/evaluate',{method:'POST',body:{tenantId:T}})).some(a=>a.kind==='old_key_in_use'),'resolves when the old key is not used');

 // Rotating again ends the earlier old key at once, even with a new overlap.
 const R2=await req(`/admin/apps/${A.id}/rotate`,{method:'POST',body:{tenantId:T,overlapHours:1}});
 assert.equal((await call('/v1/accounts',{key:A.key})).status,401,'the first key ended');
 r=await call('/v1/accounts',{key:R1.key});assert.equal(r.status,200);assert.ok(r.headers.get('x-getapad-key-expires'));
 await req('/v1/accounts',{key:R2.key});

 // Ending the old key early.
 await req(`/admin/apps/${A.id}/end-previous-key`,{method:'POST',body:{tenantId:T}});
 assert.equal((await call('/v1/accounts',{key:R1.key})).status,401);
 assert.equal((await call(`/admin/apps/${A.id}/end-previous-key`,{method:'POST',body:{tenantId:T}})).status,404,'nothing left to end');
 assert.equal((await appRow(A.id)).previous_key_hash,null);

 // Without an overlap the old key stops at once (as before).
 const R3=await req(`/admin/apps/${A.id}/rotate`,{method:'POST',body:{tenantId:T}});assert.equal(R3.previousKeyValidUntil,null);
 assert.equal((await call('/v1/accounts',{key:R2.key})).status,401);await req('/v1/accounts',{key:R3.key});

 // An expired old key is refused even before housekeeping clears it.
 const R4=await req(`/admin/apps/${A.id}/rotate`,{method:'POST',body:{tenantId:T,overlapHours:1}});
 await db.query("UPDATE apps SET previous_key_until=now()-interval '1 second' WHERE id=$1",[A.id]);
 assert.equal((await call('/v1/accounts',{key:R3.key})).status,401);
 assert.equal((await snap(A.id)).previous_key_until,null,'an expired old key is not shown');

 // Revoking the client ends both keys.
 const R5=await req(`/admin/apps/${A.id}/rotate`,{method:'POST',body:{tenantId:T,overlapHours:24}});
 await req(`/admin/apps/${A.id}/revoke`,{method:'POST',body:{tenantId:T}});
 for(const key of [R4.key,R5.key])assert.equal((await call('/v1/accounts',{key})).status,401);
 assert.equal((await appRow(A.id)).previous_key_hash,null);

 const audits=(await db.query("SELECT action,target FROM audit WHERE tenant_id=$1 AND action IN ('app.rotate_key','app.end_previous_key') ORDER BY id",[T])).rows;
 assert.deepEqual(audits.map(a=>a.action+' '+a.target.split(' ').slice(1).join(' ')),['app.rotate_key overlap=24h','app.rotate_key overlap=1h','app.end_previous_key ','app.rotate_key immediate','app.rotate_key overlap=1h','app.rotate_key overlap=24h']);
});
