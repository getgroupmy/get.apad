// Expiring assignments against PostgreSQL: the end time is set, kept, cleared and validated; access ends at
// that moment everywhere (requests, the account list, jobs re-checked at execution); housekeeping records
// the end once; the grant_expiring alert warns ahead; and giving permissions again starts afresh.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {stillAllowed} from '../src/jobs.js';

test('expiring assignments',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),port=31978,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'disabled',
  VAULT_KEY:randomBytes(32).toString('base64'),ALERTS_ENABLED:'false',HOUSEKEEPING_MS:'300',WEBHOOKS_ENABLED:'false'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{...(key?{Authorization:'Bearer '+key}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data=text;try{data=JSON.parse(text);}catch{}return {status:r.status,data};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data).slice(0,300));return r.data;}
 const row=async(acc,app)=>(await db.query('SELECT active,expires_at,expired_at FROM grants WHERE account_id=$1 AND app_id=$2',[acc,app])).rows[0];
 const audits=async action=>(await db.query('SELECT actor,target FROM audit WHERE tenant_id=$1 AND action=$2 ORDER BY id',[T,action])).rows;

 const sfx=randomBytes(3).toString('hex');
 const T=(await req('/admin/tenants',{method:'POST',body:{name:'Expiry '+sfx}})).id;
 const acct=async label=>(await req('/admin/accounts',{method:'POST',body:{tenantId:T,label:label+' '+sfx,username:'u',password:'p',consent:true,consentReference:'Letter'}})).id;
 const N=await acct('North'),S=await acct('South');
 const A=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Client '+sfx}});
 const grant=(accountId,extra={},o={})=>req('/admin/grants',{method:'PUT',body:{tenantId:T,accountId,appId:A.id,permissions:['lookup'],...extra},...o});

 // Validation.
 for(const expiresAt of ['2020-01-01T00:00:00Z',new Date(Date.now()+4*365*86400e3).toISOString(),'2027-01-01','soon',5])
  assert.deepEqual(await grant(N,{expiresAt},{status:400}),{error:'invalid_expiry',maxDays:1096},String(expiresAt));
 assert.equal(await row(N,A.id),undefined,'nothing written');

 // Set, keep when left out, clear with null.
 const in2h=new Date(Date.now()+2*3600e3).toISOString();
 assert.deepEqual(await grant(N,{expiresAt:in2h}),{ok:true,expiresAt:in2h});
 assert.equal((await grant(N,{permissions:['lookup','prepare']})).expiresAt,in2h,'a change of permissions keeps the end time');
 assert.match((await audits('grant.update')).at(-1).target,new RegExp(`^${N}/${A.id} until=${in2h.replace(/\./g,'\\.')}$`));
 const listed=await req('/v1/accounts',{key:A.key});assert.equal(listed.find(x=>x.id===N).expiresAt,in2h,'the client sees when access ends');
 await grant(S);assert.equal((await req('/v1/accounts',{key:A.key})).find(x=>x.id===S).expiresAt,null);
 assert.equal((await grant(S,{expiresAt:in2h})).expiresAt,in2h);assert.equal((await grant(S,{expiresAt:null})).expiresAt,null,'null removes it');

 // Batch changes take end times too, and keep them when left out.
 const in3d=new Date(Date.now()+3*86400e3).toISOString();
 await req('/admin/grants/batch',{method:'PUT',body:{tenantId:T,changes:[{accountId:S,appId:A.id,permissions:['lookup'],expiresAt:in3d}]}});
 assert.equal((await row(S,A.id)).expires_at.toISOString(),in3d);
 await req('/admin/grants/batch',{method:'PUT',body:{tenantId:T,changes:[{accountId:S,appId:A.id,permissions:['lookup','prepare']}]}});
 assert.equal((await row(S,A.id)).expires_at.toISOString(),in3d,'kept');
 await req('/admin/grants/batch',{method:'PUT',body:{tenantId:T,changes:[{accountId:S,appId:A.id,permissions:['lookup'],expiresAt:'bad'}]},status:400});

 // Warned ahead: S ends within 7 days, N (2 hours) too; extending N beyond 7 days resolves its alert.
 let open=await req('/admin/alerts/evaluate',{method:'POST',body:{tenantId:T}});
 let warn=open.filter(a=>a.kind==='grant_expiring');assert.equal(warn.length,2);assert.equal(warn[0].tab,'assignments');
 assert.match(warn.find(a=>a.subject.accountId===S).message,new RegExp(`assignment of account "South ${sfx}" to client "Client ${sfx}" ends in (2|3) days`));
 assert.match(warn.find(a=>a.subject.accountId===N).message,/ends in (1|2) h\./);
 await grant(N,{permissions:['lookup','prepare'],expiresAt:new Date(Date.now()+30*86400e3).toISOString()});
 open=await req('/admin/alerts/evaluate',{method:'POST',body:{tenantId:T}});assert.deepEqual(open.filter(a=>a.kind==='grant_expiring').map(a=>a.subject.accountId),[S]);

 // A queued job, then the end time passes (set directly: the API never accepts a past time).
 const job=(await db.query("INSERT INTO jobs(id,tenant_id,account_id,app_id,kind,lookup,requested_by,status) VALUES(gen_random_uuid(),$1,$2,$3,'lookup','fixture.record',$4,'queued') RETURNING *",[T,S,A.id,'app:'+A.id])).rows[0];
 try{
 assert.equal(await stillAllowed(db,job),null,'allowed before the end');
 assert.equal((await call(`/v1/accounts/${S}/lookup`,{method:'POST',key:A.key,body:{type:'fixture.record',input:{reference:'R-1'}}})).status,503,'passes the access check (no portal here)');
 await db.query("UPDATE grants SET expires_at=now()-interval '1 second' WHERE account_id=$1 AND app_id=$2",[S,A.id]);
 assert.equal(await stillAllowed(db,job),'forbidden','re-checked at execution');
 assert.deepEqual(await req(`/v1/accounts/${S}/lookup`,{method:'POST',key:A.key,body:{type:'fixture.record',input:{reference:'R-1'}},status:403}),{error:'forbidden'});
 assert.ok(!(await req('/v1/accounts',{key:A.key})).some(x=>x.id===S),'no longer listed');
 assert.ok(!(await req('/v1/usage',{key:A.key})).accounts?.some?.(x=>x.accountId===S));

 // Housekeeping records the end once.
 for(let i=0;i<50&&!(await row(S,A.id)).expired_at;i++)await sleep(100);
 const ended=await row(S,A.id);assert.equal(ended.active,false);assert.ok(ended.expired_at);
 await sleep(1000);const ex=await audits('grant.expire');assert.equal(ex.length,1,'audited once');assert.equal(ex[0].actor,'system');assert.match(ex[0].target,new RegExp(`^${S}/${A.id} at=`));
 open=await req('/admin/alerts/evaluate',{method:'POST',body:{tenantId:T}});assert.equal(open.filter(a=>a.kind==='grant_expiring').length,0,'resolved once ended');
 assert.equal((await req('/admin/snapshot')).grants.find(g=>g.account_id===S&&g.app_id===A.id).expired_at!==null,true);

 // Giving permissions again starts afresh: the past end time is dropped.
 assert.equal((await grant(S)).expiresAt,null);const again=await row(S,A.id);assert.equal(again.active,true);assert.equal(again.expired_at,null);
 assert.ok((await req('/v1/accounts',{key:A.key})).some(x=>x.id===S));assert.equal(await stillAllowed(db,job),null);
 }finally{await db.query("UPDATE jobs SET status='cancelled',finished_at=now() WHERE id=$1",[job.id]);}
});
