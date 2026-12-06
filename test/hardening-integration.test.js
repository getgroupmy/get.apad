import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import http from 'node:http';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';

const url=process.env.TEST_DATABASE_URL;
function start(port,env,{capture=false}={}){
 const p=spawn(process.execPath,['src/server.js'],{env:{...process.env,DATABASE_URL:url,PORT:String(port),MFA_REQUIRED:'false',WEBHOOKS_ENABLED:'false',...env},stdio:capture?['ignore','pipe','pipe']:'inherit'});
 const out={text:''};if(capture){p.stdout.on('data',d=>out.text+=d);p.stderr.on('data',d=>out.text+=d);}
 return {p,out,stop:()=>new Promise(res=>{if(p.exitCode!==null)return res();p.once('exit',res);p.kill('SIGTERM');})};
}
async function ready(base){for(let i=0;i<100;i++){try{if((await fetch(base+'/ready')).ok)return true;}catch{}await sleep(100);}return false;}

test('limits shared across instances, request ids, error codes, safe logs and housekeeping',{skip:!url,timeout:60000},async t=>{
 const db=new pg.Pool({connectionString:url});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),env={ADMIN_TOKEN:secret,VAULT_KEY:randomBytes(32).toString('base64'),TRUST_PROXY:'127.0.0.1',LOG_LEVEL:'info',HOUSEKEEPING_MS:'300'};
 const a=start(31993,env,{capture:true}),b=start(31994,env);t.after(()=>a.stop());t.after(()=>b.stop());
 const A='http://127.0.0.1:31993',B='http://127.0.0.1:31994';assert.ok(await ready(A)&&await ready(B),'both instances start');
 const req=(base,path,{method='GET',body,key=secret,headers={}}={})=>fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body!==undefined?{'Content-Type':'application/json'}:{}),...headers},...(body!==undefined?{body:typeof body==='string'?body:JSON.stringify(body)}:{})});
 const tenantId=(await (await req(A,'/admin/tenants',{method:'POST',body:{name:'Hardening'}})).json()).id;
 const app=await (await req(A,'/admin/apps',{method:'POST',body:{tenantId,name:'Limited'}})).json();

 // App key: one bucket of 30 shared by both instances.
 let ok=0,limited=null;
 for(let i=0;i<40&&!limited;i++){const r=await req(i%2?A:B,'/v1/accounts',{key:app.key});if(r.status===200)ok++;else if(r.status===429)limited=r;}
 assert.ok(limited,'limited');assert.ok(ok>=30&&ok<=31,'about 30 requests pass across both instances, got '+ok);assert.ok(Number(limited.headers.get('retry-after'))>=1);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM rate_limits WHERE key=$1',['app:'+app.id])).rows[0].n,1,'bucket keyed by client id');
 assert.equal((await db.query('SELECT count(*)::int AS n FROM rate_limits WHERE strpos(key,$1)>0',[app.key])).rows[0].n,0,'buckets never hold the key');
 // Made-up keys from one address share one small bucket instead of getting 30 each.
 const badIp='192.0.2.'+(1+Math.floor(Math.random()*250));
 const fake=[];for(let i=0;i<32;i++)fake.push((await req(A,'/v1/accounts',{key:randomBytes(32).toString('hex'),headers:{'X-Forwarded-For':badIp}})).status);
 assert.equal(fake.filter(s=>s===401).length,30);assert.equal(fake.filter(s=>s===429).length,2);

 // Sign-in: 10 password attempts per username per 15 minutes, whatever the address.
 const user='hard-'+randomBytes(3).toString('hex'),password='long-test-password-1';
 await req(A,'/admin/users',{method:'POST',body:{username:user,password,role:'operator',tenantId}});
 const statuses=[];for(let i=0;i<12;i++){const r=await req(i%2?A:B,'/admin/session/login',{method:'POST',key:'',body:{username:user,password:'wrong-password-'+i},headers:{'X-Forwarded-For':'203.0.113.'+(i+1)}});statuses.push(r.status);}
 assert.deepEqual(statuses.slice(0,10),Array(10).fill(401));assert.deepEqual(statuses.slice(10),[429,429]);
 // Per address: 10 a minute across both instances, for any username.
 const ip='198.51.100.'+(1+Math.floor(Math.random()*250)),per=[];
 for(let i=0;i<12;i++)per.push((await req(i%2?A:B,'/admin/session/login',{method:'POST',key:'',body:{username:'nobody-'+i,password:'x'.repeat(12)},headers:{'X-Forwarded-For':ip}})).status);
 assert.equal(per.filter(s=>s===401).length,10);assert.equal(per.filter(s=>s===429).length,2);

 // Request ids and client errors.
 const r1=await fetch(A+'/health');assert.match(r1.headers.get('x-request-id'),/^[0-9a-f-]{36}$/);assert.equal(r1.headers.get('x-frame-options'),'DENY');
 assert.equal((await fetch(A+'/health',{headers:{'X-Request-Id':'proxy-abc-123'}})).headers.get('x-request-id'),'proxy-abc-123');
 assert.match((await fetch(A+'/health',{headers:{'X-Request-Id':'bad id with spaces'}})).headers.get('x-request-id'),/^[0-9a-f-]{36}$/);
 // The server answers 413 and closes the connection before the body is read, so use a raw request.
 const big=await new Promise((res,rej)=>{const body=JSON.stringify({name:'x'.repeat(70000)});const q=http.request(A+'/admin/tenants',{method:'POST',headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},r=>{let d='';r.on('data',x=>d+=x);r.on('end',()=>res({status:r.statusCode,body:JSON.parse(d)}));});q.on('error',e=>{if(e.code!=='EPIPE'&&e.code!=='ECONNRESET')rej(e);});q.end(body);});
 assert.equal(big.status,413);assert.deepEqual(big.body,{error:'payload_too_large'});
 const junk=await req(A,'/admin/tenants',{method:'POST',body:'{not json'});assert.equal(junk.status,400);assert.deepEqual(await junk.json(),{error:'invalid_request'});

 // Logs: JSON lines with request ids; never the admin token, app key, passwords or bodies.
 await req(A,'/admin/accounts',{method:'POST',body:{tenantId,label:'L',username:'apad-user',password:'apad-secret-password',consent:true,consentReference:'x'}});
 await sleep(300);
 const lines=a.out.text.trim().split('\n').filter(Boolean).map(l=>JSON.parse(l));
 assert.ok(lines.some(l=>l.msg==='api started'));
 const reqLine=lines.find(l=>l.msg==='request'&&l.route==='/admin/accounts');assert.ok(reqLine&&reqLine.reqId&&reqLine.status===200&&reqLine.actor==='bootstrap');
 for(const s of [secret,app.key,'apad-secret-password','wrong-password-1','long-test-password-1'])assert.ok(!a.out.text.includes(s),'log leaks '+s.slice(0,6));

 // Housekeeping removes idle buckets and expired sign-in state.
 await db.query("INSERT INTO rate_limits(key,tokens,at) VALUES('old:test',1,now()-interval '2 hours') ON CONFLICT(key) DO UPDATE SET at=EXCLUDED.at");
 let gone=false;for(let i=0;i<30&&!gone;i++){await sleep(100);gone=!(await db.query("SELECT 1 FROM rate_limits WHERE key='old:test'")).rowCount;}assert.ok(gone,'idle bucket removed');
});

test('production mode refuses to start with unsafe settings and says why',{skip:!url,timeout:30000},async()=>{
 const s=start(31995,{NODE_ENV:'production',ADMIN_TOKEN:randomBytes(32).toString('hex'),VAULT_KEY:randomBytes(32).toString('base64'),LOG_LEVEL:'info'},{capture:true});
 const code=await new Promise(res=>s.p.once('exit',res));assert.equal(code,1);
 assert.match(s.out.text,/not safe to start/);assert.match(s.out.text,/MFA_REQUIRED=false/);assert.match(s.out.text,/PUBLIC_URL/);
});
