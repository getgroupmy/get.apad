// Fixture tests for the typed lookup adapter: real browser, fake portal, no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {startFakePortal} from './fixtures/fake-portal.js';
import {loadAdapter} from '../src/portal/adapters.js';
import {validate} from '../src/portal/schema.js';
import {openSignIn,captureSession} from '../scripts/reauth.js';
import {isolatedContext} from '../src/portal/guard.js';

test('fixture.record lookups parse into the declared type',{timeout:60000},async t=>{
 const portal=await startFakePortal();t.after(()=>portal.close());
 const adapter=loadAdapter('fixture',{baseUrl:portal.url}),lookup=adapter.lookups['fixture.record'];
 const browser=await chromium.launch();t.after(()=>browser.close());
 const signIn=await openSignIn(browser,adapter),page=signIn.page;const cap=captureSession(page,adapter,{pollMs:100,timeoutMs:20000});
 await page.fill('#u',portal.username);await page.fill('#p',portal.password);await page.click('#go');
 const storageState=await cap;await signIn.close();
 const run=async(reference,state=storageState)=>{const g=await isolatedContext(browser,adapter.origins,{storageState:state});try{return await lookup.run(g.page,{reference});}finally{await g.close();}};
 const ok=async ref=>{const o=await run(ref);assert.equal(o.signedIn,true);const v=validate(lookup.output,o.record);assert.ok(v.ok,ref+' '+JSON.stringify(v));return v.value;};

 assert.deepEqual(await ok('ABC-123'),{found:true,reference:'ABC-123',status:'active',validUntil:'2027-01-31'});
 assert.deepEqual(await ok('OLD-1'),{found:true,reference:'OLD-1',status:'expired',validUntil:'2025-06-30'});
 assert.deepEqual(await ok('NEW-9'),{found:true,reference:'NEW-9',status:'pending',validUntil:null});
 assert.deepEqual(await ok('NOPE-0'),{found:false,reference:'NOPE-0',status:null,validUntil:null});
 // A page the adapter cannot fully understand yields a record that fails its type: never returned.
 const broken=await run('BROKEN');assert.equal(broken.signedIn,true);assert.deepEqual(validate(lookup.output,broken.record),{ok:false,fields:['status','validUntil']});
 // Without a session the portal shows its sign-in page and the lookup says so.
 assert.deepEqual(await run('ABC-123',{cookies:[],origins:[]}),{signedIn:false});
 // Input is validated before it can reach the portal.
 for(const bad of ['abc','A'.repeat(21),'ABC 123','../x'])assert.equal(validate(lookup.input,{reference:bad}).ok,false,bad);
 assert.equal(portal.beacons.length,0,'other origin never contacted');
});

test('fixture.vehicle plate lookups parse into the declared type',{timeout:60000},async t=>{
 const portal=await startFakePortal();t.after(()=>portal.close());
 const adapter=loadAdapter('fixture',{baseUrl:portal.url}),lookup=adapter.lookups['fixture.vehicle'];
 assert.deepEqual(Object.keys(lookup.input),['plate'],'plate lookups take exactly {plate}');
 const browser=await chromium.launch();t.after(()=>browser.close());
 const signIn=await openSignIn(browser,adapter),page=signIn.page;const cap=captureSession(page,adapter,{pollMs:100,timeoutMs:20000});
 await page.fill('#u',portal.username);await page.fill('#p',portal.password);await page.click('#go');
 const storageState=await cap;await signIn.close();
 const run=async(plate,state=storageState)=>{const g=await isolatedContext(browser,adapter.origins,{storageState:state});try{return await lookup.run(g.page,{plate});}finally{await g.close();}};
 const ok=async plate=>{const o=await run(plate);assert.equal(o.signedIn,true);const v=validate(lookup.output,o.record);assert.ok(v.ok,plate+' '+JSON.stringify(v));return v.value;};

 assert.deepEqual(await ok('WXY1234'),{found:true,plate:'WXY1234',status:'active',validUntil:'2027-03-31',vehicleType:'Bus'});
 assert.deepEqual(await ok('JKL88'),{found:true,plate:'JKL88',status:'expired',validUntil:'2025-12-31',vehicleType:'Taxi'});
 assert.deepEqual(await ok('ZZZ9'),{found:false,plate:'ZZZ9',status:null,validUntil:null,vehicleType:null});
 assert.deepEqual(await run('WXY1234',{cookies:[],origins:[]}),{signedIn:false});
 // Unnormalised plates are refused by the gateway; the SDK normalises them before sending.
 for(const bad of ['wxy1234','WXY 1234','WXY-1234','W','A'.repeat(13)])assert.equal(validate(lookup.input,{plate:bad}).ok,false,bad);
 assert.equal(portal.beacons.length,0,'other origin never contacted');
});
