import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {GetApadClient,GetApadError,payloadHash,canonicalJson,verifyWebhook,normalizePlate} from '../sdk/index.js';
import {payloadHash as serverHash,canonicalJson as serverCanonical} from '../src/portal/schema.js';
import {sign} from '../src/webhooks.js';

test('payload hash and canonical JSON match the gateway exactly',()=>{
 for(const v of [{b:1,a:{d:[3,{z:1,y:'é'}],c:null}},{applicant:'Alice Tan',vehicles:3,startDate:'2027-01-01'},[],'x',0,true])
  {assert.equal(canonicalJson(v),serverCanonical(v));assert.equal(payloadHash(v),serverHash(v));}
});

test('webhook verification accepts gateway signatures and nothing else',()=>{
 const body=JSON.stringify({id:'d-1',event:'webhook.test',createdAt:'x',data:{}});
 const h={'x-getapad-signature':sign(body,['new','old']),'x-getapad-delivery':'d-1'};
 assert.equal(verifyWebhook(h,body,'new').id,'d-1');assert.equal(verifyWebhook(h,Buffer.from(body),'old').event,'webhook.test');
 assert.equal(verifyWebhook(new Headers(h),body,['other','new']).id,'d-1');
 for(const [hh,b,s] of [[h,body,'wrong'],[h,body+' ','new'],[{...h,'x-getapad-delivery':'d-2'},body,'new'],[{},body,'new'],[{'x-getapad-signature':sign(body,['new'],Math.floor(Date.now()/1000)-600)},body,'new']])
  assert.throws(()=>verifyWebhook(hh,b,s),e=>e instanceof GetApadError&&e.code==='invalid_signature');
});

test('client: https only, key hidden, 429 retried after Retry-After, other errors typed',async()=>{
 assert.throws(()=>new GetApadClient({baseUrl:'http://gateway.example.org',apiKey:'k'}),/https/);
 assert.throws(()=>new GetApadClient({baseUrl:'https://gateway.example.org'}),/apiKey/);
 const calls=[];let n=0;
 const fake=async(url,init)=>{calls.push({url,init});n++;
  if(n===1)return new Response(JSON.stringify({error:'rate_limited'}),{status:429,headers:{'Retry-After':'1'}});
  if(n===2)return new Response(JSON.stringify([{id:'a',label:'A',scopes:['lookup']}]),{status:200});
  return new Response(JSON.stringify({error:'invalid_input',fields:['reference']}),{status:400});};
 const c=new GetApadClient({baseUrl:'https://gateway.example.org/',apiKey:'secret-key',fetch:fake});
 assert.ok(!JSON.stringify(c).includes('secret-key')&&!Object.keys(c).includes('apiKey'));
 const t0=Date.now();assert.deepEqual(await c.listAccounts(),[{id:'a',label:'A',scopes:['lookup']}]);assert.ok(Date.now()-t0>=900,'waited for Retry-After');
 assert.equal(calls[0].url,'https://gateway.example.org/v1/accounts');assert.equal(calls[0].init.headers.Authorization,'Bearer secret-key');
 await assert.rejects(c.lookup('a/../x','fixture.record',{}),e=>e.status===400&&e.code==='invalid_input'&&e.fields[0]==='reference');
 assert.equal(calls[2].url,'https://gateway.example.org/v1/accounts/a%2F..%2Fx/lookup','path segments are encoded');
 assert.deepEqual(JSON.parse(calls[2].init.body),{type:'fixture.record',input:{}});
 // A queue-full 429 is not a rate limit and is not retried.
 const once=new GetApadClient({baseUrl:'http://127.0.0.1:1',apiKey:'k',fetch:async()=>new Response(JSON.stringify({error:'queue_full'}),{status:429})});
 await assert.rejects(once.lookup('a','t',{}),e=>e.code==='queue_full');
});

test('OpenAPI spec covers exactly the /v1 routes the server registers',async()=>{
 const spec=JSON.parse(await readFile(new URL('../docs/openapi.json',import.meta.url),'utf8'));
 const server=await readFile(new URL('../src/server.js',import.meta.url),'utf8');
 const norm=p=>p.replace(/\{[^}]+\}|:[A-Za-z]+/g,'{}');
 const routes=new Set([...server.matchAll(/api\.(get|post|put|delete)\('(\/v1\/[^']+)'/g)].map(m=>m[1]+' '+norm(m[2])).filter(r=>!r.endsWith('/openapi.json')));
 const documented=new Set(Object.entries(spec.paths).flatMap(([p,ops])=>Object.keys(ops).map(m=>m+' '+norm(p))));
 assert.deepEqual([...routes].sort(),[...documented].sort());
 // Every $ref resolves; every path parameter is declared.
 const refs=JSON.stringify(spec).match(/"#\/components\/schemas\/[A-Za-z]+"/g).map(r=>r.slice(22,-1));
 for(const r of refs)assert.ok(spec.components.schemas[r],r);
 for(const [p,ops] of Object.entries(spec.paths))for(const op of Object.values(ops)){const names=[...p.matchAll(/\{([^}]+)\}/g)].map(m=>m[1]);assert.deepEqual((op.parameters||[]).filter(x=>x.in==='path').map(x=>x.name),names,p);}
});

