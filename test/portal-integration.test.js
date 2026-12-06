import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {chromium} from 'playwright';
import {startFakePortal} from './fixtures/fake-portal.js';
import {loadAdapter} from '../src/portal/adapters.js';
import {openSignIn,captureSession} from '../scripts/reauth.js';
import {claim,expireLeases} from '../src/jobs.js';

test('portal sessions, worker, account lock and origin blocking against PostgreSQL and a fake portal',{skip:!process.env.TEST_DATABASE_URL,timeout:90000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());
 await db.query(await readFile(new URL('../db/001.sql',import.meta.url),'utf8'));
 const portal=await startFakePortal();t.after(()=>portal.close());
 const secret=randomBytes(32).toString('hex'),port=31985,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,VAULT_KEY:randomBytes(32).toString('base64'),PORT:String(port),PORTAL_ADAPTER:'fixture',FIXTURE_PORTAL_URL:portal.url};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 // The worker starts after the server, which has applied the migrations.
 const worker=spawn(process.execPath,['src/worker.js'],{env:{...env,WORKER_POLL_MS:'100',WORKER_ID:'test-worker'},stdio:'inherit'});const stopWorker=()=>new Promise(res=>{if(worker.exitCode!==null)return res();worker.once('exit',res);worker.kill('SIGTERM');});t.after(stopWorker);
 async function req(path,{method='GET',body,status=200}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+secret,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();assert.equal(r.status,status,path+' '+JSON.stringify(data));return data;}
 const tenantId=(await req('/admin/tenants',{method:'POST',body:{name:'Portal '+randomBytes(3).toString('hex')}})).id;
 const account=(await req('/admin/accounts',{method:'POST',body:{tenantId,label:'Fixture account',username:'u',password:'p',consent:true,consentReference:'test'}})).id;
 const info=await req('/admin/portal');assert.equal(info.adapter,'fixture');assert.deepEqual(info.origins,[portal.url]);
 await req(`/admin/accounts/${account}/session/check`,{method:'POST',body:{tenantId},status:409});

 // Manual re-authentication: the test plays the person signing in; captureSession only watches.
 const adapter=loadAdapter(info.adapter,{baseUrl:info.baseUrl});const browser=await chromium.launch();t.after(()=>browser.close());
 const signIn=await openSignIn(browser,adapter),page=signIn.page;const captured=captureSession(page,adapter,{pollMs:100,timeoutMs:20000});
 await page.fill('#u',portal.username);await page.fill('#p',portal.password);await page.click('#go');
 const state=await captured;await signIn.close();
 assert.deepEqual(state.cookies.map(c=>c.name),['sid']);assert.equal(portal.beacons.length,0,'sign-in browser blocked the other origin');
 await req(`/admin/accounts/${account}/session`,{method:'PUT',body:{tenantId,storageState:{cookies:[{name:'x',value:'y',domain:'tracker.example',path:'/'}]}},status:400});
 assert.deepEqual(await req(`/admin/accounts/${account}/session`,{method:'PUT',body:{tenantId,storageState:{...state,cookies:[...state.cookies,{name:'track',value:'1',domain:'tracker.example',path:'/'}]}}}),{cookies:1,status:'unchecked'});
 const sid=state.cookies[0].value;const row=(await db.query('SELECT state_ciphertext FROM browser_sessions WHERE account_id=$1',[account])).rows[0];assert.ok(!row.state_ciphertext.includes(sid),'session stored encrypted');
 const snap=async()=>req('/admin/snapshot');assert.equal((await snap()).sessions[0].state_ciphertext,undefined);

 const waitJob=async id=>{for(let i=0;i<150;i++){const j=(await snap()).jobs.find(x=>x.id===id);if(j&&!['queued','running'].includes(j.status))return j;await sleep(100);}throw Error('job did not finish');};
 // Session check through the worker: signed in, other origin blocked, session refreshed.
 const ok=await waitJob((await req(`/admin/accounts/${account}/session/check`,{method:'POST',body:{tenantId},status:202})).jobId);
 assert.equal(ok.status,'succeeded');assert.equal((await snap()).sessions.find(x=>x.account_id===account).status,'valid');
 assert.equal(portal.beacons.length,0,'worker blocked the other origin');
 assert.deepEqual((await db.query('SELECT result FROM jobs WHERE id=$1',[ok.id])).rows[0].result,{signedIn:true,blockedOrigins:[portal.otherUrl]});
 // The portal ends the session: the next check asks for a person to sign in again.
 portal.expireAll();
 const expired=await waitJob((await req(`/admin/accounts/${account}/session/check`,{method:'POST',body:{tenantId},status:202})).jobId);
 assert.equal(expired.status,'needs_reauth');assert.equal((await snap()).sessions.find(x=>x.account_id===account).status,'needs_reauth');
 await stopWorker();

 // Account-level lock: never two running jobs for one account, whichever worker claims.
 const account2=(await req('/admin/accounts',{method:'POST',body:{tenantId,label:'Second',username:'u',password:'p',consent:true,consentReference:'test'}})).id;
 await req(`/admin/accounts/${account2}/session`,{method:'PUT',body:{tenantId,storageState:state}});
 const queue=async a=>(await req(`/admin/accounts/${a}/session/check`,{method:'POST',body:{tenantId},status:202})).jobId;
 const [a1,a2,b1]=[await queue(account),await queue(account),await queue(account2)];
 const first=await claim(db,'w1',{sandbox:false}),second=await claim(db,'w2',{sandbox:false}),third=await claim(db,'w3',{sandbox:false});
 assert.equal(first.id,a1);assert.equal(second.id,b1,'second worker skips the locked account');assert.equal(third,null,'nothing else may start');
 await assert.rejects(db.query("UPDATE jobs SET status='running' WHERE id=$1",[a2]),e=>e.code==='23505');
 // An expired lease is recorded as an unknown outcome, never re-run.
 await db.query("UPDATE jobs SET lease_until=now()-interval '1 second' WHERE id=$1",[a1]);assert.ok(await expireLeases(db)>=1);
 const lost=(await db.query('SELECT status,error FROM jobs WHERE id=$1',[a1])).rows[0];assert.deepEqual(lost,{status:'failed',error:'lease_expired: outcome unknown'});
 // Per-account queue limit.
 for(let i=0;i<4;i++)await queue(account);await req(`/admin/accounts/${account}/session/check`,{method:'POST',body:{tenantId},status:429});
 // Revoking the account deletes its session and cancels its queued jobs.
 await req(`/admin/accounts/${account}/revoke`,{method:'POST',body:{tenantId}});
 assert.equal((await db.query('SELECT count(*)::int AS n FROM browser_sessions WHERE account_id=$1',[account])).rows[0].n,0);
 assert.equal((await db.query("SELECT count(*)::int AS n FROM jobs WHERE account_id=$1 AND status='queued'",[account])).rows[0].n,0);
 await req(`/admin/accounts/${account2}/session/clear`,{method:'POST',body:{tenantId}});await req(`/admin/accounts/${account2}/session/clear`,{method:'POST',body:{tenantId},status:404});
});
