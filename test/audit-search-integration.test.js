// Audit log search and export against PostgreSQL: scoped to one organisation (or gateway-wide records for
// owners), filters, paging, the CSV export with per-record hashes and the chain check, and roles.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';

test('audit log search',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),port=31979,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'disabled',
  VAULT_KEY:randomBytes(32).toString('base64'),ALERTS_ENABLED:'false',HOUSEKEEPING_MS:'3600000',WEBHOOKS_ENABLED:'false'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret}={}){const r=await fetch(base+path,{method,headers:{...(key?{Authorization:'Bearer '+key}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data=text;try{data=JSON.parse(text);}catch{}return {status:r.status,data,headers:r.headers};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data).slice(0,300));return r.data;}

 const sfx=randomBytes(3).toString('hex');
 // Concurrent appends keep the chain intact (db/020.sql): ids are drawn after the chain lock is held.
 {const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:20});
  try{await Promise.all(Array.from({length:100},(_,i)=>pool.query("INSERT INTO audit(tenant_id,actor,action,target) VALUES(NULL,'race-'||$1,'test.race',$2)",[sfx,String(i)])));}finally{await pool.end();}
  const v=await req('/admin/audit/verify');assert.equal(v.ok,true,'concurrent appends verify: '+JSON.stringify(v));}
 const T=(await req('/admin/tenants',{method:'POST',body:{name:'Audit '+sfx}})).id,U=(await req('/admin/tenants',{method:'POST',body:{name:'Other '+sfx}})).id;
 const A=await req('/admin/apps',{method:'POST',body:{tenantId:T,name:'Client '+sfx}}),B=await req('/admin/apps',{method:'POST',body:{tenantId:U,name:'Elsewhere '+sfx}});
 const password='long-test-password-'+sfx;
 for(const [name,role,tid] of [['viewer','viewer',T],['outsider','operator',U],['owner','owner',null]])await req('/admin/users',{method:'POST',body:{username:name+'-'+sfx,password,role,...(tid?{tenantId:tid}:{})}});
 const login=async name=>(await req('/admin/session/login',{method:'POST',key:'',body:{username:name+'-'+sfx,password}})).token;
 const viewer=await login('viewer'),outsider=await login('outsider');

 // Records: 120 in T over three days, some about client A; a few in U; one with a formula-like target.
 const day=d=>`now()-interval '${d} days'`;
 for(let i=0;i<120;i++)await db.query(`INSERT INTO audit(tenant_id,actor,action,target,created_at) VALUES($1,$2,$3,$4,${day(i%3)})`,[T,i%2?'alice-'+sfx:'app:'+A.id,i%4?'test.bulk':'test.other',(i%5?'n=':'about '+A.id+' n=')+i+(i===7?' 50% done':'')]);
 await db.query("INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,'mallory','test.formula','=HYPERLINK(\"http://x\")')",[T]);
 await db.query("INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,'bob','test.bulk','in U')",[U]);

 // Scope: only T's records, newest first; paging walks every record once.
 const first=await req(`/admin/audit?tenantId=${T}&limit=200`);
 assert.ok(first.entries.length>=121);assert.ok(first.entries.every(e=>e.target!=='in U'));
 assert.deepEqual(Object.keys(first.entries[0]).sort(),['action','actor','at','id','target']);
 const ids=first.entries.map(e=>BigInt(e.id));assert.ok(ids.every((x,i)=>i===0||x<ids[i-1]),'newest first');
 const seen=[];let next=null;do{const pg=await req(`/admin/audit?tenantId=${T}&limit=37`+(next?'&before='+next:''));seen.push(...pg.entries.map(e=>e.id));next=pg.next;}while(next);
 assert.deepEqual(seen,first.entries.map(e=>e.id));

 // Filters.
 const count=async q=>(await req(`/admin/audit?tenantId=${T}&limit=200&${q}`)).entries.length;
 assert.equal(await count('actor=alice-'+sfx),60);
 assert.equal(await count('actor='+encodeURIComponent('app:'+A.id)),60);
 assert.equal(await count('action=test.other'),30);
 assert.equal(await count('action=test.'),121,'a group ending in a dot');
 assert.equal(await count('action=test.bulk&actor=alice-'+sfx),60,'odd i are never multiples of 4');
 assert.equal(await count('subject='+A.id.toUpperCase()+'&action=test.'),24,'records naming client A');
 assert.ok((await req(`/admin/audit?tenantId=${T}&subject=${A.id}&action=app.create`)).entries.length===1,'including its creation');
 assert.equal(await count('text='+encodeURIComponent('50%')),1,'% is literal');
 assert.equal(await count('text=ALICE-'+sfx),60,'case-insensitive, actor too');
 const today=new Date().toISOString().slice(0,10);
 assert.ok(await count('from='+today)>=40);assert.equal(await count('to='+new Date(Date.now()-5*86400e3).toISOString().slice(0,10)),0);
 for(const q of ['action=Bad','subject=x','from=nope','limit=500','before=abc','from=2026-12-08&to=2026-12-01'])await req(`/admin/audit?tenantId=${T}&${q}`,{status:400});
 await req('/admin/audit',{status:400});

 // Facets.
 const f=await req('/admin/audit/facets?tenantId='+T);
 assert.ok(f.actions.includes('test.bulk')&&f.actions.includes('test.formula')&&f.actors.includes('alice-'+sfx));assert.ok(!f.actors.includes('bob'));

 // Roles: a viewer reads its own organisation; others are refused; gateway-wide records are owners' only.
 assert.ok((await req(`/admin/audit?tenantId=${T}`,{key:viewer})).entries.length);
 await req(`/admin/audit?tenantId=${T}`,{key:outsider,status:403});await req(`/admin/audit.csv?tenantId=${T}`,{key:outsider,status:403});await req(`/admin/audit/facets?tenantId=${T}`,{key:outsider,status:403});
 await req('/admin/audit?tenantId=gateway',{key:viewer,status:403});await req('/admin/audit?tenantId=gateway',{key:outsider,status:403});
 const gw=await req('/admin/audit?tenantId=gateway&action=admin.create&limit=200');assert.ok(gw.entries.length>=1);
 assert.ok(!(await req(`/admin/audit?tenantId=${T}&action=admin.create&limit=200`)).entries.some(e=>gw.entries.some(g=>g.id===e.id)),'gateway records are separate');
 await req('/admin/audit',{key:'',status:401});

 // Export: oldest first, hashes that match, the chain checked, formula cells neutralised, and audited.
 const r=await call(`/admin/audit.csv?tenantId=${T}&action=test.`);assert.equal(r.status,200);
 assert.match(r.headers.get('content-type'),/^text\/csv/);assert.match(r.headers.get('content-disposition'),/attachment; filename="audit-organisation-\d{4}-\d{2}-\d{2}\.csv"/);
 assert.equal(r.headers.get('x-getapad-audit-chain'),'intact');assert.equal(r.headers.get('x-getapad-audit-records'),'121');assert.equal(r.headers.get('x-getapad-audit-mismatched'),'0');
 const lines=r.data.trimEnd().split('\r\n');assert.equal(lines[0],'id,time,actor,action,target,prev_hash,hash,hash_ok');assert.equal(lines.length,122);
 const rowIds=lines.slice(1).map(l=>BigInt(l.split(',')[0]));assert.ok(rowIds.every((x,i)=>i===0||x>rowIds[i-1]),'oldest first');
 assert.ok(lines.slice(1).every(l=>l.endsWith(',yes')));
 assert.ok(lines.some(l=>l.includes(`"'=HYPERLINK(""http://x"")"`)),'formula prefixed');
 const exp=(await req(`/admin/audit?tenantId=${T}&action=audit.export`)).entries;assert.equal(exp.length,1);assert.equal(exp[0].actor,'bootstrap');assert.match(exp[0].target,/^121 records action=test\.$/);
 const v=await call(`/admin/audit.csv?tenantId=${T}&actor=nobody`,{key:viewer});assert.equal(v.status,200);assert.equal(v.data,'id,time,actor,action,target,prev_hash,hash,hash_ok\r\n');
 assert.match(((await req(`/admin/audit?tenantId=${T}&action=audit.export`)).entries[0].actor),/^viewer-/);
 const g=await call('/admin/audit.csv?tenantId=gateway&action=admin.create');assert.equal(g.status,200);assert.match(g.headers.get('content-disposition'),/audit-gateway-/);
 await req(`/admin/audit.csv?tenantId=${T}&from=nope`,{status:400});
 // A record edited behind the append-only guard is flagged in the export, and the chain is reported broken.
 const victim=(await db.query("SELECT id,target FROM audit WHERE tenant_id=$1 AND action='test.other' ORDER BY id LIMIT 1",[T])).rows[0];
 const edit=async v=>{const c=await db.connect();try{await c.query('ALTER TABLE audit DISABLE TRIGGER audit_no_change');try{await c.query('UPDATE audit SET target=$1 WHERE id=$2',[v,victim.id]);}finally{await c.query('ALTER TABLE audit ENABLE TRIGGER audit_no_change');}}finally{c.release();}};
 await edit('tampered');
 try{const x=await call(`/admin/audit.csv?tenantId=${T}&action=test.other`);assert.equal(x.headers.get('x-getapad-audit-chain'),'broken:'+victim.id);assert.equal(x.headers.get('x-getapad-audit-mismatched'),'1');
  assert.ok(x.data.split('\r\n').find(l=>l.startsWith(victim.id+',')).endsWith(',no'));}
 finally{await edit(victim.target);}
 assert.equal((await call(`/admin/audit.csv?tenantId=${T}&action=test.other`)).headers.get('x-getapad-audit-chain'),'intact');
});
