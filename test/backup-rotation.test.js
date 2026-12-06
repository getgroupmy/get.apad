// Vault key rotation, the restore check, and a backup/restore round trip, each in a fresh database so
// that values sealed by other tests (with other keys) do not interfere.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,writeFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import pg from 'pg';

const url=process.env.TEST_DATABASE_URL;
const run=(cmd,args,env)=>spawnSync(cmd,args,{env:{...process.env,...env},encoding:'utf8'});
async function canCreateDb(){if(!url)return false;const db=new pg.Pool({connectionString:url});try{return (await db.query('SELECT rolcreatedb OR rolsuper AS ok FROM pg_roles WHERE rolname=current_user')).rows[0].ok;}catch{return false;}finally{await db.end();}}
const pgTools=()=>run('pg_dump',['--version']).status===0&&run('pg_restore',['--version']).status===0&&run('psql',['--version']).status===0;
const skip=!url?'TEST_DATABASE_URL not set':!(await canCreateDb())?'role cannot create databases':false;

test('vault key rotation, restore check, backup and restore',{skip,timeout:120000},async t=>{
 const admin=new pg.Pool({connectionString:url});t.after(()=>admin.end());
 const sfx=randomBytes(4).toString('hex'),names=['getapad_ops_a_'+sfx,'getapad_ops_b_'+sfx];
 for(const n of names)await admin.query(`CREATE DATABASE ${n}`);
 t.after(async()=>{for(const n of names)await admin.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`).catch(()=>{});});
 const dbUrl=n=>{const u=new URL(url);u.pathname='/'+n;return u.href;},A=dbUrl(names[0]),B=dbUrl(names[1]);
 const K1=randomBytes(32).toString('base64'),K2=randomBytes(32).toString('base64'),K3=randomBytes(32).toString('base64');
 const secret=randomBytes(32).toString('hex'),port=31991,base='http://127.0.0.1:'+port;
 async function startServer(key){
  const s=spawn(process.execPath,['src/server.js'],{env:{...process.env,DATABASE_URL:A,ADMIN_TOKEN:secret,VAULT_KEY:key,VAULT_PREVIOUS_KEYS:'',PORT:String(port),MFA_REQUIRED:'false',WEBHOOKS_ENABLED:'false'},stdio:'inherit'});
  let ready=false;for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/ready')).ok;}catch{}if(!ready)await sleep(100);}assert.ok(ready,'server starts');
  return ()=>new Promise(res=>{if(s.exitCode!==null)return res();s.once('exit',res);s.kill('SIGTERM');});
 }
 async function req(path,{method='GET',body,status=200}={}){const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+secret,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();assert.equal(r.status,status,method+' '+path+' '+JSON.stringify(data));return data;}

 // Data sealed with K1: an account credential and a webhook secret.
 let stop=await startServer(K1);
 const tenantId=(await req('/admin/tenants',{method:'POST',body:{name:'Rotation'}})).id;
 await req('/admin/accounts',{method:'POST',body:{tenantId,label:'A',username:'u',password:'p',consent:true,consentReference:'test'}});
 const app=await req('/admin/apps',{method:'POST',body:{tenantId,name:'Client'}});
 await req(`/admin/apps/${app.id}/webhook`,{method:'PUT',body:{tenantId,url:'https://hooks.example.com/apad'}});
 await stop();

 const rotate=(args,env)=>run(process.execPath,['scripts/rotate-vault-key.js',...args],{DATABASE_URL:A,...env});
 const verify=(env,dbu=A)=>run(process.execPath,['scripts/verify.js'],{DATABASE_URL:dbu,VAULT_PREVIOUS_KEYS:'',...env});
 assert.equal(verify({VAULT_KEY:K1}).status,0,'verify passes with the right key');
 const wrong=verify({VAULT_KEY:K3});assert.equal(wrong.status,1);assert.match(wrong.stderr,/do not open/);
 assert.ok(!wrong.stdout.includes(K1)&&!wrong.stderr.includes(K1));

 // Rotate to K2 with K1 as a previous key.
 assert.equal(rotate(['--check'],{VAULT_KEY:K2,VAULT_PREVIOUS_KEYS:K1}).status,1,'check reports values on the old key');
 const r=rotate([],{VAULT_KEY:K2,VAULT_PREVIOUS_KEYS:K1});assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/accounts\.credential_ciphertext: 1 re-sealed/);assert.match(r.stdout,/apps\.webhook_secret_ciphertext: 1 re-sealed/);
 assert.equal(rotate(['--check'],{VAULT_KEY:K2,VAULT_PREVIOUS_KEYS:K1}).status,0);
 assert.equal(rotate([],{VAULT_KEY:K2,VAULT_PREVIOUS_KEYS:K1}).status,0,'running again is harmless');
 assert.equal(verify({VAULT_KEY:K2}).status,0,'everything opens with the new key alone');
 assert.equal(verify({VAULT_KEY:K1}).status,1,'and no longer with the old one');
 // The gateway runs on the new key alone: rotating the webhook secret has to open the old one.
 stop=await startServer(K2);
 await req(`/admin/apps/${app.id}/webhook/rotate`,{method:'POST',body:{tenantId}});
 const st=await req('/admin/status');assert.equal(st.vault.valuesOnOldKeys,0);
 await stop();
 const dbA=new pg.Pool({connectionString:A});t.after(()=>dbA.end());
 assert.equal((await dbA.query("SELECT count(*)::int AS n FROM audit WHERE action='vault.rotate'")).rows[0].n,2);

 if(!pgTools()){t.diagnostic('pg_dump/pg_restore/psql not installed: backup round trip skipped');return;}
 const dump=run('pg_dump',['--version']).stdout.match(/(\d+)/)[1],server=(await admin.query('SHOW server_version_num')).rows[0].server_version_num.slice(0,2);
 if(Number(dump)!==Number(server)){t.diagnostic(`pg_dump ${dump} does not match the server (${server}): backup round trip skipped`);return;}
 const dir=mkdtempSync(join(tmpdir(),'getapad-backup-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const b=run('bash',['scripts/backup.sh',dir],{DATABASE_URL:A});assert.equal(b.status,0,b.stderr);
 const file=join(dir,readdirSync(dir).find(f=>f.endsWith('.dump')));
 assert.ok(readdirSync(dir).some(f=>f.endsWith('.dump.sha256'))&&readdirSync(dir).some(f=>f.endsWith('.audit-head')));
 // Wrong key: restored, but the check fails.
 const bad=run('bash',['scripts/restore.sh',file],{DATABASE_URL:B,VAULT_KEY:K3,VAULT_PREVIOUS_KEYS:''});assert.equal(bad.status,1);assert.match(bad.stdout,/FAILED/);
 const ok=run('bash',['scripts/restore.sh',file],{DATABASE_URL:B,VAULT_KEY:K2,VAULT_PREVIOUS_KEYS:''});assert.equal(ok.status,0,ok.stdout+ok.stderr);assert.match(ok.stdout,/Checksum OK[\s\S]*chain intact[\s\S]*OK/);
 const dbB=new pg.Pool({connectionString:B});t.after(()=>dbB.end());
 assert.equal((await dbB.query('SELECT count(*)::int AS n FROM apps')).rows[0].n,1);
 // The restored audit log keeps its append-only protection.
 await assert.rejects(dbB.query('DELETE FROM audit'));
 // A damaged file is refused before anything is touched.
 writeFileSync(file,'corrupted',{flag:'a'});
 const damaged=run('bash',['scripts/restore.sh',file],{DATABASE_URL:B,VAULT_KEY:K2});assert.notEqual(damaged.status,0);
});
