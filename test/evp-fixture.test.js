// The eVP fixture types driven in a real browser against the fake portal (no database): the vehicle
// check reads only its declared fields, and registration is saved, refused or found again by reference.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {startFakePortal} from './fixtures/fake-portal.js';
import {loadAdapter} from '../src/portal/adapters.js';
import {validate} from '../src/portal/schema.js';
import {isolatedContext} from '../src/portal/guard.js';
import {openSignIn,captureSession} from '../scripts/reauth.js';

test('fixture eVP vehicle check and registration',{timeout:90000},async t=>{
 const portal=await startFakePortal();t.after(()=>portal.close());
 const adapter=loadAdapter('fixture',{baseUrl:portal.url}),check=adapter.lookups['fixture.evp_vehicle_check'],reg=adapter.submissions['fixture.evp_registration'];
 const browser=await chromium.launch();t.after(()=>browser.close());
 const s=await openSignIn(browser,adapter);const cap=captureSession(s.page,adapter,{pollMs:100,timeoutMs:20000});
 await s.page.fill('#u',portal.username);await s.page.fill('#p',portal.password);await s.page.click('#go');const state=await cap;await s.close();
 const inCtx=async(fn,st=state)=>{const g=await isolatedContext(browser,adapter.origins,{storageState:st});try{return await fn(g.page);}finally{await g.close();}};
 const verify=(vehicleRegNo,st)=>inCtx(p=>check.run(p,{vehicleRegNo}),st);
 const ok=async plate=>{const o=await verify(plate);assert.equal(o.signedIn,true);const v=validate(check.output,o.record);assert.ok(v.ok,plate+' '+JSON.stringify(v));return v.value;};

 assert.deepEqual(await ok('TST1001'),{found:true,vehicleRegNo:'TST1001',make:'PRO',model:'TEST SEDAN 1.6',yearMade:2021,engineCc:1597,regDate:'2021-03-15',bodyType:'MKR',usageType:'AB',seatingCapacity:5,ownerName:'ALICE TAN',classGroup:'MOTOKAR'});
 assert.equal((await ok('TST2002')).classGroup,'JIP_VAN');
 assert.equal((await ok('TST3003')).classGroup,null,'unmapped body type: no guess');
 const none=await ok('NOPE1');assert.equal(none.found,false);assert.equal(none.ownerName,null);
 const broken=await verify('EVPBROKEN');assert.deepEqual(validate(check.output,broken.record).fields,['yearMade'],'a page it cannot read is never returned');
 assert.deepEqual(await verify('TST1001',{cookies:[],origins:[]}),{signedIn:false});
 const seen=JSON.stringify(await ok('TST1001'));for(const x of ['JALAN','TESTCHASSIS','TESTENG'])assert.ok(!seen.includes(x),x+' is not read');

 const payload={vehicleRegNo:'TST1001',vehicleClass:'PERSENDIRIAN MOTOKAR INDIVIDU',operationalState:'Selangor',ownerName:'Alice Tan',ownerPhone:'+60123456789',applicationDate:'2026-12-01',ownerIdType:'NO KAD PENGENALAN',ownerIdNumber:'900101-14-5678',ownerIsDriver:true};
 const submit=(p,reference,st)=>inCtx(pg=>reg.submit(pg,p,{reference}),st);
 const r1=await submit(payload,'ref-evp-1');assert.deepEqual(r1,{signedIn:true,outcome:'accepted',receipt:{evpReference:'EVP-TEST-00001'}});assert.ok(validate(reg.receipt,r1.receipt).ok);
 const saved=portal.evps[0];assert.deepEqual([saved.regno,saved.cls,saved.state,saved.owner,saved.phone,saved.date,saved.idtype,saved.idno,saved.yourref],['TST1001','PERSENDIRIAN MOTOKAR INDIVIDU','Selangor','Alice Tan','+60123456789','2026-12-01','NO KAD PENGENALAN','900101-14-5678','ref-evp-1']);
 assert.deepEqual(await submit(payload,'ref-evp-2'),{signedIn:true,outcome:'rejected',reason:'duplicate_vehicle'});
 assert.deepEqual(await submit({...payload,vehicleRegNo:'TST2002',vehicleClass:'PSDN JIP/VAN/ BAS/KVN SYARIKAT',ownerIdType:'SYARIKAT',ownerName:'Someone Else'},'ref-evp-3'),{signedIn:true,outcome:'rejected',reason:'name_mismatch'});
 assert.deepEqual(await submit({...payload,vehicleRegNo:'TST2002',vehicleClass:'PSDN MOTOKAR SYARIKAT',ownerIdType:'SYARIKAT',ownerName:'Syarikat Ujian Sdn. Bhd.'},'ref-evp-4'),{signedIn:true,outcome:'rejected',reason:'invalid_body_type'});
 assert.deepEqual(await submit({...payload,vehicleRegNo:'NOPE1'},'ref-evp-5'),{signedIn:true,outcome:'rejected',reason:'jpj_check_failed'});
 assert.equal(portal.evps.length,1,'refusals record nothing');
 assert.deepEqual(await submit(payload,'ref-evp-6',{cookies:[],origins:[]}),{signedIn:false});
 assert.deepEqual(await inCtx(p=>reg.reconcile(p,{reference:'ref-evp-1'})),{signedIn:true,found:true,receipt:{evpReference:'EVP-TEST-00001'}});
 assert.deepEqual(await inCtx(p=>reg.reconcile(p,{reference:'ref-evp-2'})),{signedIn:true,found:false});
 assert.equal(portal.beacons.length,0,'other origin never contacted');
});
