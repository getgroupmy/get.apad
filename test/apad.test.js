// The apad adapter: response parsing, and the adapter driven in a real browser against a fake iSPKP
// (test/fixtures/fake-ispkp.js). The real portal is never contacted. Sample values are invented but
// follow the shape observed on the portal (docs/ISPKP-EVP-FINDINGS.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import {parseVehicleResponse,vehicleInput,vehicleOutput,JPJ_FOUND,JPJ_NOT_FOUND} from '../src/portal/apad.js';
import {validate} from '../src/portal/schema.js';
import {loadAdapter,describe} from '../src/portal/adapters.js';
import {chromium} from 'playwright';
import {isolatedContext} from '../src/portal/guard.js';
import {checkConfig} from '../src/config.js';
import {startFakeIspkp} from './fixtures/fake-ispkp.js';

const found={Response_code:JPJ_FOUND,Veh_reg_no:'ABC1234',STK_no:null,Owner_name:'TEST OWNER A/L EXAMPLE',Owner_address:'1 JALAN CONTOH 50000 KUALA LUMPUR ',
 Vehicle_make:'PRO',Vehicle_model:'X70 1.8 TGDI PREMIUM X 2WD',Chassis_no:'TESTCHASSIS0000001',Engine_no:'TESTENGINE01',Year_made:'2020',Reg_date:'2020-10-07',
 Veh_status:'C',Engine_displacement:'1799',Usage_type:'AD',Body_type:'JIP',Overall_length:'0',Seating_capacity:'5',BG1:'0',Inspection_date:null,Colour:'KEL'};

test('a found vehicle parses into the declared type, without address, chassis or engine numbers',()=>{
 const rec=parseVehicleResponse(JSON.stringify(found),'ABC1234'),v=validate(vehicleOutput,rec);
 assert.ok(v.ok,JSON.stringify(v));
 assert.deepEqual(v.value,{found:true,plate:'ABC1234',make:'PRO',model:'X70 1.8 TGDI PREMIUM X 2WD',yearMade:2020,registeredOn:'2020-10-07',status:'C',engineCc:1799,usageType:'AD',bodyType:'JIP',seats:5,colour:'KEL',ownerName:'TEST OWNER A/L EXAMPLE'});
 for(const leak of ['JALAN','TESTCHASSIS','TESTENGINE'])assert.ok(!JSON.stringify(rec).includes(leak),leak);
});

test('JPJ not-found parses as found:false',()=>{
 const body=Object.fromEntries(Object.keys(found).map(k=>[k,null]));
 const rec=parseVehicleResponse({...body,Response_code:JPJ_NOT_FOUND,Veh_reg_no:'ZQZ00000'},'ZQZ00000');
 assert.equal(rec.found,false);assert.ok(validate(vehicleOutput,rec).ok);
});

test('anything unrecognised is refused, never guessed',()=>{
 assert.throws(()=>parseVehicleResponse({...found,Response_code:'XXX999999E'},'ABC1234'),/unrecognised_response/);
 assert.throws(()=>parseVehicleResponse(found,'OTHER1'),/plate_mismatch/);
 assert.throws(()=>parseVehicleResponse('null','ABC1234'),/unrecognised_response/);
 assert.throws(()=>parseVehicleResponse('<html>','ABC1234'));
 // A date in another format fails the type and so would never be returned.
 assert.equal(validate(vehicleOutput,parseVehicleResponse({...found,Reg_date:'07/10/2020'},'ABC1234')).ok,false);
});

test('plate input follows the adapter convention',()=>{
 assert.deepEqual(Object.keys(vehicleInput),['plate']);
 for(const bad of ['abc1234','ABC 1234','A','A'.repeat(13)])assert.equal(validate(vehicleInput,{plate:bad}).ok,false,bad);
});