test('plate numbers are normalised and the plate lookup is found by its input',async()=>{
 assert.equal(normalizePlate(' wxy 1234 '),'WXY1234');assert.equal(normalizePlate('jkl-88'),'JKL88');
 for(const bad of ['','W','A'.repeat(13),'AB/12',null])assert.throws(()=>normalizePlate(bad),e=>e.code==='invalid_plate');
 const s=v=>({type:'string',...v});
 const client=lookups=>{const sent=[];return {sent,c:new GetApadClient({baseUrl:'https://gw.example.org',apiKey:'k',fetch:async(url,o)=>{
  const p=new URL(url).pathname;sent.push(o.method+' '+p+(o.body?' '+o.body:''));
  const body=p==='/v1/lookups'?lookups:p.endsWith('/lookup')?{jobId:'j1',status:'queued'}:{id:'j1',status:'succeeded',result:{found:true}};
  return new Response(JSON.stringify(body),{status:p.endsWith('/lookup')?202:200,headers:{'Content-Type':'application/json'}});}})};};
 const record={type:'x.record',input:{reference:s()}},plate={type:'x.vehicle',input:{plate:s()}},plate2={type:'x.vehicle2',input:{plate:s()}},mixed={type:'x.mixed',input:{plate:s(),state:s()}};
 const one=client([record,plate,mixed]);assert.equal((await one.c.lookupVehicleByPlate('acc','abc 12')).status,'succeeded');
 assert.deepEqual(one.sent.slice(0,2),['GET /v1/lookups','POST /v1/accounts/acc/lookup {"type":"x.vehicle","input":{"plate":"ABC12"}}']);
 await assert.rejects(client([record]).c.lookupVehicleByPlate('acc','ABC12'),e=>e.code==='no_plate_lookup');
 await assert.rejects(client([plate,plate2]).c.lookupVehicleByPlate('acc','ABC12'),e=>e.code==='several_plate_lookups');
 const chosen=client([plate,plate2]);await chosen.c.lookupVehicleByPlate('acc','ABC12',{type:'x.vehicle2'});assert.match(chosen.sent[0],/^POST .*x\.vehicle2/,'an explicit type skips discovery');
});

test('lookupPlates normalises every plate first and sends one batch; CSV comes back as text',async()=>{
 const sent=[];const c=new GetApadClient({baseUrl:'https://gw.example.org',apiKey:'k',fetch:async(url,o)=>{
  const u=new URL(url);sent.push(o.method+' '+u.pathname+u.search+(o.body?' '+o.body:''));
  if(u.pathname==='/v1/lookups')return new Response(JSON.stringify([{type:'x.vehicle',input:{plate:{type:'string'}}}]),{headers:{'Content-Type':'application/json'}});
  if(u.pathname.endsWith('.csv'))return new Response('index,status\r\n0,succeeded\r\n',{headers:{'Content-Type':'text/csv'}});
  return new Response(JSON.stringify({id:'b1',status:'running',total:2}),{status:202,headers:{'Content-Type':'application/json'}});}});
 await assert.rejects(c.lookupPlates('acc',['WXY 1234','bad plate!']),e=>e.code==='invalid_plate'&&e.index===1);
 assert.equal(sent.length,0,'nothing sent when a plate is invalid');
 assert.equal((await c.lookupPlates('acc',new Set(['wxy 1234','JKL-88']),{idempotencyKey:'order-0001'})).id,'b1');
 assert.deepEqual(sent,['GET /v1/lookups','POST /v1/accounts/acc/batches {"type":"x.vehicle","items":[{"plate":"WXY1234"},{"plate":"JKL88"}],"idempotencyKey":"order-0001"}']);
 assert.equal(await c.getBatchResultsCsv('b1'),'index,status\r\n0,succeeded\r\n');
 await c.getBatchItems('b 1',{offset:5,limit:10});assert.equal(sent.at(-1),'GET /v1/batches/b%201/items?offset=5&limit=10');
});
