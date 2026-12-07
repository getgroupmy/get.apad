// Console sign-in sessions against PostgreSQL: listing your own, ending one or all others, changing your
// password (which ends the others), an owner signing a user out everywhere, and the audit records.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';
import {resetSignInLimits} from './fixtures/limits.js';

const FIREFOX='Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0';
const SAFARI='Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

test('console sign-in sessions',{skip:!process.env.TEST_DATABASE_URL,timeout:120000},async t=>{
 const db=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});t.after(()=>db.end());await resetSignInLimits(db);
 const secret=randomBytes(32).toString('hex'),port=31975,base='http://127.0.0.1:'+port;
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,ADMIN_TOKEN:secret,PORT:String(port),MFA_REQUIRED:'false',PORTAL_ADAPTER:'disabled',
  VAULT_KEY:randomBytes(32).toString('base64'),ALERTS_ENABLED:'false',WEBHOOKS_ENABLED:'false'};
 const server=spawn(process.execPath,['src/server.js'],{env,stdio:'inherit'});t.after(()=>server.kill());
 let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
 async function call(path,{method='GET',body,key=secret,agent}={}){const r=await fetch(base+path,{method,headers:{...(key?{Authorization:'Bearer '+key}:{}),...(agent?{'User-Agent':agent}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const text=await r.text();let data=text;try{data=JSON.parse(text);}catch{}return {status:r.status,data};}
 async function req(path,{status=200,...o}={}){const r=await call(path,o);assert.equal(r.status,status,(o.method||'GET')+' '+path+' '+JSON.stringify(r.data).slice(0,300));return r.data;}
 const sfx=randomBytes(3).toString('hex'),password='long-test-password-'+sfx;
 const T=(await req('/admin/tenants',{method:'POST',body:{name:'Sessions '+sfx}})).id;
 const users={};for(const [name,role,tenantId] of [['ann','operator',T],['bob','operator',T],['vic','viewer',T],['oz','owner',null]])users[name]={id:(await req('/admin/users',{method:'POST',body:{username:name+'-'+sfx,password,role,tenantId}})).id,username:name+'-'+sfx};
 const signIn=(who,agent,pw=password,status=200)=>req('/admin/session/login',{method:'POST',key:'',agent,body:{username:users[who].username,password:pw},status}).then(r=>r.token);
 const audits=async action=>(await db.query('SELECT tenant_id,actor,target FROM audit WHERE action=$1 AND (actor LIKE $2 OR target LIKE $3) ORDER BY id',[action,'%-'+sfx,'%'])).rows.filter(a=>a.actor.endsWith('-'+sfx));

 // Two sign-ins, each listed with its device and address; only the caller's own.
 const a1=await signIn('ann',FIREFOX),a2=await signIn('ann',SAFARI),b1=await signIn('bob',FIREFOX);
 let list=(await req('/admin/session/list',{key:a1})).sessions;
 assert.equal(list.length,2);assert.deepEqual(list.map(x=>x.device).sort(),['Firefox on Linux','Safari on iOS']);
 assert.deepEqual(list.filter(x=>x.current).map(x=>x.device),['Firefox on Linux']);
 assert.ok(list.every(x=>x.ip&&x.createdAt&&x.lastSeenAt&&x.expiresAt&&x.twoStep===false));assert.ok(!JSON.stringify(list).includes(a1)&&!JSON.stringify(list).includes(a2),'no tokens');
 assert.deepEqual(await req('/admin/session/list',{status:400}),{error:'named_user_required'});
 const bobSession=(await req('/admin/session/list',{key:b1})).sessions[0].id;
 assert.deepEqual(await req('/admin/session/end',{method:'POST',key:a1,body:{sessionId:bobSession},status:404}),{error:'not_found'},'not someone else\'s');
 await req('/admin/session/end',{method:'POST',key:a1,body:{sessionId:'nope'},status:400});

 // Ending one session by id, then all others.
 const a3=await signIn('ann',SAFARI);
 const safari=(await req('/admin/session/list',{key:a1})).sessions.find(x=>x.device==='Safari on iOS'&&!x.current);
 assert.deepEqual(await req('/admin/session/end',{method:'POST',key:a1,body:{sessionId:safari.id}}),{ok:true,current:false});
 assert.equal((await req('/admin/session/list',{key:a1})).sessions.length,2);
 assert.deepEqual(await req('/admin/session/end-others',{method:'POST',key:a1}),{ended:1});
 await req('/admin/session/me',{key:a2,status:401});await req('/admin/session/me',{key:a3,status:401});await req('/admin/session/me',{key:a1});
 assert.deepEqual(await req('/admin/session/end-others',{method:'POST',key:a1}),{ended:0});
 // Ending the current one signs out.
 const mine=(await req('/admin/session/list',{key:a1})).sessions[0].id;
 assert.deepEqual(await req('/admin/session/end',{method:'POST',key:a1,body:{sessionId:mine}}),{ok:true,current:true});await req('/admin/session/me',{key:a1,status:401});

 // Changing the password: checked, and every other session ends.
 await resetSignInLimits(db);
 const b2=await signIn('bob',SAFARI);
 assert.deepEqual(await req('/admin/session/password',{method:'POST',key:b1,body:{currentPassword:'wrong-password-123',newPassword:'another-long-password'},status:403}),{error:'wrong_password'});
 assert.deepEqual(await req('/admin/session/password',{method:'POST',key:b1,body:{currentPassword:password,newPassword:'short'},status:400}),{error:'invalid_password'});
 assert.deepEqual(await req('/admin/session/password',{method:'POST',key:b1,body:{currentPassword:password,newPassword:password},status:400}),{error:'same_password'});
 assert.deepEqual(await req('/admin/session/password',{method:'POST',key:b1,body:{currentPassword:password,newPassword:'new-long-password-'+sfx}}),{ended:1});
 await req('/admin/session/me',{key:b2,status:401});await req('/admin/session/me',{key:b1});
 await signIn('bob',FIREFOX,password,401);const b3=await signIn('bob',FIREFOX,'new-long-password-'+sfx);assert.ok(b3);
 assert.deepEqual(await req('/admin/session/password',{method:'POST',body:{currentPassword:'x',newPassword:'y'},status:400}),{error:'named_user_required'});

 // Owners: counts in the user list, another user's sessions, and signing them out everywhere.
 await resetSignInLimits(db);
 const oz=await signIn('oz',FIREFOX);
 let row=(await req('/admin/users',{key:oz})).find(u=>u.id===users.bob.id);assert.equal(row.sessions,2);assert.ok(row.last_seen_at);
 assert.equal((await req(`/admin/users/${users.bob.id}/sessions`,{key:oz})).sessions.length,2);
 const v=await signIn('vic',FIREFOX);
 await req(`/admin/users/${users.bob.id}/sessions/end`,{method:'POST',key:v,status:403});await req(`/admin/users/${users.bob.id}/sessions`,{key:b3,status:403});
 assert.deepEqual(await req(`/admin/users/${users.oz.id}/sessions/end`,{method:'POST',key:oz,status:400}),{error:'invalid_target'});
 await req('/admin/users/00000000-0000-4000-8000-000000000000/sessions/end',{method:'POST',key:oz,status:404});
 assert.deepEqual(await req(`/admin/users/${users.bob.id}/sessions/end`,{method:'POST',key:oz}),{ended:2});
 await req('/admin/session/me',{key:b1,status:401});await req('/admin/session/me',{key:b3,status:401});
 assert.equal((await req('/admin/users',{key:oz})).find(u=>u.id===users.bob.id).sessions,0);
 assert.ok(await signIn('bob',FIREFOX,'new-long-password-'+sfx),'still active: can sign in again');
 await req('/admin/session/logout',{method:'POST',key:v});

 // Audit: who, what, and the organisation's log for its users (the gateway's for owners).
 const signIns=await audits('admin.sign_in');assert.equal(signIns.length,9);assert.ok(signIns.every(a=>/ session=[0-9a-f-]{36} mfa=no$/.test(a.target)));
 assert.equal(signIns.find(a=>a.actor===users.oz.username).tenant_id,null);assert.equal(signIns.find(a=>a.actor===users.ann.username).tenant_id,T);
 assert.deepEqual((await audits('admin.session_end')).map(a=>[a.actor,a.target]),[[users.ann.username,`${users.ann.id} session=${safari.id}`],[users.ann.username,`${users.ann.id} session=${mine}`]]);
 assert.deepEqual((await audits('admin.session_end_others')).map(a=>[a.actor,a.target]),[[users.ann.username,`${users.ann.id} count=1`]]);
 assert.deepEqual((await audits('admin.password_change')).map(a=>[a.actor,a.target]),[[users.bob.username,`${users.bob.id} ended=1`]]);
 assert.deepEqual((await audits('admin.sessions_end')).map(a=>[a.tenant_id,a.actor,a.target]),[[T,users.oz.username,`${users.bob.id} count=2`]]);
 assert.equal((await audits('admin.sign_out')).filter(a=>a.actor===users.vic.username).length,1);
 const all=JSON.stringify(await db.query("SELECT target FROM audit WHERE action LIKE 'admin.%' AND actor LIKE $1",['%-'+sfx]).then(r=>r.rows));assert.ok(!all.includes('127.0.0.1')&&!all.includes('::1'),'no addresses in the audit log');
});
