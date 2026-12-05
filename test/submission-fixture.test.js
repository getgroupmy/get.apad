// Fixture tests for the submission adapter: real browser, fake portal, no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {startFakePortal} from './fixtures/fake-portal.js';
import {loadAdapter} from '../src/portal/adapters.js';
import {validate,payloadHash,canonicalJson} from '../src/portal/schema.js';
import {isolatedContext} from '../src/portal/guard.js';
import {openSignIn,captureSession} from '../scripts/reauth.js';

test('payload hashes ignore key order and change with any value',()=>{
 assert.equal(canonicalJson({b:[{d:1,c:2}],a:null}),'{"a":null,"b":[{"c":2,"d":1}]}');
 assert.equal(payloadHash({x:1,y:'a'}),payloadHash({y:'a',x:1}));assert.notEqual(payloadHash({x:1}),payloadHash({x:2}));
 assert.match(payloadHash({}),/^[0-9a-f]{64}$/);
});

test('fixture.application submit and reconcile',{timeout:60000},async t=>{
 const portal=await startFakePortal();t.after(()=>portal.close());
 const adapter=loadAdapter('fixture',{baseUrl:portal.url}),def=adapter.submissions['fixture.application'];
 const browser=await chromium.launch();t.after(()=>browser.close());
 const s=await openSignIn(browser,adapter);const cap=captureSession(s.page,adapter,{pollMs:100,timeoutMs:20000});
 await s.page.fill('#u',portal.username);await s.page.fill('#p',portal.password);await s.page.click('#go');const state=await cap;await s.close();
 const inCtx=async(fn,st=state)=>{const g=await isolatedContext(browser,adapter.origins,{storageState:st});try{return await fn(g.page);}finally{await g.close();}};
 const payload={applicant:'Alice Tan',vehicles:3,startDate:'2027-01-01'};
 assert.ok(validate(def.payload,payload).ok);
 for(const bad of [{...payload,vehicles:0},{...payload,applicant:'<script>'},{...payload,startDate:'2027-13-01'}])assert.equal(validate(def.payload,bad).ok,false);

 const ok=await inCtx(p=>def.submit(p,payload,{reference:'ref-1'}));
 assert.deepEqual(ok,{signedIn:true,outcome:'accepted',receipt:{receiptNumber:'APP-00001'}});assert.ok(validate(def.receipt,ok.receipt).ok);
 assert.deepEqual(portal.applications.map(a=>a.yourref),['ref-1']);
 assert.deepEqual(await inCtx(p=>def.submit(p,{...payload,applicant:'REJECT'},{reference:'ref-2'})),{signedIn:true,outcome:'rejected',reason:'invalid_applicant'});
 assert.deepEqual(await inCtx(p=>def.reconcile(p,{reference:'ref-1'})),{signedIn:true,found:true,receipt:{receiptNumber:'APP-00001'}});
 assert.deepEqual(await inCtx(p=>def.reconcile(p,{reference:'ref-2'})),{signedIn:true,found:false});
 // Signed out: the form is never reached, so nothing is sent.
 assert.deepEqual(await inCtx(p=>def.submit(p,payload,{reference:'ref-3'}),{cookies:[],origins:[]}),{signedIn:false});
 assert.deepEqual(await inCtx(p=>def.reconcile(p,{reference:'ref-1'}),{cookies:[],origins:[]}),{signedIn:false});
 assert.equal(portal.applications.length,1,'only the accepted application was recorded');
});
