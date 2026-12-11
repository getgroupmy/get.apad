// Personal data access log against PostgreSQL, in a sandbox organisation (no portal needed): every
// result sent with personal data is logged (which client, account, job or item, fields; no values),
// nothing is logged when it is withheld, the log is searchable by plate without holding plates, the
// result is not sent if the log cannot be written, and retention and erasure apply to it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {GetApadClient} from '../sdk/index.js';

test('personal data access log',{skip:!process.env.TEST_DATABASE_URL,timeout:180000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),port=31972,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'disabled',
  VAULT_KEY:randomBytes(32).toString('base64'),SANDBOX_DELAY_MS:'20',SANDBOX_POLL_MS:'100',ALERTS_ENABLED:'false',WEBHOOKS_ENABLED:'false',HOUSEKEEPING_MS:'3600000'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{...(key?{Authorization:'Bearer '+key}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  const text=await r.text();let data=text;try{data=JSON.parse(text);}catch{}return {status:r.status,data,headers:r.headers};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data));return r.data;}

 const sfx=randomBytes(3).toString('hex');
 const T=(await req('/admin/tenants',{method:'POST',body:{name:'PD log '+sfx,sandbox:true}})).id;
 const A1=(await req('/admin/accounts',{method:'POST',body:{tenantId:T,label:'Fleet 1 '+sfx}})).id,A2=(await req('/admin/accounts',{method:'POST',body:{tenantId:T,label:'Fleet 2 '+sfx}})).id;
 const P=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Dispatch '+sfx}}),N=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Reports '+sfx}});
 const grant=(accountId,appId,permissions)=>req('/admin/grants',{method:'PUT',body:{tenantId:T,accountId,appId,permissions}});
 await grant(A1,P.id,['lookup','personal_data']);await grant(A2,P.id,['lookup','personal_data']);await grant(A1,N.id,['lookup']);
 const p=new GetApadClient({baseUrl:base,apiKey:P.key}),n=new GetApadClient({baseUrl:base,apiKey:N.key});
 const TYPE='fixture.evp_vehicle_check',wait={intervalMs:1000,timeoutMs:30000};
 const log=async(q={})=>(await req('/admin/personal-data-log?'+new URLSearchParams({tenantId:T,...q}))).releases;
 const search=(body,o={})=>req('/admin/personal-data-log/search',{method:'POST',body:{tenantId:T,...body},...o});

 // A result with the owner's name, read twice: two entries. Without the permission, or not found: none.
 const job=await p.lookupAndWait(A1,TYPE,{plate:'WXY1234'},wait);assert.equal(job.result.ownerName,'SANDBOX OWNER');
 let rows=await log();assert.equal(rows.length,1);
 assert.deepEqual({...rows[0],id:undefined,at:undefined,requestId:undefined},{id:undefined,at:undefined,requestId:undefined,appId:P.id,accountId:A1,type:TYPE,fields:['ownerName'],via:'job',jobId:job.id,batchId:null,itemIndex:null});
 assert.ok(rows[0].requestId);
 await p.getJob(job.id);assert.equal((await log()).length,2);
 const hidden=await n.lookupAndWait(A1,TYPE,{plate:'WXY1234'},wait);assert.deepEqual(hidden.withheld,['ownerName']);
 assert.equal((await p.lookupAndWait(A1,TYPE,{plate:'SBX404'},wait)).result.found,false);
 assert.equal((await log()).length,2,'nothing logged when withheld or when there is no name');
 assert.deepEqual(await log({appId:N.id}),[]);

 // Bulk lookups: one entry per item sent, for the items page and for the CSV.
 const batch=await p.createBatch(A2,TYPE,[{plate:'WXY1234'},{plate:'JKL88'},{plate:'SBX404'}]);
 for(let i=0;i<60&&(await p.getBatch(batch.id)).status==='running';i++)await sleep(1000);
 const items=await p.allBatchItems(batch.id);assert.deepEqual(items.map(i=>i.result?.found),[true,true,false]);
 rows=await log({accountId:A2});assert.deepEqual(rows.map(x=>[x.via,x.itemIndex,x.batchId]).sort(),[['batch_items',0,batch.id],['batch_items',1,batch.id]]);
 assert.ok(rows.every(x=>x.jobId===items[x.itemIndex].jobId));
 await p.getBatchResultsCsv(batch.id);
 assert.deepEqual((await log({accountId:A2})).map(x=>x.via).sort(),['batch_csv','batch_csv','batch_items','batch_items']);
 assert.equal((await log({jobId:job.id})).length,2);

 // Paging, and filters that are not valid.
 const page=await req('/admin/personal-data-log?'+new URLSearchParams({tenantId:T,limit:'4'}));assert.equal(page.releases.length,4);assert.ok(page.next);
 const rest=await req('/admin/personal-data-log?'+new URLSearchParams({tenantId:T,limit:'4',before:page.next}));assert.equal(rest.releases.length,2);assert.equal(rest.next,null);
 await req('/admin/personal-data-log?'+new URLSearchParams({tenantId:T,plate:'WXY1234'}),{status:400});
 await req('/admin/personal-data-log?'+new URLSearchParams({tenantId:T,appId:'nope'}),{status:400});

 // Search by plate: the log holds no plates, only keyed hashes. Audited without the plate.
 assert.ok(!(await db.query("SELECT 1 FROM personal_data_releases WHERE tenant_id=$1 AND (subject_hash LIKE '%WXY%' OR subject_hash IS NULL)",[T])).rowCount);
 rows=(await search({plate:'wxy-1234'})).releases;
 assert.deepEqual(rows.map(x=>x.via+':'+(x.jobId===job.id?'job':x.itemIndex)).sort(),['batch_csv:0','batch_items:0','job:job','job:job']);
 assert.equal((await search({plate:'JKL 88'})).releases.length,2);
 assert.deepEqual((await search({plate:'ZZZ999'})).releases,[]);
 assert.deepEqual(await search({plate:'W'},{status:400}),{error:'invalid_plate'});
 const audits=(await db.query("SELECT action,target FROM audit WHERE tenant_id=$1 AND action LIKE 'personal_data_log.%' ORDER BY id",[T])).rows;
 assert.equal(audits.length,3);assert.ok(audits.every(a=>a.action==='personal_data_log.search'&&a.target==='by plate'));

 // Export: names, no plates and no values. Audited.
 const csv=await call('/admin/personal-data-log/export',{method:'POST',body:{tenantId:T,plate:'WXY1234'}});
 assert.equal(csv.status,200);assert.match(csv.headers.get('content-type'),/text\/csv/);assert.equal(csv.headers.get('x-truncated'),'false');
 const lines=csv.data.trim().split('\r\n');assert.equal(lines[0],'time,client,client_id,account,account_id,type,fields,via,job_id,batch_id,item_index,request_id');
 assert.equal(lines.length,5);assert.ok(lines.slice(1).every(l=>l.includes('Dispatch '+sfx)));assert.ok(!/WXY|SANDBOX OWNER/.test(csv.data));
 assert.equal((await db.query("SELECT target FROM audit WHERE tenant_id=$1 AND action='personal_data_log.export'",[T])).rows[0].target,'by plate rows=4');

 // Viewers can read the log but not search by plate or export.
 const password='long-test-password-'+sfx;
 await req('/admin/users',{method:'POST',body:{username:'pdviewer-'+sfx,password,role:'viewer',tenantId:T}});
 const viewer=(await req('/admin/session/login',{method:'POST',key:'',body:{username:'pdviewer-'+sfx,password}})).token;
 assert.equal((await req('/admin/personal-data-log?tenantId='+T,{key:viewer})).releases.length,6);
 await req('/admin/personal-data-log/search',{method:'POST',key:viewer,status:403,body:{tenantId:T,plate:'WXY1234'}});
 await req('/admin/personal-data-log/export',{method:'POST',key:viewer,status:403,body:{tenantId:T}});

 // If the entry cannot be written, the name is not sent.
 const fn='pd_fail_'+sfx;
 await db.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.tenant_id='${T}' THEN RAISE EXCEPTION 'log down'; END IF; RETURN NEW; END$$`);
 await db.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON personal_data_releases FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
 try{const r=await call('/v1/jobs/'+job.id,{key:P.key});assert.equal(r.status,500);assert.ok(!JSON.stringify(r.data).includes('SANDBOX OWNER'));
  // Without the permission nothing needs logging, so the withheld result is still sent.
  assert.equal((await call('/v1/jobs/'+hidden.id,{key:N.key})).status,200);}
 finally{await db.query(`DROP TRIGGER ${fn} ON personal_data_releases`);await db.query(`DROP FUNCTION ${fn}()`);}

 // Retention: 30 to 3650 days; old entries are removed by the purge.
 await req('/admin/retention',{method:'PUT',status:400,body:{tenantId:T,personalDataLogDays:10}});
 await req('/admin/retention',{method:'PUT',body:{tenantId:T,personalDataLogDays:30}});
 await db.query("UPDATE personal_data_releases SET at=now()-interval '31 days' WHERE tenant_id=$1 AND via='batch_csv'",[T]);
 assert.equal((await req('/admin/retention/run',{method:'POST',body:{tenantId:T}})).purged.personalDataLog,2);
 assert.equal((await log()).length,4);

 // Erasing an account keeps who was sent what, but it can no longer be found by plate.
 await req(`/admin/accounts/${A2}/revoke`,{method:'POST',body:{tenantId:T}});
 const erased=await req(`/admin/accounts/${A2}/erase`,{method:'POST',body:{tenantId:T,reference:'REQ-'+sfx}});
 assert.equal(erased.counts.personalDataLogSubjects,2);
 assert.equal((await log({accountId:A2})).length,2);
 assert.deepEqual((await search({plate:'WXY1234'})).releases.map(x=>x.jobId),[job.id,job.id]);
});
