// The client library and example webhook receiver end to end: gateway, worker and the fake portal.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {chromium} from 'playwright';
import {resetSignInLimits} from './fixtures/limits.js';
import {startFakePortal} from './fixtures/fake-portal.js';
import {loadAdapter} from '../src/portal/adapters.js';
import {openSignIn,captureSession} from '../scripts/reauth.js';
import {GetApadClient,GetApadError} from '../sdk/index.js';
import {createWebhookReceiver} from '../examples/webhook-receiver.js';

test('SDK lookups, plate lookups, submissions and verified webhooks against PostgreSQL and a fake portal',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const portal=await startFakePortal();t.after(()=>portal.close());
 const secret=randomBytes(32).toString('hex'),port=31997,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,VAULT_KEY:randomBytes(32).toString('base64'),PORT:String(port),PORTAL_ADAPTER:'fixture',FIXTURE_PORTAL_URL:portal.url,
  MFA_REQUIRED:'false',SUBMISSIONS_ENABLED:'true',WEBHOOK_ALLOW_INSECURE_LOOPBACK:'true',WEBHOOK_POLL_MS:'100',WEBHOOK_RETRY_BASE_MS:'300'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 const worker=spawn(process.execPath,['src/worker.js'],{env:{...env,WORKER_POLL_MS:'100',WORKER_ID:'sdk-worker'},stdio:'inherit'});
 t.after(()=>new Promise(res=>{if(worker.exitCode!==null)return res();worker.once('exit',res);worker.kill('SIGTERM');}));
 async function req(path,{method='GET',body,status=200,key=secret}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();assert.equal(r.status,status,method+' '+path+' '+JSON.stringify(data));return data;}
 const waitFor=async(fn,what)=>{for(let i=0;i<200;i++){const v=await fn();if(v)return v;await sleep(100);}assert.fail('timed out waiting for '+what);};

 // The spec is public and describes this gateway.
 const spec=await fetch(base+'/v1/openapi.json');assert.equal(spec.status,200);assert.equal((await spec.json()).openapi,'3.1.0');

 // Set-up through the admin API: tenant, account with a portal session, one client with everything.
 const sfx=randomBytes(3).toString('hex'),tenantId=(await req('/admin/tenants',{method:'POST',body:{name:'SDK '+sfx}})).id;
 const account=(await req('/admin/accounts',{method:'POST',body:{tenantId,label:'SDK account',username:'u',password:'p',consent:true,consentReference:'test'}})).id;
 const app=await req('/admin/apps',{method:'POST',body:{tenantId,name:'SDK client'}}),bare=await req('/admin/apps',{method:'POST',body:{tenantId,name:'SDK no access'}});
 await req('/admin/grants',{method:'PUT',body:{tenantId,accountId:account,appId:app.id,permissions:['lookup','prepare','submit','personal_data']}});
 const password='long-test-password-'+sfx;await req('/admin/users',{method:'POST',body:{username:'op-'+sfx,password,role:'operator',tenantId}});
 const operator=(await req('/admin/session/login',{method:'POST',key:'',body:{username:'op-'+sfx,password}})).token;
 const adapter=loadAdapter('fixture',{baseUrl:portal.url});const browser=await chromium.launch();t.after(()=>browser.close());
 {const s=await openSignIn(browser,adapter);const cap=captureSession(s.page,adapter,{pollMs:100,timeoutMs:20000});await s.page.fill('#u',portal.username);await s.page.fill('#p',portal.password);await s.page.click('#go');const st=await cap;await s.close();await req(`/admin/accounts/${account}/session`,{method:'PUT',body:{tenantId,storageState:st}});}

 // Webhooks go to the example receiver, which verifies each one.
 // The secret is issued when the URL is first set, so the receiver starts on a free port first.
 const events=[],secrets=[];
 const rx=createWebhookReceiver({secrets,onEvent:e=>events.push(e)});
 await new Promise(r=>rx.listen(0,'127.0.0.1',r));t.after(()=>rx.close());
 const hookUrl='http://127.0.0.1:'+rx.address().port+'/hooks';
 secrets.push((await req(`/admin/apps/${app.id}/webhook`,{method:'PUT',body:{tenantId,url:hookUrl}})).secret);
 // A forged notice is refused by the receiver.
 const forged=await fetch(hookUrl,{method:'POST',headers:{'X-GetApad-Signature':'t=1,v1=00','X-GetApad-Delivery':'x'},body:'{}'});assert.equal(forged.status,401);

 const apad=new GetApadClient({baseUrl:base,apiKey:app.key});
 assert.ok(!JSON.stringify(apad).includes(app.key),'key not serialised');
 assert.deepEqual((await apad.listAccounts()).map(a=>a.id),[account]);
 assert.deepEqual((await apad.listLookups()).map(l=>l.type),['fixture.record','fixture.evp_vehicle_check']);

 const rec=await apad.lookupAndWait(account,'fixture.record',{reference:'ABC-123'},{intervalMs:200});
 assert.equal(rec.status,'succeeded');assert.deepEqual(rec.result,{found:true,reference:'ABC-123',status:'active',validUntil:'2027-01-31'});

 // Vehicle data by plate: the SDK normalises the plate and finds the plate lookup itself.
 const car=await apad.lookupVehicleByPlate(account,' wxy 1234',{intervalMs:200});
 assert.equal(car.status,'succeeded');assert.deepEqual(car.result,{found:true,plate:'WXY1234',make:'HIN',model:'TEST BUS',yearMade:2019,registeredOn:'2019-02-14',status:'A',engineCc:7961,usageType:'AB',bodyType:'BAS',seats:40,colour:'PTH',ownerName:'ALICE TAN',classGroup:null});
 const missing=await apad.lookupVehicleByPlate(account,'zz-9',{type:'fixture.evp_vehicle_check',intervalMs:200});assert.equal(missing.result.found,false);
 assert.ok(portal.lookups.includes('evp:WXY1234')&&portal.lookups.includes('evp:ZZ9'));
 await assert.rejects(apad.lookupVehicleByPlate(account,'!'),e=>e instanceof GetApadError&&e.code==='invalid_plate');
 await assert.rejects(apad.lookup(account,'fixture.evp_vehicle_check',{plate:'wxy 1234'}),e=>e.status===400);
 // Typed errors for missing access.
 await assert.rejects(new GetApadClient({baseUrl:base,apiKey:bare.key}).lookupVehicleByPlate(account,'WXY1234'),e=>e.status===403);
 await assert.rejects(new GetApadClient({baseUrl:base,apiKey:'gak_wrong'}).listAccounts(),e=>e.status===401);

 // Submission: draft and request with the hash check, approval by a named operator, then the receipt.
 const payload={applicant:'Alice Tan',vehicles:3,startDate:'2027-01-01'};
 const asked=await apad.prepareAndRequest(account,{type:'fixture.application',idempotencyKey:'sdk-'+sfx,payload});
 assert.equal(asked.status,'pending_approval');
 const again=await apad.createDraft(account,{type:'fixture.application',idempotencyKey:'sdk-'+sfx,payload});assert.equal(again.id,asked.id,'idempotent');
 await req(`/admin/submissions/${asked.id}/approve`,{method:'POST',key:operator,status:202,body:{tenantId,payloadHash:asked.payloadHash}});
 const done=await apad.waitForSubmission(asked.id,{intervalMs:500,timeoutMs:60000});
 assert.equal(done.status,'submitted');assert.ok(done.receipt?.receiptNumber);

 // The receiver got verified notices for both kinds of work, ids and statuses only.
 await waitFor(()=>events.some(e=>e.event==='submission.updated'&&e.data.submissionId===asked.id&&e.data.status==='submitted'),'submitted event');
 await waitFor(()=>events.some(e=>e.event==='lookup.finished'&&e.data.jobId===car.id),'lookup event');
 assert.ok(!JSON.stringify(events).includes('Alice')&&!JSON.stringify(events).includes('WXY1234'),'no payloads or results in webhooks');
 assert.equal(new Set(events.map(e=>e.id)).size,events.length,'each delivery handled once');
});
