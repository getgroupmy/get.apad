// Status and alerts against PostgreSQL: each check opens, updates and resolves its alert, event alerts
// stay until acknowledged, one alert per problem, notices are signed (json) or plain (chat), and every
// organisation sees only its own alerts plus gateway-wide ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {verifySignature} from '../src/webhooks.js';

test('alerts: checks, deduplication, resolution, acknowledgement and signed notices',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 // Operators' receiver.
 const got=[],receiver=http.createServer((q,s)=>{let body='';q.on('data',d=>body+=d);q.on('end',()=>{got.push({headers:q.headers,raw:body,body:JSON.parse(body)});s.writeHead(204);s.end();});});
 await new Promise(r=>receiver.listen(0,'127.0.0.1',r));t.after(()=>receiver.close());const hook='http://127.0.0.1:'+receiver.address().port+'/alerts';
 const secret=randomBytes(32).toString('hex'),metricsToken=randomBytes(24).toString('hex'),port=31992,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'fixture',FIXTURE_PORTAL_URL:'http://127.0.0.1:9',SUBMISSIONS_ENABLED:'true',
  VAULT_KEY:randomBytes(32).toString('base64'),WEBHOOK_ALLOW_INSECURE_LOOPBACK:'true',WEBHOOK_POLL_MS:'100',WEBHOOK_RETRY_BASE_MS:'100',ALERTS_INTERVAL_MS:'3600000',HOUSEKEEPING_MS:'3600000',METRICS_TOKEN:metricsToken};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}return {status:r.status,data};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data));return r.data;}
 const waitFor=async(fn,what)=>{for(let i=0;i<100;i++){if(fn())return;await sleep(100);}assert.fail('timed out waiting for '+what);};

 const sfx=randomBytes(3).toString('hex');
 const T=(await req('/admin/tenants',{method:'POST',body:{name:'Alerts '+sfx}})).id,O=(await req('/admin/tenants',{method:'POST',body:{name:'Alerts other '+sfx}})).id;
 const acct=async(tenantId,label)=>(await req('/admin/accounts',{method:'POST',body:{tenantId,label,username:'u',password:'p',consent:true,consentReference:'Letter'}})).id;
 const A=await acct(T,'Fleet A '+sfx),B=await acct(T,'Fleet B '+sfx),OA=await acct(O,'Other fleet');
 const X=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Client X '+sfx}}),OX=await req('/admin/apps',{method:'POST',body:{tenantId:O,name:'Other client'}});
 const password='long-test-password-'+sfx;
 for(const [role,tid] of [['operator',T],['viewer',T],['outsider',O]])await req('/admin/users',{method:'POST',body:{username:role+'-'+sfx,password,role:role==='outsider'?'operator':role,tenantId:tid}});
 const login=async role=>(await req('/admin/session/login',{method:'POST',key:'',body:{username:role+'-'+sfx,password}})).token;
 const operator=await login('operator'),viewer=await login('viewer'),outsider=await login('outsider');
 // A live worker, so no gateway-wide alert gets in the way until that check is tested.
 const beat=()=>db.query("INSERT INTO worker_heartbeats(worker,adapter,seen_at) VALUES('alerts-test','fixture',now()) ON CONFLICT(worker) DO UPDATE SET seen_at=now()");
 await beat();

 // Channel: validation, permissions, the secret returned once.
 await req('/admin/alert-channel',{method:'PUT',key:viewer,body:{tenantId:T,url:hook},status:403});
 await req('/admin/alert-channel',{method:'PUT',key:outsider,body:{tenantId:T,url:hook},status:403});
 assert.equal((await call('/admin/alert-channel',{method:'PUT',key:operator,body:{tenantId:T,url:'http://10.0.0.1/x'}})).data.error,'invalid_url');
 assert.equal((await call('/admin/alert-channel',{method:'PUT',key:operator,body:{tenantId:T,url:hook,format:'sms'}})).status,400);
 assert.deepEqual(await req(`/admin/alert-channel?tenantId=${T}`,{key:viewer}),{channel:null});
 const set=await req('/admin/alert-channel',{method:'PUT',key:operator,body:{tenantId:T,url:hook,format:'json',minSeverity:'warning'}});
 assert.match(set.secret,/^whsec_[0-9a-f]{64}$/);assert.equal(set.channel.signed,true);assert.equal(set.channel.url,hook);
 const again=await req('/admin/alert-channel',{method:'PUT',key:operator,body:{tenantId:T,url:hook,format:'json',minSeverity:'warning'}});
 assert.equal(again.secret,undefined,'the secret is issued once');assert.ok(!JSON.stringify(await req(`/admin/alert-channel?tenantId=${T}`,{key:viewer})).includes('whsec_'));
 const chSecret=set.secret;

 // Problems, seeded.
 await db.query("INSERT INTO browser_sessions(tenant_id,account_id,state_ciphertext,status,imported_by,checked_at) VALUES($1,$2,'x','needs_reauth','test',now())",[T,A]);
 for(let i=0;i<6;i++)await db.query(`INSERT INTO jobs(id,tenant_id,account_id,app_id,kind,status,requested_by,lookup,created_at,finished_at,error) VALUES($1,$2,$3,$4,'lookup',$5,'test','fixture.record',now()-interval '10 minutes',now()-interval '5 minutes','portal_error')`,
  [randomUUID(),T,B,X.id,i<4?'failed':'succeeded']);
 const batchId=randomUUID();
 await db.query(`INSERT INTO batches(id,tenant_id,app_id,account_id,lookup,status,stop_reason,total,counts,finished_at) VALUES($1,$2,$3,$4,'fixture.record','stopped','needs_reauth',40,'{}',now())`,[batchId,T,X.id,B]);
 const sub=async(status,minutesAgo)=>{const id=randomUUID();await db.query(`INSERT INTO submissions(id,tenant_id,account_id,app_id,type,idempotency_key,payload_hash,status,requested_at,updated_at,approved_by,approved_hash)
  VALUES($1,$2,$3,$4,'fixture.application',$5,$6,$7,now()-make_interval(mins=>$8),now()-make_interval(mins=>$8),$9,$10)`,[id,T,A,X.id,'k-'+id,'a'.repeat(64),status,minutesAgo,status==='uncertain'?'test':null,status==='uncertain'?'a'.repeat(64):null]);return id;};
 const uncertain=await sub('uncertain',20);await sub('uncertain',5);await sub('pending_approval',300);await sub('pending_approval',10);
 for(let i=0;i<3;i++)await db.query("INSERT INTO webhook_deliveries(tenant_id,app_id,event,payload,status) VALUES($1,$2,'lookup.finished','{}','failed')",[T,X.id]);
 const ALL='00000000-0000-0000-0000-000000000000';
 await db.query("INSERT INTO quotas(tenant_id,kind,app_id,account_id,monthly_limit,updated_by) VALUES($1,'lookup',$2,$2,10,'test')",[T,ALL]);
 const usage=n=>db.query(`INSERT INTO usage_counts(tenant_id,period,kind,app_id,account_id,count) VALUES($1,date_trunc('month',now() AT TIME ZONE 'UTC')::date,'lookup',$2,$2,$3) ON CONFLICT(tenant_id,period,kind,app_id,account_id) DO UPDATE SET count=$3`,[T,ALL,n]);
 await usage(9);
 // Another organisation: a stalled queue (a queued job 20 minutes old and nothing finished).
 await db.query(`INSERT INTO jobs(id,tenant_id,account_id,app_id,kind,status,requested_by,lookup,created_at) VALUES($1,$2,$3,$4,'lookup','queued','test','fixture.record',now()-interval '20 minutes')`,[randomUUID(),O,OA,OX.id]);

 await req('/admin/alerts/evaluate',{method:'POST',key:viewer,body:{tenantId:T},status:403});
 const open=await req('/admin/alerts/evaluate',{method:'POST',key:operator,body:{tenantId:T}});
 const kinds=open.map(a=>a.kind).sort();
 assert.deepEqual(kinds,['approvals_waiting','batch_stopped','lookup_failures','quota_near','session_needs_reauth','submission_uncertain','webhook_failing'],JSON.stringify(open,null,1));
 const by=k=>open.find(a=>a.kind===k);
 assert.equal(open[0].severity,'critical','critical first');
 assert.match(by('session_needs_reauth').message,new RegExp(`account "Fleet A ${sfx}" needs a new sign-in`));
 assert.equal(by('lookup_failures').message,`4 of 6 lookups for account "Fleet B ${sfx}" failed in the last hour.`);
 assert.match(by('batch_stopped').message,/40 plates .* stopped: the portal session needs a new sign-in/);
 assert.equal(by('submission_uncertain').subject.submissionId,uncertain,'only the one uncertain for over 15 minutes');
 assert.match(by('approvals_waiting').message,/^2 submissions waiting for approval, the oldest for 5 h/);
 assert.match(by('webhook_failing').message,new RegExp(`client "Client X ${sfx}"`));
 assert.equal(by('quota_near').message,'9 of 10 lookup quota used this month for the organisation.');
 assert.equal(by('batch_stopped').tab,'activity');
 const other=await req(`/admin/alerts?tenantId=${O}`,{key:outsider});
 assert.deepEqual(other.map(a=>a.kind),['queue_stalled'],'each organisation sees only its own alerts');
 await req(`/admin/alerts?tenantId=${T}`,{key:outsider,status:403});

 // Notices: one per alert opened, signed with the channel secret. The other organisation has no channel.
 await waitFor(()=>got.length>=7,'7 notices');await sleep(300);assert.equal(got.length,7);
 for(const n of got){assert.equal(n.headers['x-getapad-event'],'alert.opened');assert.ok(verifySignature(n.headers['x-getapad-signature'],n.raw,chSecret),'signed');}
 assert.deepEqual(got.map(n=>n.body.data.alert.kind).sort(),kinds);
 assert.ok(got.every(n=>n.body.data.alert.message&&!n.raw.includes('Alice')));

 // One alert per problem: evaluating again updates, opens nothing and sends nothing.
 await req('/admin/alerts/evaluate',{method:'POST',key:operator,body:{tenantId:T}});
 const same=await req(`/admin/alerts?tenantId=${T}`,{key:viewer});
 assert.deepEqual(same.map(a=>a.id).sort(),open.map(a=>a.id).sort());await sleep(500);assert.equal(got.length,7);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM alerts WHERE tenant_id=$1',[T])).rows[0].n,7);

 // A problem that clears resolves by itself, with a notice.
 await db.query("UPDATE browser_sessions SET status='valid' WHERE tenant_id=$1 AND account_id=$2",[T,A]);
 await req('/admin/alerts/evaluate',{method:'POST',key:operator,body:{tenantId:T}});
 await waitFor(()=>got.length>=8,'resolved notice');
 assert.equal(got[7].body.event,'alert.resolved');assert.equal(got[7].body.data.alert.kind,'session_needs_reauth');assert.equal(got[7].body.data.alert.resolution,'auto');
 const resolved=await req(`/admin/alerts?tenantId=${T}&status=resolved`,{key:viewer});
 assert.deepEqual(resolved.filter(a=>a.scope==='organisation').map(a=>[a.kind,a.status,a.resolution]),[['session_needs_reauth','resolved','auto']]);
 assert.equal((await call(`/admin/alerts?tenantId=${T}&status=bogus`,{key:viewer})).status,400);

 // Acknowledging: an event alert closes and does not come back; another stays open, marked as seen.
 const stopped=by('batch_stopped').id,unc=by('submission_uncertain').id;
 await req(`/admin/alerts/${stopped}/acknowledge`,{method:'POST',key:viewer,body:{tenantId:T},status:403});
 await req(`/admin/alerts/${stopped}/acknowledge`,{method:'POST',key:outsider,body:{tenantId:O},status:404});
 const ack=await req(`/admin/alerts/${stopped}/acknowledge`,{method:'POST',key:operator,body:{tenantId:T}});
 assert.equal(ack.status,'resolved');assert.equal(ack.resolution,'acknowledged');assert.equal(ack.acknowledgedBy,'operator-'+sfx);
 assert.equal((await call(`/admin/alerts/${stopped}/acknowledge`,{method:'POST',key:operator,body:{tenantId:T}})).data.status,'resolved');
 const ack2=await req(`/admin/alerts/${unc}/acknowledge`,{method:'POST',key:operator,body:{tenantId:T}});
 assert.equal(ack2.status,'open');assert.equal(ack2.acknowledgedBy,'operator-'+sfx);
 assert.equal((await call(`/admin/alerts/${unc}/acknowledge`,{method:'POST',key:operator,body:{tenantId:T}})).status,409);
 await req('/admin/alerts/evaluate',{method:'POST',key:operator,body:{tenantId:T}});
 const now=await req(`/admin/alerts?tenantId=${T}`,{key:viewer});
 assert.ok(!now.some(a=>a.kind==='batch_stopped'),'an acknowledged event does not reopen');
 assert.equal(now.find(a=>a.kind==='submission_uncertain').acknowledgedBy,'operator-'+sfx);
 const audits=(await db.query("SELECT action,actor FROM audit WHERE tenant_id=$1 AND action LIKE 'alert%' ORDER BY id",[T])).rows.map(r=>r.action);
 assert.deepEqual(audits,['alert_channel.create','alert_channel.update','alert.acknowledge','alert.acknowledge']);

 // A quota reached replaces the warning with a critical alert.
 await usage(10);
 await req('/admin/alerts/evaluate',{method:'POST',key:operator,body:{tenantId:T}});
 const q=(await req(`/admin/alerts?tenantId=${T}`,{key:viewer})).filter(a=>a.kind.startsWith('quota'));
 assert.deepEqual(q.map(a=>[a.kind,a.severity]),[['quota_reached','critical']]);assert.match(q[0].message,/new requests are refused/);

 // Gateway-wide: no worker seen. Every organisation sees it; only an owner acknowledges it.
 await db.query("UPDATE worker_heartbeats SET seen_at=now()-interval '10 minutes'");
 await req('/admin/alerts/evaluate',{method:'POST',key:operator,body:{tenantId:T}});
 const down=(await req(`/admin/alerts?tenantId=${O}`,{key:outsider})).find(a=>a.kind==='worker_down');
 assert.ok(down);assert.equal(down.scope,'gateway');assert.match(down.message,/No portal worker has been seen for 10 min/);
 await req(`/admin/alerts/${down.id}/acknowledge`,{method:'POST',key:operator,body:{tenantId:T},status:403});
 await req(`/admin/alerts/${down.id}/acknowledge`,{method:'POST',body:{tenantId:T}});
 await waitFor(()=>got.some(n=>n.body.data?.alert?.kind==='worker_down'),'worker_down notice');
 const metrics=await (await fetch(base+'/metrics',{headers:{Authorization:'Bearer '+metricsToken}})).text();
 assert.match(metrics,/getapad_alerts_open\{severity="critical"\} [1-9]/);
 await beat();
 await req('/admin/alerts/evaluate',{method:'POST',key:operator,body:{tenantId:T}});
 assert.ok(!(await req(`/admin/alerts?tenantId=${T}`,{key:viewer})).some(a=>a.kind==='worker_down'),'resolves when a worker is back');
 await waitFor(()=>got.some(n=>n.body.event==='alert.resolved'&&n.body.data.alert.kind==='worker_down'),'worker_down resolved notice');

 // Chat format: plain text, no signature; the URL (its secret) is not shown back.
 const chat=await req('/admin/alert-channel',{method:'PUT',key:operator,body:{tenantId:T,url:hook,format:'chat',minSeverity:'critical'}});
 assert.equal(chat.secret,undefined);assert.equal(chat.channel.signed,false);assert.ok(!chat.channel.url.includes('/alerts'));
 const before=got.length;
 assert.equal((await req('/admin/alert-channel/test',{method:'POST',key:operator,body:{tenantId:T},status:202})).notificationId.length,36);
 await waitFor(()=>got.length>before,'test notice');
 assert.deepEqual(got.at(-1).body,{text:'GET.APAD: test notice. Alerts for this organisation will be posted here.'});assert.equal(got.at(-1).headers['x-getapad-signature'],undefined);
 // Below the channel's minimum: a warning opens without a notice.
 await db.query("UPDATE browser_sessions SET status='needs_reauth' WHERE tenant_id=$1 AND account_id=$2",[T,A]);
 await req('/admin/alerts/evaluate',{method:'POST',key:operator,body:{tenantId:T}});await sleep(500);assert.equal(got.length,before+1);
 const ch=await req(`/admin/alert-channel?tenantId=${T}`,{key:viewer});assert.equal(ch.channel.last.status,'delivered');

 // Without an address the saved one is kept (the console cannot show a chat address back).
 assert.equal((await req('/admin/alert-channel',{method:'PUT',key:operator,body:{tenantId:T,format:'chat',minSeverity:'warning'}})).channel.minSeverity,'warning');
 assert.equal((await db.query('SELECT url FROM alert_channels WHERE tenant_id=$1',[T])).rows[0].url,hook);
 assert.equal((await call('/admin/alert-channel',{method:'PUT',key:outsider,body:{tenantId:O,format:'chat'}})).data.error,'invalid_url');

 await req('/admin/alert-channel/remove',{method:'POST',key:viewer,body:{tenantId:T},status:403});
 await req('/admin/alert-channel/remove',{method:'POST',key:operator,body:{tenantId:T}});
 await req('/admin/alert-channel/test',{method:'POST',key:operator,body:{tenantId:T},status:404});
 await req('/admin/alert-channel/remove',{method:'POST',key:operator,body:{tenantId:T},status:404});
});
