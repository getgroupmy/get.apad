// The eVP fixture types through the API in a sandbox organisation: listed with their rules, the vehicle
// check returns well-formed made-up data, drafts that break the rules are refused, and a registration
// goes through approval to a receipt.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {GetApadClient} from '../sdk/index.js';
import {validate} from '../src/portal/schema.js';
import {vehicleCheck} from '../src/portal/evp.js';

test('eVP types in a sandbox',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const secret=randomBytes(32).toString('hex'),port=31974,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'disabled',
  VAULT_KEY:randomBytes(32).toString('base64'),SANDBOX_DELAY_MS:'20',SANDBOX_POLL_MS:'100',ALERTS_ENABLED:'false',WEBHOOKS_ENABLED:'false'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 const req=async(path,body,method)=>{const r=await fetch(base+path,{method:method||(body?'POST':'GET'),headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});assert.ok(r.ok,path+' '+r.status);return r.json();};
 const sfx=randomBytes(3).toString('hex'),T=(await req('/admin/tenants',{name:'eVP '+sfx,sandbox:true})).id;
 const A=(await req('/admin/accounts',{tenantId:T,label:'IBL '+sfx})).id,X=await req('/admin/apps',{tenantId:T,name:'Client '+sfx});
 await req('/admin/grants',{tenantId:T,accountId:A,appId:X.id,permissions:['lookup','prepare','submit']},'PUT');
 const apad=new GetApadClient({baseUrl:base,apiKey:X.key});

 const types=await apad.listLookups();assert.ok(types.some(l=>l.type==='fixture.evp_vehicle_check'));
 const st=(await apad.submissionTypes()).find(s=>s.type==='fixture.evp_registration');
 assert.match(st.rules,/SYARIKAT/);assert.equal(st.payload.vehicleClass.values.length,4);assert.equal(st.payload.ownerIsDriver.type,'boolean');
 const job=await apad.lookupAndWait(A,'fixture.evp_vehicle_check',{plate:'WXY1234'},{intervalMs:100,timeoutMs:20000});
 assert.equal(job.status,'succeeded');assert.ok(validate(vehicleCheck.output,job.result).ok,JSON.stringify(job.result));// Without personal_data the owner's name is withheld; given the permission, the same result shows it.
 assert.equal(job.result.ownerName,null);assert.deepEqual(job.withheld,['ownerName']);
 assert.equal((await apad.listLookups()).find(l=>l.type==='fixture.evp_vehicle_check').output.ownerName.personal,true);
 let batchId;
 {// Batch items and the CSV are filtered the same way.
  const batch=await apad.createBatch(A,'fixture.evp_vehicle_check',[{plate:'WXY1234'}]);
  for(let i=0;i<100&&(await apad.getBatch(batch.id)).status==='running';i++)await sleep(200);
  const [item]=await apad.allBatchItems(batch.id);assert.equal(item.status,'succeeded');assert.equal(item.result.ownerName,null);assert.deepEqual(item.withheld,['ownerName']);
  assert.ok(!(await apad.getBatchResultsCsv(batch.id)).includes('SANDBOX OWNER'),'not in the CSV');
  batchId=batch.id;}
 await req('/admin/grants',{tenantId:T,accountId:A,appId:X.id,permissions:['lookup','prepare','submit','personal_data']},'PUT');
 {const [item]=await apad.allBatchItems(batchId);assert.equal(item.result.ownerName,'SANDBOX OWNER');assert.equal(item.withheld,undefined);
  assert.match(await apad.getBatchResultsCsv(batchId),/SANDBOX OWNER/);}
 {const again=await apad.getJob(job.id);assert.equal(again.result.ownerName,'SANDBOX OWNER');assert.equal(again.withheld,undefined);}
 assert.equal((await apad.lookupAndWait(A,'fixture.evp_vehicle_check',{plate:'SBX404'},{intervalMs:100})).result.found,false);
 assert.equal((await apad.lookupVehicleByPlate(A,'wxy 1234',{intervalMs:100})).status,'succeeded','lookupVehicleByPlate finds the eVP check');

 const payload={vehicleRegNo:'WXY1234',vehicleClass:'PERSENDIRIAN MOTOKAR INDIVIDU',operationalState:'Selangor',ownerName:'SANDBOX OWNER',ownerPhone:'+60123456789',applicationDate:'2026-12-01',ownerIdType:'NO KAD PENGENALAN',ownerIdNumber:'900101-14-5678',ownerIsDriver:true};
 let n=0;const draft=p=>apad.createDraft(A,{type:'fixture.evp_registration',idempotencyKey:`evp-${++n}-${sfx}`,payload:p});
 await assert.rejects(draft({...payload,ownerIdType:'SYARIKAT'}),e=>e.status===400&&e.code==='invalid_payload'&&JSON.stringify(e.body?.fields??e.fields)==='["ownerIdType","vehicleClass"]');
 await assert.rejects(draft({...payload,ownerIsDriver:false}),e=>e.status===400&&e.code==='invalid_payload');
 await assert.rejects(draft({...payload,vehicleClass:'PRIVATE'}),e=>e.status===400&&e.code==='invalid_payload');
 const s=await apad.prepareAndRequest(A,{type:'fixture.evp_registration',idempotencyKey:'evp-ok-'+sfx,payload});
 await apad.sandboxApprove(s.id,s.payloadHash);
 const done=await apad.waitForSubmission(s.id,{intervalMs:100,timeoutMs:20000});
 assert.equal(done.status,'submitted');assert.match(done.receipt.evpReference,/^EVP-TEST-\d{5}$/);
});