test('the apad adapter needs an authorisation reference and only targets the APAD portal',()=>{
 assert.throws(()=>loadAdapter('apad',{authorisation:''}),/APAD_AUTHORISATION_REF is required/);
 assert.throws(()=>loadAdapter('apad',{authorisation:'REF-1',apadBaseUrl:'https://example.org'}),/only targets/);
 assert.throws(()=>loadAdapter('apad',{authorisation:'REF-1',vehicleClass:'x"]'}),/APAD_VEHICLE_CLASS/);
 const d=describe(loadAdapter('apad',{authorisation:'REF-1'}));
 assert.equal(d.live,true);assert.equal(d.baseUrl,'https://ispkp.apad.gov.my');assert.deepEqual(d.lookups,['apad.vehicle']);assert.deepEqual(d.submissions,[]);
 assert.deepEqual(d.origins,['https://ispkp.apad.gov.my','https://www.google.com','https://www.gstatic.com']);
 const env={DATABASE_URL:'postgres://localhost/x',VAULT_KEY:Buffer.alloc(32,1).toString('base64'),PORTAL_ADAPTER:'apad'};
 assert.ok(checkConfig(env,{role:'worker'}).errors.some(e=>e.includes('APAD_AUTHORISATION_REF')));
 assert.ok(!checkConfig({...env,APAD_AUTHORISATION_REF:'REF-1'},{role:'worker'}).errors.some(e=>e.includes('APAD_AUTHORISATION_REF')));
});

test('apad.vehicle runs inside one kept page, never saves, and a page load ends the session',{timeout:60000},async t=>{
 const portal=await startFakeIspkp();t.after(()=>portal.close());
 const adapter=loadAdapter('apad',{authorisation:'TEST-REF',apadBaseUrl:portal.url}),lookup=adapter.lookups['apad.vehicle'];
 const browser=await chromium.launch();t.after(()=>browser.close());
 const guard=await isolatedContext(browser,adapter.origins);t.after(()=>guard.close());
 const page=guard.page;await page.goto(adapter.loginUrl);
 // Not signed in: the lookup says so and touches nothing.
 assert.equal(await adapter.isSignedIn(page),false);
 assert.deepEqual(await lookup.run(page,{plate:'ABC1234'}),{signedIn:false});assert.equal(portal.verifies.length,0);
 // The person signs in (the test stands in for them here; the adapter never does this).
 await page.fill('#p','x');await page.click('#go');
 assert.equal(await adapter.isSignedIn(page),true);assert.equal(await adapter.checkSession(page),true);
 const ok=async plate=>{const o=await lookup.run(page,{plate});assert.equal(o.signedIn,true);const v=validate(lookup.output,o.record);assert.ok(v.ok,plate+' '+JSON.stringify(v));return v.value;};
 // First lookup walks dashboard > IBL > EVP Registration > PRIVATE > Next; later ones reuse the step.
 const a=await ok('ABC1234');
 assert.deepEqual(a,{found:true,plate:'ABC1234',make:'PRO',model:'X70 1.8 TGDI PREMIUM X 2WD',yearMade:2020,registeredOn:'2020-10-07',status:'C',engineCc:1799,usageType:'AD',bodyType:'JIP',seats:5,colour:'KEL',ownerName:'TEST OWNER A/L EXAMPLE'});
 assert.equal(await page.locator('#cls').textContent(),'PRIVATE');
 assert.equal((await ok('XYZ88')).make,'MIN');
 assert.equal((await ok('ZQZ00000')).found,false);
 // Replies the adapter does not recognise are errors, and the dialog is still closed afterwards.
 await assert.rejects(lookup.run(page,{plate:'ODD1'}),/unrecognised_response/);
 await assert.rejects(lookup.run(page,{plate:'WRONG1'}),/plate_mismatch/);
 assert.equal(await page.locator('mat-dialog-container').count(),0);
 assert.equal((await ok('ABC1234')).found,true);
 // The portal signs the person out (idle timer): the next lookup says so and sends nothing.
 assert.equal((await ok('SIGNOUT1')).found,false);const sent=portal.verifies.length;
 assert.deepEqual(await lookup.run(page,{plate:'ABC1234'}),{signedIn:false});assert.equal(portal.verifies.length,sent);
 await page.fill('#p','x');await page.click('#go');assert.equal((await ok('XYZ88')).found,true);
 // A page load signs you out, as on the real portal.
 await page.reload();assert.equal(await adapter.isSignedIn(page),false);
 assert.equal(portal.saves,0,'Save was never clicked');
 assert.deepEqual(guard.blocked,[]);
});
