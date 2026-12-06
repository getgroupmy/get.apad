// Usage counts, monthly quotas and reports, against PostgreSQL, the worker and the fake portal.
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
import {GetApadClient} from '../sdk/index.js';

const TZ='Asia/Kuala_Lumpur';
const monthIn=(tz,d=new Date())=>{const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:tz,year:'numeric',month:'2-digit'}).formatToParts(d).map(x=>[x.type,x.value]));return p.year+'-'+p.month;};

test('monthly quotas at every level, usage for clients and operators, CSV export',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const portal=await startFakePortal();t.after(()=>portal.close());
 const secret=randomBytes(32).toString('hex'),port=31998,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,VAULT_KEY:randomBytes(32).toString('base64'),PORT:String(port),PORTAL_ADAPTER:'fixture',FIXTURE_PORTAL_URL:portal.url,MFA_REQUIRED:'false',SUBMISSIONS_ENABLED:'true',USAGE_TIMEZONE:TZ};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 const worker=spawn(process.execPath,['src/worker.js'],{env:{...env,WORKER_POLL_MS:'50',WORKER_ID:'usage-worker',WORKER_JOB_TIMEOUT_MS:'5000'},stdio:'inherit'});
 t.after(()=>new Promise(res=>{if(worker.exitCode!==null)return res();worker.once('exit',res);worker.kill('SIGTERM');}));
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}return {status:r.status,data,headers:r.headers};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data));return r.data;}

 const sfx=randomBytes(3).toString('hex'),tenantId=(await req('/admin/tenants',{method:'POST',body:{name:'Usage '+sfx}})).id;
 const otherTenant=(await req('/admin/tenants',{method:'POST',body:{name:'Other '+sfx}})).id;
 const acct=async label=>(await req('/admin/accounts',{method:'POST',body:{tenantId,label,username:'u',password:'p',consent:true,consentReference:'test'}})).id;
 const A=await acct('Fleet A'),B=await acct('Fleet B'),C=await acct('=HYPERLINK("x") fleet');
 const mkApp=async name=>req('/admin/apps',{method:'POST',body:{tenantId,name}});
 const X=await mkApp('Client X'),Y=await mkApp('Client Y'),Z=await mkApp('Client Z');
 for(const app of [X,Y,Z])for(const acc of [A,B,C])await req('/admin/grants',{method:'PUT',body:{tenantId,accountId:acc,appId:app.id,permissions:['lookup','prepare','submit']}});
 const password='long-test-password-'+sfx;
 for(const [role,tid] of [['operator',tenantId],['viewer',tenantId],['outsider',otherTenant]])await req('/admin/users',{method:'POST',body:{username:role+'-'+sfx,password,role:role==='outsider'?'operator':role,tenantId:tid}});
 const login=async role=>(await req('/admin/session/login',{method:'POST',key:'',body:{username:role+'-'+sfx,password}})).token;
 const operator=await login('operator'),viewer=await login('viewer'),outsider=await login('outsider');
 const adapter=loadAdapter('fixture',{baseUrl:portal.url});const browser=await chromium.launch();t.after(()=>browser.close());
 {const s=await openSignIn(browser,adapter);const cap=captureSession(s.page,adapter,{pollMs:100,timeoutMs:20000});await s.page.fill('#u',portal.username);await s.page.fill('#p',portal.password);await s.page.click('#go');const st=await cap;await s.close();
  for(const acc of [A,B,C])await req(`/admin/accounts/${acc}/session`,{method:'PUT',body:{tenantId,storageState:st}});}

 const quota=(body,{key=operator,status=200}={})=>req('/admin/quotas',{method:'PUT',key,status,body:{tenantId,...body}});
 // Validation and permissions.
 for(const bad of [{kind:'lookup',monthlyLimit:-1},{kind:'lookup',monthlyLimit:1.5},{kind:'lookup',monthlyLimit:'3'},{kind:'other',monthlyLimit:3},{kind:'lookup',appId:'nope',monthlyLimit:3},{kind:'lookup',monthlyLimit:10000001}])
  assert.equal((await quota(bad,{status:400})).error,'invalid_quota',JSON.stringify(bad));
 await quota({kind:'lookup',monthlyLimit:3},{key:viewer,status:403});
 await quota({kind:'lookup',monthlyLimit:3},{key:outsider,status:403});
 await quota({kind:'lookup',appId:(await req('/admin/apps',{method:'POST',body:{tenantId:otherTenant,name:'Elsewhere'}})).id,monthlyLimit:3},{status:404});
 // Client X: 3 lookups a month; account B: 2 for all clients; client Y on account A: 1.
 assert.deepEqual((await quota({kind:'lookup',appId:X.id,monthlyLimit:3})).quota,{kind:'lookup',scope:'app',appId:X.id,accountId:null,monthlyLimit:3,updatedBy:'operator-'+sfx,updatedAt:(await req(`/admin/quotas?tenantId=${tenantId}`,{key:viewer}))[0].updatedAt});
 await quota({kind:'lookup',accountId:B,monthlyLimit:2});await quota({kind:'lookup',appId:Y.id,accountId:A,monthlyLimit:1});

 const lookup=(app,acc)=>call(`/v1/accounts/${acc}/lookup`,{method:'POST',key:app.key,body:{type:'fixture.record',input:{reference:'ABC-123'}}});
 const ok=async(app,acc)=>{const r=await lookup(app,acc);assert.equal(r.status,202,JSON.stringify(r.data));return r;};
 const refused=async(app,acc,scope,limit)=>{const r=await lookup(app,acc);assert.equal(r.status,429,JSON.stringify(r.data));assert.deepEqual({...r.data,resetsAt:undefined},{error:'quota_exceeded',kind:'lookup',scope,limit,resetsAt:undefined});
  assert.ok(Number(r.headers.get('retry-after'))>0);assert.ok(new Date(r.data.resetsAt)>new Date());return r;};
 const r1=await ok(X,A);assert.equal(r1.headers.get('x-getapad-quota-remaining'),'2');assert.ok(new Date(r1.headers.get('x-getapad-quota-reset'))>new Date());
 await ok(X,A);const r3=await ok(X,C);assert.equal(r3.headers.get('x-getapad-quota-remaining'),'0');
 await refused(X,A,'app',3);await refused(X,C,'app',3);
 await ok(Y,A);await refused(Y,A,'grant',1);
 await ok(Y,B);await ok(Z,B);await refused(Y,B,'account',2);await refused(Z,B,'account',2);
 const free=await ok(Z,C);assert.equal(free.headers.get('x-getapad-quota-remaining'),null,'no quota, no header');

 // Concurrency: an organisation-wide limit holds when requests arrive together.
 await quota({kind:'lookup',monthlyLimit:9});
 const before=(await req(`/admin/usage?tenantId=${tenantId}`,{key:viewer})).totals.lookup;assert.equal(before,7);
 const W=await mkApp('Client W');await req('/admin/grants',{method:'PUT',body:{tenantId,accountId:C,appId:W.id,permissions:['lookup']}});
 const burst=await Promise.all(Array.from({length:6},()=>lookup(W,C)));
 assert.equal(burst.filter(r=>r.status===202).length,2,'exactly the remaining two are accepted');
 assert.ok(burst.filter(r=>r.status===429).every(r=>r.data.error==='quota_exceeded'&&r.data.scope==='tenant'));

 // What each client sees: its own counts and the headroom left under the quotas that apply to it.
 const sdkX=new GetApadClient({baseUrl:base,apiKey:X.key}),ux=await sdkX.getUsage();
 assert.equal(ux.period,monthIn(TZ));assert.equal(ux.timezone,TZ);
 assert.deepEqual({lookup:ux.lookup,submission:ux.submission},{lookup:{used:3,remaining:0},submission:{used:0,remaining:null}});
 // Accounts come back in label order, which depends on the database's collation, so compare by id.
 assert.deepEqual(Object.fromEntries(ux.accounts.map(a=>[a.accountId,a.lookup])),{[A]:{used:2,remaining:0},[B]:{used:0,remaining:0},[C]:{used:1,remaining:0}});
 const uz=await new GetApadClient({baseUrl:base,apiKey:Z.key}).getUsage();
 assert.deepEqual(uz.lookup,{used:2,remaining:0},'the organisation quota is used up');
 await assert.rejects(new GetApadClient({baseUrl:base,apiKey:W.key}).lookup(C,'fixture.record',{reference:'ABC-123'}),e=>e.code==='quota_exceeded'&&e.quota.scope==='tenant'&&e.quota.limit===9);

 // Submissions count when requested; over quota the submission stays a draft and nothing is counted.
 await quota({kind:'lookup',monthlyLimit:null});
 await quota({kind:'submission',monthlyLimit:1});
 const payload={applicant:'Alice Tan',vehicles:3,startDate:'2027-01-01'};
 const draft=async(key)=>sdkX.createDraft(A,{type:'fixture.application',idempotencyKey:'usage-'+key+'-'+sfx,payload});
 const d1=await draft(1),d2=await draft(2),d3=await draft(3);
 assert.equal((await sdkX.requestSubmission(d1.id,d1.payloadHash)).status,'pending_approval');
 await assert.rejects(sdkX.requestSubmission(d2.id,d2.payloadHash),e=>e.status===429&&e.code==='quota_exceeded'&&e.quota.kind==='submission'&&e.quota.scope==='tenant');
 assert.equal((await sdkX.getSubmission(d2.id)).status,'draft');
 await quota({kind:'submission',monthlyLimit:2});
 assert.equal((await sdkX.requestSubmission(d2.id,d2.payloadHash)).status,'pending_approval');
 await assert.rejects(sdkX.requestSubmission(d3.id,d3.payloadHash),e=>e.code==='quota_exceeded');
 assert.deepEqual((await sdkX.getUsage()).submission,{used:2,remaining:0});

 // The operator's view of the month, and quotas with what they have used.
 const u=await req(`/admin/usage?tenantId=${tenantId}`,{key:viewer});
 assert.equal(u.month,monthIn(TZ));assert.equal(u.current,true);assert.deepEqual(u.totals,{lookup:9,submission:2});
 const count=(kind,app,acc)=>u.rows.find(r=>r.kind===kind&&r.appId===app.id&&r.accountId===acc)?.count;
 assert.deepEqual([count('lookup',X,A),count('lookup',X,C),count('lookup',Y,A),count('lookup',Y,B),count('lookup',Z,B),count('lookup',Z,C),count('lookup',W,C),count('submission',X,A)],[2,1,1,1,1,1,2,2]);
 assert.deepEqual(u.quotas.map(q=>[q.kind,q.scope,q.monthlyLimit,q.used]).sort(),[['lookup','account',2,2],['lookup','app',3,3],['lookup','grant',1,1],['submission','tenant',2,2]].sort());
 assert.deepEqual((await req(`/admin/usage?tenantId=${tenantId}&month=2001-01`,{key:viewer})),{month:'2001-01',timezone:TZ,current:false,resetsAt:null,totals:{lookup:0,submission:0},rows:[],quotas:[]});
 for(const q of ['month=2026-13','month=x'])await req(`/admin/usage?tenantId=${tenantId}&${q}`,{key:viewer,status:400});
 await req(`/admin/usage?tenantId=${tenantId}`,{key:outsider,status:403});await req(`/admin/usage?tenantId=nope`,{status:400});

 // CSV: names as they are now, spreadsheet formulas neutralised, the export audited.
 const from=monthIn(TZ,new Date(Date.now()-40*86400e3)),csv=await call(`/admin/usage.csv?tenantId=${tenantId}&from=${from}&to=${monthIn(TZ)}`,{key:viewer});
 assert.equal(csv.status,200);assert.match(csv.headers.get('content-type'),/^text\/csv/);assert.match(csv.headers.get('content-disposition'),new RegExp(`attachment; filename="usage-${from}-to-${monthIn(TZ)}\\.csv"`));
 const lines=csv.data.trimEnd().split('\r\n');assert.equal(lines[0],'month,organisation,client_id,client,account_id,account,kind,count');assert.equal(lines.length,1+8,'7 client/account pairs with lookups, 1 with submissions');
 assert.ok(lines.includes(`${monthIn(TZ)},Usage ${sfx},${X.id},Client X,${A},Fleet A,lookup,2`));
 assert.ok(lines.some(l=>l.includes(`,"'=HYPERLINK(""x"") fleet",`)),'formula cell neutralised and quoted');
 await req(`/admin/usage.csv?tenantId=${tenantId}&from=2020-01&to=2023-01`,{key:viewer,status:400});await req(`/admin/usage.csv?tenantId=${tenantId}&from=2024-02&to=2024-01`,{key:viewer,status:400});
 await req(`/admin/usage.csv?tenantId=${tenantId}`,{key:outsider,status:403});

 // Audit: quota changes, refusals (without input) and exports.
 const audit=(await db.query("SELECT actor,action,target FROM audit WHERE tenant_id=$1 AND (action LIKE 'quota.%' OR action LIKE '%.quota_exceeded' OR action='usage.export') ORDER BY id",[tenantId])).rows;
 assert.ok(audit.some(x=>x.action==='quota.set'&&x.target===`lookup app app=${X.id} account=* limit=3`&&x.actor==='operator-'+sfx));
 assert.ok(audit.some(x=>x.action==='quota.remove'&&x.target==='lookup tenant app=* account=* limit=none'));
 assert.ok(audit.some(x=>x.action==='lookup.quota_exceeded'&&x.actor==='app:'+X.id&&x.target===`${A} app 3`));
 assert.ok(audit.some(x=>x.action==='submission.quota_exceeded'));assert.ok(audit.some(x=>x.action==='usage.export'&&x.actor==='viewer-'+sfx));
 assert.ok(!JSON.stringify(audit).includes('ABC-123'),'no lookup input in the audit');

 // Refused requests were never counted or queued.
 const jobs=(await db.query("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND kind='lookup'",[tenantId])).rows[0].n;assert.equal(jobs,9);
 // Let the worker finish them before the portal closes, so it can stop promptly.
 for(let i=0;i<200&&(await db.query("SELECT 1 FROM jobs WHERE tenant_id=$1 AND status IN ('queued','running')",[tenantId])).rowCount;i++)await sleep(100);
});

test('an unknown USAGE_TIMEZONE stops the server',{skip:!process.env.TEST_DATABASE_URL,timeout:30000},async()=>{
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:randomBytes(32).toString('hex'),VAULT_KEY:randomBytes(32).toString('base64'),PORT:'31999',LOG_LEVEL:'fatal',USAGE_TIMEZONE:'Mars/Olympus_Mons'};
 const child=spawn(process.execPath,['src/server.js'],{env,stdio:['ignore','pipe','pipe']});let out='';child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>out+=d);
 const code=await new Promise(res=>child.once('exit',res));assert.equal(code,1);assert.match(out,/USAGE_TIMEZONE/);
});
