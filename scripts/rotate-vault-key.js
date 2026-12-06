#!/usr/bin/env node
// Re-seals every sealed value with the current VAULT_KEY.
//
// 1. Generate a new key:  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
// 2. Deploy with VAULT_KEY=<new> and VAULT_PREVIOUS_KEYS=<old> (server, worker and this script).
// 3. Run:  npm run rotate-vault-key           (re-seals; safe to run again)
//          npm run rotate-vault-key -- --check  (exit 1 while anything is still on an old key)
// 4. When --check passes, remove the old key from VAULT_PREVIOUS_KEYS everywhere and destroy it.
//    Backups taken before the rotation still need the old key: keep it as long as those backups.
//
// Prints counts only, never values.
import pg from 'pg';
import {seal,unseal,currentKeyId} from '../src/vault.js';
import {SEALED,sealedRows} from '../src/sealed.js';

export async function rotate(db,{check=false}={}){
 const kid=currentKeyId(),report=[];
 for(const s of SEALED){
  const exists=(await db.query('SELECT 1 FROM information_schema.columns WHERE table_name=$1 AND column_name=$2',[s.table,s.column])).rowCount;
  if(!exists)continue;
  const notCurrent=`AND ${s.column} NOT LIKE 'k1.${kid}.%'`;
  const pending=(await db.query(`SELECT count(*)::int AS n FROM ${s.table} WHERE ${s.column} IS NOT NULL AND ${s.column}<>'' ${notCurrent}`)).rows[0].n;
  const line={column:s.table+'.'+s.column,pending,resealed:0,failed:0};report.push(line);
  if(check||!pending)continue;
  const failed=new Set();
  for(;;){
   const rows=(await sealedRows(db,s,{afterSql:notCurrent})).rows.filter(r=>!failed.has(r.sealed));
   if(!rows.length)break;
   let progress=0;
   for(const r of rows){
    let fresh;
    try{fresh=seal(unseal(r.sealed,s.context(r)),s.context(r));}catch{failed.add(r.sealed);line.failed++;continue;}
    // Only replaces the value it read, so a concurrent change is never overwritten.
    const where=s.key.map((k,i)=>`${k}=$${i+3}`).join(' AND ');
    const u=await db.query(`UPDATE ${s.table} SET ${s.column}=$1 WHERE ${s.column}=$2 AND ${where}`,[fresh,r.sealed,...s.key.map(k=>r[k])]);
    line.resealed+=u.rowCount;progress+=u.rowCount;
   }
   if(!progress)break;
  }
 }
 return {keyId:kid,report,remaining:report.reduce((n,l)=>n+(check?l.pending:l.pending-l.resealed),0),failed:report.reduce((n,l)=>n+l.failed,0)};
}

async function main(){
 const check=process.argv.includes('--check');
 const db=new pg.Pool({connectionString:process.env.DATABASE_URL});
 try{
  const out=await rotate(db,{check});
  for(const l of out.report)console.log(`${l.column}: ${check?l.pending+' on an old key':l.resealed+' re-sealed'+(l.failed?', '+l.failed+' could not be opened':'')}`);
  if(!check)await db.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES(NULL,$1,$2,$3)',['operator-script','vault.rotate','key '+out.keyId+': '+out.report.reduce((n,l)=>n+l.resealed,0)+' re-sealed']);
  console.log(check?(out.remaining?`${out.remaining} value(s) still on an old key.`:`Everything is sealed with key ${out.keyId}.`):`Done. Current key ${out.keyId}.`+(out.failed?` ${out.failed} value(s) could not be opened with any configured key.`:''));
  process.exitCode=(check&&out.remaining)||out.failed?1:0;
 }finally{await db.end();}
}
if(import.meta.url===`file://${process.argv[1]}`)main().catch(e=>{console.error(e.message);process.exit(1);});
