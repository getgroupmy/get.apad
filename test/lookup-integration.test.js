import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {chromium} from 'playwright';
import {startFakePortal} from './fixtures/fake-portal.js';
import {loadAdapter} from '../src/portal/adapters.js';
import {openSignIn,captureSession} from '../scripts/reauth.js';
import {purgeResults} from '../src/jobs.js';

test('typed lookups through the API and worker against PostgreSQL and a fake portal',{skip:!process.env.TEST_DATABASE_URL,timeout:90000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());
 const portal=await startFakePortal();t.after(()=>portal.close());
 const secret=randomBytes(32).toString('hex'),port=31986,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,VAULT_KEY:randomBytes(32).toString('base64'),PORT:String(port),PORTAL_ADAPTER:'fixture',FIXTURE_PORTAL_URL:portal.url};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 const worker=spawn(process.execPath,['src/worker.js'],{env:{...env,WORKER_POLL_MS:'100',WORKER_ID:'lookup-worker'},stdio:'inherit'});
 t.after(()=>new Promise(res=>{if(worker.exitCode!==null)return res();worker.once('exit',res);worker.kill('SIGTERM');}));
 async function req(path,{method='GET',body,status=200,key=secret}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();assert.equal(r.status,status,path+' '+JSON.stringify(data));return data;}
 const tenantId=(await req('/admin/tenants',{method:'POST',body:{name:'Lookup '+randomBytes(3).toString('hex')}})).id;
 const newAccount=label=>req('/admin/accounts',{method:'POST',body:{tenantId,label,username:'u',password:'p',consent:true,consentReference:'test'}}).then(x=>x.id);
 const account=await newAccount('Lookup account'),bare=await newAccount('No session');
 const app=await req('/admin/apps',{method:'POST',body:{tenantId,name:'Client'}}),other=await req('/admin/apps',{method:'POST',body:{tenantId,name:'Other client'}});
 const grant=(appId,acc,permissions)=>req('/admin/grants',{method:'PUT',body:{tenantId,accountId:acc,appId,permissions}});
 await grant(app.id,account,['lookup']);await grant(app.id,bare,['lookup']);await grant(other.id,account,['prepare']);

 // A person signs in; the session is stored for the account.
 const adapter=loadAdapter('fixture',{baseUrl:portal.url});const browser=await chromium.launch();t.after(()=>browser.close());
 const signIn=await openSignIn(browser,adapter),page=signIn.page;const cap=captureSession(page,adapter,{pollMs:100,timeoutMs:20000});
 await page.fill('#u',portal.username);await page.fill('#p',portal.password);await page.click('#go');const state=await cap;await signIn.close();
 await req(`/admin/accounts/${account}/session`,{method:'PUT',body:{tenantId,storageState:state}});

 // Discovery and validation, all before anything reaches the portal.
 await req('/v1/lookups',{key:'nope',status:401});
 const types=await req('/v1/lookups',{key:app.key});assert.deepEqual(types.map(x=>x.type),['fixture.record']);assert.equal(types[0].input.reference.pattern,'^[A-Z0-9-]{1,20}$');
 const ask=(reference,{key=app.key,acc=account,status=202,type='fixture.record'}={})=>req(`/v1/accounts/${acc}/lookup`,{method:'POST',key,body:{type,input:{reference}},status});
 await ask('ABC-123',{key:other.key,status:403});
 await ask('ABC-123',{type:'apad.anything',status:400});
 assert.deepEqual(await ask('abc 123',{status:400}),{error:'invalid_input',fields:['reference']});
 await req(`/v1/accounts/${account}/lookup`,{method:'POST',key:app.key,body:{type:'fixture.record',input:{reference:'ABC-123',extra:1}},status:400});
 assert.equal((await ask('ABC-123',{acc:bare,status:409})).error,'no_session');
 assert.equal(portal.lookups.length,0,'nothing reached the portal yet');

 const wait=async(id,key=app.key)=>{for(let i=0;i<150;i++){const j=await req('/v1/jobs/'+id,{key});if(!['queued','running'].includes(j.status))return j;await sleep(100);}throw Error('job did not finish');};
 const found=await wait((await ask('ABC-123')).jobId);
 assert.equal(found.status,'succeeded');assert.equal(found.type,'fixture.record');assert.deepEqual(found.result,{found:true,reference:'ABC-123',status:'active',validUntil:'2027-01-31'});
 assert.deepEqual((await wait((await ask('NOPE-0')).jobId)).result,{found:false,reference:'NOPE-0',status:null,validUntil:null});
 assert.equal(portal.beacons.length,0,'third-party origin blocked during lookups');

 // Input and result are sealed at rest; the audit names the lookup type only.
 const row=(await db.query('SELECT input_ciphertext,output_ciphertext,result FROM jobs WHERE id=$1',[found.id])).rows[0];
 assert.ok(!row.input_ciphertext.includes('ABC-123')&&!row.output_ciphertext.includes('ABC-123'));assert.deepEqual(row.result,{signedIn:true,blockedOrigins:[portal.otherUrl]});
 const auditRows=(await db.query("SELECT actor,target FROM audit WHERE tenant_id=$1 AND action='lookup.request'",[tenantId])).rows;
 assert.equal(auditRows.length,2);assert.ok(auditRows.every(a=>a.actor==='app:'+app.id&&a.target===account+' fixture.record'));

 // A page that does not match the declared output type is never returned.
 const broken=await wait((await ask('BROKEN')).jobId);assert.equal(broken.status,'failed');assert.equal(broken.error,'invalid_result');assert.equal(broken.result,null);
 assert.equal((await db.query('SELECT output_ciphertext FROM jobs WHERE id=$1',[broken.id])).rows[0].output_ciphertext,null);
 // The portal sending the browser to another origin is blocked and fails the job.
 const away=await wait((await ask('AWAY')).jobId);assert.equal(away.status,'failed');assert.equal(away.error,'navigation_blocked');
 assert.ok(!portal.beacons.some(b=>b.startsWith('/elsewhere')),'redirect target never loaded');
 const snap=await req('/admin/snapshot');assert.ok(snap.jobs.every(j=>!('input_ciphertext' in j)&&!('output_ciphertext' in j)));assert.ok(snap.jobs.some(j=>j.lookup==='fixture.record'));
 assert.ok(!snap.jobs.some(j=>String(j.error).includes('ABC-123')));

 // Only the requesting client can read a job, and only while it keeps lookup access.
 await req('/v1/jobs/'+found.id,{key:other.key,status:404});
 await grant(app.id,account,[]);await req('/v1/jobs/'+found.id,{key:app.key,status:403});await grant(app.id,account,['lookup']);
 assert.equal((await req('/v1/jobs/'+found.id,{key:app.key})).result.status,'active');

 // Results are kept for a limited time.
 await db.query("UPDATE jobs SET finished_at=now()-interval '2 days' WHERE id=$1",[found.id]);assert.ok(await purgeResults(db,24)>=1);
 const purged=await req('/v1/jobs/'+found.id,{key:app.key});assert.equal(purged.result,null);assert.equal(purged.resultExpired,true);

 // The portal ends the session: the lookup reports it and new lookups are refused until a person signs in.
 portal.expireAll();const signedOut=await wait((await ask('ABC-123')).jobId);assert.equal(signedOut.status,'needs_reauth');assert.equal(signedOut.error,'not_signed_in');
 assert.equal((await ask('ABC-123',{status:409})).error,'needs_reauth');
 // prepare and submit remain unavailable.
 await req(`/v1/accounts/${account}/prepare`,{method:'POST',key:other.key,status:503});
});
