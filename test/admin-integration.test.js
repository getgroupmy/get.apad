import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';
import {codeAt,stepAt} from '../src/totp.js';
test('console sessions and tenant isolation against PostgreSQL',{skip:!process.env.TEST_DATABASE_URL,timeout:30000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});await resetSignInLimits(db);
 const {readFile}=await import('node:fs/promises');
 await db.query(await readFile(new URL('../db/001.sql',import.meta.url),'utf8'));await db.end();
 const secret=randomBytes(32).toString('hex'),port=31983,base='http://127.0.0.1:'+port;
 const child=spawn(process.execPath,['src/server.js'],{env:{...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,VAULT_KEY:randomBytes(32).toString('base64'),PORT:String(port)},stdio:'inherit'});
 t.after(()=>child.kill());
 let ready=false;for(let i=0;i<100;i++){if(child.exitCode!==null)break;try{ready=(await fetch(base+'/health')).ok;if(ready)break;}catch{}await sleep(100);}assert.ok(ready,'server starts');
 async function req(path,{method='GET',token=secret,body,status=200}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();assert.equal(r.status,status,JSON.stringify(data));return data;}
 const suffix=randomBytes(4).toString('hex'),password='test-long-password';
 const a=await req('/admin/tenants',{method:'POST',body:{name:'Tenant A '+suffix}}),b=await req('/admin/tenants',{method:'POST',body:{name:'Tenant B '+suffix}});
 const user=await req('/admin/users',{method:'POST',body:{username:'operator-'+suffix,password,role:'operator',tenantId:a.id}});
 await req('/admin/users',{method:'POST',body:{username:'viewer-'+suffix,password,role:'viewer',tenantId:a.id}});
 const signIn=role=>req('/admin/session/login',{method:'POST',body:{username:role+'-'+suffix,password},token:''});
 // MFA is required by default: a password-only session can reach enrolment and nothing else.
 // Codes are pinned to explicit steps (not "now") so a 30-second boundary mid-test cannot change the outcome.
 const secrets={},used={};const at=(role,step)=>codeAt(secrets[role],step);
 async function enrol(role,step=stepAt()){const token=(await signIn(role)).token;assert.ok(token);await req('/admin/snapshot',{token,status:403});assert.equal((await req('/admin/session/me',{token})).mfaRequired,true);
  const setup=await req('/admin/session/mfa/setup',{method:'POST',token});assert.match(setup.svg,/^<svg/);assert.match(setup.uri,/^otpauth:\/\/totp\//);secrets[role]=setup.secret;
  await req('/admin/session/mfa/enable',{method:'POST',token,body:{code:codeAt(setup.secret,stepAt()-5)},status:400});
  await req('/admin/session/mfa/enable',{method:'POST',token,body:{code:at(role,step)}});used[role]=step;await req('/admin/session/mfa/setup',{method:'POST',token,status:409});return token;}
 const op=await enrol('operator'),viewer=await enrol('viewer');
 // Next sign-in: the password yields only a challenge; the code that enabled MFA cannot be replayed.
 {const first=await signIn('operator');assert.equal(first.token,undefined);assert.equal(first.mfaRequired,true);
  await req('/admin/session/mfa',{method:'POST',token:'',body:{challenge:first.challenge,code:at('operator',used.operator)},status:401});
  const second=await req('/admin/session/mfa',{method:'POST',token:'',body:{challenge:first.challenge,code:at('operator',used.operator+1)}});await req('/admin/snapshot',{token:second.token});
  await req('/admin/session/mfa',{method:'POST',token:'',body:{challenge:first.challenge,code:at('operator',used.operator+1)},status:401});
  // Five wrong codes end a challenge, even before a right one.
  const third=await signIn('operator');for(let i=0;i<5;i++)await req('/admin/session/mfa',{method:'POST',token:'',body:{challenge:third.challenge,code:at('operator',used.operator-5)},status:401});
  await req('/admin/session/mfa',{method:'POST',token:'',body:{challenge:third.challenge,code:at('operator',used.operator+1)},status:401});
  await req('/admin/session/logout',{method:'POST',token:second.token});}
 // Owner reset (lost phone): sessions end, the user enrols again. Operators cannot reset.
 {const viewerUser=(await req('/admin/users')).find(x=>x.username==='viewer-'+suffix);assert.equal(viewerUser.mfa_enabled,true);
  await req('/admin/users/'+viewerUser.id+'/mfa/reset',{method:'POST',token:op,status:403});
  await req('/admin/users/'+viewerUser.id+'/mfa/reset',{method:'POST'});await req('/admin/snapshot',{token:viewer,status:401});
  assert.equal((await req('/admin/users')).find(x=>x.id===viewerUser.id).mfa_enabled,false);}
 const viewerAgain=await enrol('viewer',used.viewer+1);
 const consent={consent:true,consentReference:'Test authorisation'};
 await req('/admin/accounts',{method:'POST',token:op,body:{tenantId:a.id,label:'No consent',username:'dummy',password:'dummy'},status:400});
 const account=await req('/admin/accounts',{method:'POST',token:op,body:{tenantId:a.id,label:'Test account',username:'dummy',password:'dummy',...consent}});
 await req('/admin/accounts',{method:'POST',token:op,body:{tenantId:b.id,label:'Denied',username:'dummy',password:'dummy',...consent},status:403});
 await req('/admin/apps',{method:'POST',token:viewerAgain,body:{tenantId:a.id,name:'Denied'},status:403});
 await req('/admin/users',{token:op,status:403});
 const app=await req('/admin/apps',{method:'POST',token:op,body:{tenantId:a.id,name:'App'}});
 await req('/admin/grants',{method:'PUT',token:op,body:{tenantId:a.id,accountId:account.id,appId:app.id,permissions:['lookup']}});
 const visible=await req('/v1/accounts',{token:app.key});assert.equal(visible.length,1);assert.equal(visible[0].id,account.id);
 // Lookup permission only: preparing a submission is refused before anything else is checked.
 await req('/v1/accounts/'+account.id+'/submissions',{method:'POST',token:app.key,body:{type:'x',idempotencyKey:'key-12345',payload:{}},status:403});
 await req('/v1/accounts/'+account.id+'/lookup',{method:'POST',token:app.key,status:503});
 // Many-to-many batch editing: all or nothing, tenant-checked, viewers refused.
 {const acc2=await req('/admin/accounts',{method:'POST',token:op,body:{tenantId:a.id,label:'Second',username:'dummy',password:'dummy',...consent}});const app2=await req('/admin/apps',{method:'POST',token:op,body:{tenantId:a.id,name:'App 2'}});
  const batch=(changes,opts={})=>req('/admin/grants/batch',{method:'PUT',token:op,body:{tenantId:a.id,changes},...opts});
  await req('/admin/grants/batch',{method:'PUT',token:viewerAgain,body:{tenantId:a.id,changes:[{accountId:acc2.id,appId:app2.id,permissions:['lookup']}]},status:403});
  await batch([{accountId:acc2.id,appId:app2.id,permissions:['lookup']},{accountId:acc2.id,appId:app2.id,permissions:[]}],{status:400});
  await batch([{accountId:acc2.id,appId:app2.id,permissions:['delete']}],{status:400});
  await batch([{accountId:acc2.id,appId:app2.id,permissions:['lookup']},{accountId:acc2.id,appId:b.id,permissions:['lookup']}],{status:404});
  assert.equal((await req('/v1/accounts',{token:app2.key})).length,0,'nothing applied when one change fails');
  assert.deepEqual(await batch([{accountId:account.id,appId:app.id,permissions:['lookup','prepare']},{accountId:acc2.id,appId:app2.id,permissions:['lookup']},{accountId:account.id,appId:app2.id,permissions:['prepare']}]),{updated:3});
  assert.deepEqual((await req('/v1/accounts',{token:app2.key})).map(x=>x.label).sort(),['Second','Test account']);
  assert.deepEqual((await req('/v1/accounts',{token:app.key}))[0].scopes,['lookup','prepare']);
  await batch([{accountId:account.id,appId:app2.id,permissions:[]}]);assert.deepEqual((await req('/v1/accounts',{token:app2.key})).map(x=>x.label),['Second']);
  await req('/admin/accounts/'+acc2.id+'/revoke',{method:'POST',token:op,body:{tenantId:a.id}});await batch([{accountId:acc2.id,appId:app2.id,permissions:['lookup']}],{status:409});
  assert.deepEqual(await req('/ready',{token:''}),{status:'ready',database:'ok',liveAutomation:false});}
 const snapshot=await req('/admin/snapshot',{token:viewerAgain});assert.deepEqual(snapshot.tenants.map(x=>x.id),[a.id]);assert.equal(snapshot.accounts[0].credential_ciphertext,undefined);assert.equal(snapshot.apps[0].key_hash,undefined);assert.equal(snapshot.audit.find(x=>x.action==='account.create').actor,'operator-'+suffix);
 assert.equal(snapshot.accounts[0].consent_by,'operator-'+suffix);
 // API key rotation: old key stops at once, new key works; viewers and other tenants cannot rotate.
 await req('/admin/apps/'+app.id+'/rotate',{method:'POST',token:viewerAgain,body:{tenantId:a.id},status:403});
 await req('/admin/apps/'+app.id+'/rotate',{method:'POST',body:{tenantId:b.id},status:404});
 const rotated=await req('/admin/apps/'+app.id+'/rotate',{method:'POST',token:op,body:{tenantId:a.id}});
 await req('/v1/accounts',{token:app.key,status:401});assert.equal((await req('/v1/accounts',{token:rotated.key})).length,1);
 // Account revocation: credentials wiped, assignments end and cannot be re-enabled.
 await req('/admin/accounts/'+account.id+'/revoke',{method:'POST',token:op,body:{tenantId:a.id}});
 assert.equal((await req('/v1/accounts',{token:rotated.key})).length,0);
 await req('/v1/accounts/'+account.id+'/lookup',{method:'POST',token:rotated.key,status:403});
 await req('/admin/grants',{method:'PUT',token:op,body:{tenantId:a.id,accountId:account.id,appId:app.id,permissions:['lookup']},status:409});
 await req('/admin/accounts/'+account.id+'/revoke',{method:'POST',token:op,body:{tenantId:a.id},status:404});
 {const c=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});const row=(await c.query('SELECT credential_ciphertext,active FROM accounts WHERE id=$1',[account.id])).rows[0];assert.deepEqual(row,{credential_ciphertext:'',active:false});
 // Audit records are append-only and hash-chained; a change made with the guard disabled is detected.
  await assert.rejects(c.query("UPDATE audit SET actor='x' WHERE target=$1",[account.id]),/append-only/);await assert.rejects(c.query('DELETE FROM audit'),/append-only/);
  assert.equal((await req('/admin/audit/verify')).ok,true);
  const victim=(await c.query("SELECT id,actor FROM audit WHERE action='account.revoke' AND target=$1",[account.id])).rows[0];
  const edit=async v=>{await c.query('ALTER TABLE audit DISABLE TRIGGER audit_no_change');try{await c.query('UPDATE audit SET actor=$1 WHERE id=$2',[v,victim.id]);}finally{await c.query('ALTER TABLE audit ENABLE TRIGGER audit_no_change');}};
  await edit('someone-else');try{const v=await req('/admin/audit/verify');assert.equal(v.ok,false);assert.equal(v.brokenAt,String(victim.id));}finally{await edit(victim.actor);}
  assert.equal((await req('/admin/audit/verify')).ok,true);await req('/admin/audit/verify',{token:op,status:403});await c.end();}
 // API client revocation and per-key rate limiting.
 await req('/admin/apps/'+app.id+'/revoke',{method:'POST',token:op,body:{tenantId:a.id}});await req('/v1/accounts',{token:rotated.key,status:401});
 const statuses=[];for(let i=0;i<35;i++)statuses.push((await fetch(base+'/v1/accounts',{headers:{Authorization:'Bearer not-a-key-'+suffix}})).status);assert.ok(statuses.includes(429),'rate limit applies');
 await req('/admin/users/'+user.id+'/revoke',{method:'POST'});await req('/admin/snapshot',{token:op,status:401});
 await req('/admin/session/logout',{method:'POST',token:viewerAgain});await req('/admin/snapshot',{token:viewerAgain,status:401});
});
