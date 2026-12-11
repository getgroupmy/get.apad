// The live runner end to end: API, PostgreSQL, the apad adapter and a fake iSPKP. An app queues plate
// lookups through the API; they wait until a person has signed in to the kept page, run inside it,
// and the app reads the typed result. The real portal is never contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {chromium} from 'playwright';
import {startFakeIspkp,SLOW_MS} from './fixtures/fake-ispkp.js';
import {loadAdapter} from '../src/portal/adapters.js';
import {isolatedContext} from '../src/portal/guard.js';
import {liveLoop} from '../src/live.js';
import {claim} from '../src/jobs.js';

test('apps get JPJ vehicle data by plate through the live runner',{skip:!process.env.TEST_DATABASE_URL,timeout:90000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());
 const portal=await startFakeIspkp();t.after(()=>portal.close());
 const secret=randomBytes(32).toString('hex'),port=31993,base='http://127.0.0.1:'+port,VAULT_KEY=randomBytes(32).toString('base64');
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,VAULT_KEY,PORT:String(port),PORTAL_ADAPTER:'apad',APAD_TEST_PORTAL_URL:portal.url};
 process.env.VAULT_KEY=VAULT_KEY;
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 // The per-job worker refuses a live adapter.
 const w=spawn(process.execPath,['src/worker.js'],{env,stdio:'ignore'});assert.equal(await new Promise(r=>w.once('exit',r)),0);
 async function req(path,{method='GET',body,status=200,key=secret}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();assert.equal(r.status,status,path+' '+JSON.stringify(data));return data;}
 const tenantId=(await req('/admin/tenants',{method:'POST',body:{name:'Live '+randomBytes(3).toString('hex')}})).id;
 const newAccount=label=>req('/admin/accounts',{method:'POST',body:{tenantId,label,username:'u',password:'p',consent:true,consentReference:'test'}}).then(x=>x.id);
 const accountId=await newAccount('IBL operator'),otherAccount=await newAccount('Another operator');
 const app=await req('/admin/apps',{method:'POST',body:{tenantId,name:'get.ride'}});
 for(const a of [accountId,otherAccount])await req('/admin/grants',{method:'PUT',body:{tenantId,accountId:a,appId:app.id,permissions:['lookup','personal_data']}});
 const info=await req('/admin/portal');assert.equal(info.adapter,'apad');assert.equal(info.live,true);assert.equal(info.needsAuthorisation,true);
 assert.deepEqual((await req('/v1/lookups',{key:app.key})).map(x=>x.type),['apad.vehicle']);
 const ask=(plate,{acc=accountId,status=202}={})=>req(`/v1/accounts/${acc}/lookup`,{method:'POST',key:app.key,body:{type:'apad.vehicle',input:{plate}},status});
 const wait=async(id,ms=100)=>{for(let i=0;i<20000/ms;i++){const j=await req('/v1/jobs/'+id,{key:app.key});if(!['queued','running'].includes(j.status))return j;await sleep(ms);}throw Error('job did not finish');};
 // No recorded APAD authorisation yet: refused before anything else (test/authorisation-integration.test.js
 // covers recording and confirming it through the console API).
 assert.equal((await ask('ABC1234',{status:403})).error,'not_authorised');
 const authId=(await db.query(`INSERT INTO portal_authorisations(tenant_id,adapter,reference,lookups,valid_from,valid_until,recorded_by,confirmed_by,confirmed_at)
  VALUES($1,'apad','TEST-REF',ARRAY['apad.vehicle'],current_date-1,current_date+365,'owner-a','operator-b',now()) RETURNING id`,[tenantId])).rows[0].id;
 // No live page yet: there is no session, so nothing can be queued.
 assert.equal((await ask('ABC1234',{status:409})).error,'no_session');

 // The runner opens the kept page at the sign-in page.
 const adapter=loadAdapter('apad',{apadBaseUrl:portal.url});
 const browser=await chromium.launch();t.after(()=>browser.close());
 const guard=await isolatedContext(browser,adapter.origins);t.after(()=>guard.close());
 await guard.page.goto(adapter.loginUrl);
 let stop=false;const log={info(){},error(){},warn(){}};
 const loop=liveLoop({db,adapter,guard,account:{tenantId,accountId},worker:'live-test',poll:100,log,stopped:()=>stop,jobTimeoutMs:SLOW_MS-2000});
 const status=async()=>(await db.query('SELECT status FROM browser_sessions WHERE tenant_id=$1 AND account_id=$2',[tenantId,accountId])).rows[0]?.status;
 const until=async want=>{for(let i=0;i<100;i++){if(await status()===want)return;await sleep(100);}assert.equal(await status(),want);};
 await until('needs_reauth');
 assert.equal((await ask('ABC1234',{status:409})).error,'needs_reauth');
 // The person signs in in that page (the test stands in for them).
 await guard.page.fill('#p','x');await guard.page.click('#go');await until('valid');

 const found=await wait((await ask('ABC1234')).jobId);
 assert.equal(found.status,'succeeded');
 assert.deepEqual(found.result,{found:true,plate:'ABC1234',make:'PRO',model:'X70 1.8 TGDI PREMIUM X 2WD',yearMade:2020,registeredOn:'2020-10-07',status:'C',engineCc:1799,usageType:'AD',bodyType:'JIP',seats:5,colour:'KEL',ownerName:'TEST OWNER A/L EXAMPLE'});
 assert.deepEqual((await wait((await ask('ZQZ00000')).jobId)).result.found,false);
 const odd=await wait((await ask('ODD1')).jobId);assert.equal(odd.status,'failed');assert.equal(odd.error,'portal_error');
 // Sealed at rest: neither the plate nor the owner's name is readable in the job row.
 const row=(await db.query('SELECT input_ciphertext,output_ciphertext FROM jobs WHERE id=$1',[found.id])).rows[0];
 assert.ok(!row.input_ciphertext.includes('ABC1234')&&!row.output_ciphertext.includes('TEST OWNER'));
 // The runner only takes its own account's jobs.
 await db.query("INSERT INTO browser_sessions(tenant_id,account_id,state_ciphertext,status,imported_by) VALUES($1,$2,'x','valid','test')",[tenantId,otherAccount]);
 const theirs=(await ask('XYZ88',{acc:otherAccount})).jobId;await sleep(500);
 assert.equal((await req('/v1/jobs/'+theirs,{key:app.key})).status,'queued');
 assert.equal(await claim(db,'someone',{sandbox:false,tenantId,accountId}),null);

 // The portal signs the person out: the session needs sign-in, queued work waits, then resumes.
 await guard.page.reload();await until('needs_reauth');
 assert.equal((await ask('XYZ88',{status:409})).error,'needs_reauth');
 await guard.page.fill('#p','x');await guard.page.click('#go');await until('valid');
 assert.equal((await wait((await ask('XYZ88')).jobId)).result.make,'MIN');

 // A lookup that outlasts the job timeout fails, and the next one waits until it has stopped acting in
 // the page: the two never overlap.
 const slow=(await ask('SLOW1')).jobId,next=(await ask('ABC1234')).jobId;
 // Polled once a second: the API allows each client 2 requests a second.
 assert.equal((await wait(slow,1000)).error,'job_timeout');
 assert.equal((await wait(next,1000)).result.plate,'ABC1234');
 assert.equal(portal.maxActive,1,'one Verify at a time in the kept page');

 // Bulk lookups: the runner queues its own account's items and runs them in the kept page; another
 // account's batch is left alone. Polled once a second (the API allows each client 2 requests a second).
 const batch=(acc,plates)=>req(`/v1/accounts/${acc}/batches`,{method:'POST',key:app.key,body:{type:'apad.vehicle',items:plates.map(plate=>({plate}))},status:202});
 const mine=await batch(accountId,['ABC1234','ZQZ00000','XYZ88']),theirBatch=await batch(otherAccount,['ABC1234']);
 let done;for(let i=0;i<40;i++){done=await req('/v1/batches/'+mine.id,{key:app.key});if(done.status!=='running')break;await sleep(1000);}
 assert.equal(done.status,'finished');assert.equal(done.counts.succeeded,3);
 const items=(await req(`/v1/batches/${mine.id}/items`,{key:app.key})).items;
 assert.deepEqual(items.map(i=>[i.input.plate,i.result?.found,i.result?.make]),[['ABC1234',true,'PRO'],['ZQZ00000',false,null],['XYZ88',true,'MIN']]);
 const other=await req('/v1/batches/'+theirBatch.id,{key:app.key});assert.equal(other.status,'running');assert.equal(other.counts.pending,1,'another account\'s batch is not fed');

 // Revoking the authorisation stops lookups at once.
 await req(`/admin/portal-authorisations/${authId}/revoke`,{method:'POST',body:{tenantId,reason:'test over'}});
 assert.equal((await ask('ABC1234',{status:403})).error,'not_authorised');

 stop=true;await loop;assert.equal(await status(),'needs_reauth','stopping the runner ends the session');
 assert.equal(portal.saves,0);assert.deepEqual(portal.verifies.slice(0,6),['ABC1234','ZQZ00000','ODD1','XYZ88','SLOW1','ABC1234']);
 // Batch items queued together may run in any order; the other account's item never ran.
 assert.deepEqual(portal.verifies.slice(6).sort(),['ABC1234','XYZ88','ZQZ00000']);
});
