// Per-client permission limits against PostgreSQL, in a sandbox organisation (no portal needed):
// assignments cannot exceed the limit, lowering it reduces assignments at once, and work queued before
// the change is refused when it runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {GetApadClient} from '../sdk/index.js';
import {stillAllowed} from '../src/jobs.js';

test('per-client permission limits',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),port=31981,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'disabled',
  VAULT_KEY:randomBytes(32).toString('base64'),SANDBOX_DELAY_MS:'20',SANDBOX_POLL_MS:'100',ALERTS_ENABLED:'false',HOUSEKEEPING_MS:'3600000'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}return {status:r.status,data};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data));return r.data;}

 const sfx=randomBytes(3).toString('hex');
 const S=(await req('/admin/tenants',{method:'POST',body:{name:'Limits '+sfx,sandbox:true}})).id;
 const A1=(await req('/admin/accounts',{method:'POST',body:{tenantId:S,label:'Fleet 1 '+sfx}})).id,A2=(await req('/admin/accounts',{method:'POST',body:{tenantId:S,label:'Fleet 2 '+sfx}})).id;

 // Creation: default all four; a limit can be set; invalid limits refused.
 const full=await req('/admin/apps',{method:'POST',body:{tenantId:S,name:'Full '+sfx}});assert.deepEqual(full.maxScopes,['lookup','prepare','submit','personal_data']);
 // personal_data goes only with lookup, in a limit and in an assignment.
 assert.deepEqual(await req('/admin/apps',{method:'POST',status:400,body:{tenantId:S,name:'Odd '+sfx,maxScopes:['prepare','personal_data']}}),{error:'invalid_limit'});
 assert.deepEqual(await req('/admin/grants',{method:'PUT',status:400,body:{tenantId:S,accountId:A1,appId:full.id,permissions:['prepare','personal_data']}}),{error:'personal_data_needs_lookup'});
 assert.equal((await req('/admin/grants/batch',{method:'PUT',status:400,body:{tenantId:S,changes:[{accountId:A1,appId:full.id,permissions:['personal_data']}]}})).error,'personal_data_needs_lookup');
 await assert.rejects(db.query("INSERT INTO grants(tenant_id,account_id,app_id,scopes) VALUES($1,$2,$3,ARRAY['personal_data'])",[S,A2,full.id]),/grants_personal_needs_lookup/,'the database refuses it too');
 const rep=await req('/admin/apps',{method:'POST',body:{tenantId:S,name:'Reporting '+sfx,maxScopes:['lookup']}});assert.deepEqual(rep.maxScopes,['lookup']);
 for(const maxScopes of [[],['admin'],['lookup','lookup'],'lookup'])assert.equal((await call('/admin/apps',{method:'POST',body:{tenantId:S,name:'x',maxScopes}})).data.error,'invalid_limit',JSON.stringify(maxScopes));
 assert.deepEqual((await req('/admin/snapshot')).apps.find(x=>x.id===rep.id).max_scopes,['lookup']);
 assert.deepEqual((await req('/admin/apps',{method:'POST',body:{tenantId:S,name:'Ordered '+sfx,maxScopes:['submit','lookup']}})).maxScopes,['lookup','submit'],'stored in a fixed order');

 // Assignments cannot exceed the limit: single, batch and directly in the database.
 assert.deepEqual((await call('/admin/grants',{method:'PUT',body:{tenantId:S,accountId:A1,appId:rep.id,permissions:['lookup','submit']}})).data,{error:'exceeds_client_limit',appId:rep.id,allowed:['lookup']});
 assert.equal((await call('/admin/grants/batch',{method:'PUT',body:{tenantId:S,changes:[{accountId:A1,appId:full.id,permissions:['lookup']},{accountId:A2,appId:rep.id,permissions:['prepare']}]}})).data.error,'exceeds_client_limit');
 assert.equal((await db.query('SELECT count(*)::int AS n FROM grants WHERE tenant_id=$1',[S])).rows[0].n,0,'a refused batch changes nothing');
 await assert.rejects(db.query("INSERT INTO grants(tenant_id,account_id,app_id,scopes) VALUES($1,$2,$3,ARRAY['submit'])",[S,A1,rep.id]),/permission limit/);
 await req('/admin/grants',{method:'PUT',body:{tenantId:S,accountId:A1,appId:rep.id,permissions:['lookup']}});

 // A full client, assigned everything on two accounts, with work in flight.
 await req('/admin/grants/batch',{method:'PUT',body:{tenantId:S,changes:[{accountId:A1,appId:full.id,permissions:['lookup','prepare','submit']},{accountId:A2,appId:full.id,permissions:['submit']}]}});
 const apad=new GetApadClient({baseUrl:base,apiKey:full.key});
 const sub=await apad.prepareAndRequest(A1,{type:'fixture.application',idempotencyKey:'k-'+sfx,payload:{applicant:'Alice Tan',vehicles:1,startDate:'2027-01-15'}});
 assert.equal(sub.status,'pending_approval');
 const job={tenant_id:S,account_id:A1,app_id:full.id,kind:'submit'};assert.equal(await stillAllowed(db,job),null);

 // Lowering the limit: assignments reduced at once; one left with nothing ends.
 const cut=await req(`/admin/apps/${full.id}/limits`,{method:'PUT',body:{tenantId:S,maxScopes:['lookup','prepare']}});
 assert.deepEqual(cut,{maxScopes:['lookup','prepare'],reducedAssignments:2,endedAssignments:1});
 const grants=Object.fromEntries((await db.query('SELECT account_id,scopes,active FROM grants WHERE tenant_id=$1 AND app_id=$2',[S,full.id])).rows.map(g=>[g.account_id,[g.scopes,g.active]]));
 assert.deepEqual(grants[A1],[['lookup','prepare'],true]);assert.deepEqual(grants[A2],[[],false]);
 // Work queued before the change is refused when it runs; the submission cannot be approved.
 assert.equal(await stillAllowed(db,job),'forbidden');
 await assert.rejects(apad.sandboxApprove(sub.id,sub.payloadHash),e=>e.status===403&&e.code==='forbidden');
 const password='long-test-password-'+sfx;await req('/admin/users',{method:'POST',body:{username:'op-'+sfx,password,role:'operator',tenantId:S}});
 const operator=(await req('/admin/session/login',{method:'POST',key:'',body:{username:'op-'+sfx,password}})).token;
 assert.deepEqual((await call(`/admin/submissions/${sub.id}/approve`,{method:'POST',key:operator,body:{tenantId:S,payloadHash:sub.payloadHash}})).data,{error:'client_not_permitted'},'nor by a person');
 // The client sees only what is left; lookups still work.
 assert.deepEqual((await apad.listAccounts()).map(a=>[a.id,a.scopes]),[[A1,['lookup','prepare']]]);
 assert.equal((await apad.lookupAndWait(A1,'fixture.evp_vehicle_check',{plate:'WXY1234'},{intervalMs:100,timeoutMs:20000})).status,'succeeded');

 // Defence in depth: even an assignment that somehow kept a permission beyond the limit grants nothing.
 await db.query("ALTER TABLE grants DISABLE TRIGGER grants_within_client_limit");
 try{await db.query("UPDATE grants SET scopes=ARRAY['lookup','prepare','submit'] WHERE tenant_id=$1 AND account_id=$2 AND app_id=$3",[S,A1,full.id]);}
 finally{await db.query("ALTER TABLE grants ENABLE TRIGGER grants_within_client_limit");}
 assert.equal(await stillAllowed(db,job),'forbidden');
 assert.deepEqual((await apad.listAccounts())[0].scopes,['lookup','prepare']);
 await db.query("UPDATE grants SET scopes=ARRAY['lookup','prepare'] WHERE tenant_id=$1 AND account_id=$2 AND app_id=$3",[S,A1,full.id]);

 // Raising the limit gives nothing by itself; an assignment is still needed.
 assert.deepEqual(await req(`/admin/apps/${full.id}/limits`,{method:'PUT',body:{tenantId:S,maxScopes:['lookup','prepare','submit']}}),{maxScopes:['lookup','prepare','submit'],reducedAssignments:0,endedAssignments:0});
 assert.equal(await stillAllowed(db,job),'forbidden');

 // Validation, scope and revoked clients.
 assert.equal((await call(`/admin/apps/${full.id}/limits`,{method:'PUT',body:{tenantId:S,maxScopes:[]}})).data.error,'invalid_limit');
 const other=(await req('/admin/tenants',{method:'POST',body:{name:'Other '+sfx}})).id;
 assert.equal((await call(`/admin/apps/${full.id}/limits`,{method:'PUT',body:{tenantId:other,maxScopes:['lookup']}})).status,404);
 await req(`/admin/apps/${rep.id}/revoke`,{method:'POST',body:{tenantId:S}});
 assert.equal((await call(`/admin/apps/${rep.id}/limits`,{method:'PUT',body:{tenantId:S,maxScopes:['lookup','prepare']}})).status,404);

 const audits=(await db.query("SELECT target FROM audit WHERE tenant_id=$1 AND action='app.limit' ORDER BY id",[S])).rows.map(a=>a.target.split(' ').slice(1).join(' '));
 assert.deepEqual(audits,['lookup,prepare reduced=2 ended=1','lookup,prepare,submit']);
 assert.ok((await db.query("SELECT 1 FROM audit WHERE tenant_id=$1 AND action='app.create' AND target=$2",[S,rep.id+' limit=lookup'])).rowCount);
});
