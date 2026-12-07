import test from 'node:test';
import assert from 'node:assert/strict';
import {errorCode,entryFor,parseFilters} from '../src/request-log.js';

test('error code: only our own codes from JSON bodies',()=>{
 assert.equal(errorCode('{"error":"quota_exceeded","quota":{}}'),'quota_exceeded');
 for(const p of ['{"error":"Some Message"}','{"error":42}','not json','{"ok":true}',null,'{"error":"'+'a'.repeat(5000)+'"}'])assert.equal(errorCode(p),null,String(p).slice(0,30));
});

test('entries: route pattern and the id in the path, never the raw path or query',()=>{
 const id='0F8FAD5B-D9CB-469F-A165-70867728950E';
 const r={apiLog:{tenantId:'t',appId:'a',address:'203.0.113.7',oldKey:true,error:'forbidden'},method:'POST',params:{id},routeOptions:{url:'/v1/accounts/:id/lookup'},id:'req-1',url:'/v1/accounts/x/lookup?plate=AB1234'};
 const e=entryFor(r,{statusCode:403,elapsedTime:12.6});
 assert.deepEqual(e,{tenantId:'t',appId:'a',method:'POST',route:'/v1/accounts/:id/lookup',resourceId:id.toLowerCase(),status:403,error:'forbidden',address:'203.0.113.7',oldKey:true,durationMs:13,requestId:'req-1'});
 assert.ok(!JSON.stringify(e).includes('AB1234'));
 // A parameter that is not an id (say a plate typed into the path) is not kept.
 assert.equal(entryFor({...r,params:{id:'AB1234'}},{statusCode:400,elapsedTime:1}).resourceId,null);
 assert.equal(entryFor({...r,routeOptions:{}},{statusCode:404,elapsedTime:1}).route,'(unknown route)');
 assert.equal(entryFor({...r,apiLog:{...r.apiLog,error:'x'}},{statusCode:200,elapsedTime:1}).error,null,'no error on success');
 assert.equal(entryFor({...r,apiLog:undefined},{statusCode:200}),null,'not a known client');
});

test('rate-limited requests: at most one entry a minute per client',()=>{
 const seen=new Map(),r=a=>({apiLog:{tenantId:'t',appId:a,error:'rate_limited'},method:'GET',params:{},routeOptions:{url:'/v1/lookups'},id:'x'}),p={statusCode:429,elapsedTime:1};
 assert.ok(entryFor(r('a'),p,seen,1000));assert.equal(entryFor(r('a'),p,seen,30000),null);assert.ok(entryFor(r('b'),p,seen,30000));assert.ok(entryFor(r('a'),p,seen,61000));
 assert.ok(entryFor({...r('a'),apiLog:{tenantId:'t',appId:'a',error:'queue_full'}},p,seen,61001),'other 429s are always logged');
});

test('filters',()=>{
 assert.deepEqual(parseFilters({}),{limit:50,before:null,outcome:'all',code:null,appId:null});
 assert.deepEqual(parseFilters({limit:'10',before:'123',outcome:'errors',error:'ip_not_allowed',appId:'0f8fad5b-d9cb-469f-a165-70867728950e'},{withApp:true}),
  {limit:10,before:'123',outcome:'errors',code:'ip_not_allowed',appId:'0f8fad5b-d9cb-469f-a165-70867728950e'});
 assert.equal(parseFilters({appId:'nope'}).appId,null,'clients cannot filter by another client');
 for(const q of [{limit:'0'},{limit:'201'},{limit:'x'},{before:'0'},{before:'-1'},{before:'1e3'},{outcome:'bad'},{error:'Bad Code'}])assert.ok(parseFilters(q).invalid,JSON.stringify(q));
 assert.ok(parseFilters({appId:'nope'},{withApp:true}).invalid);
});
