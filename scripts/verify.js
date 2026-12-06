#!/usr/bin/env node
// Checks a database (typically just after a restore) with the configured VAULT_KEY:
//   - every table the gateway expects exists,
//   - the audit hash chain is intact (and, with --expect-head, ends at the head recorded at backup time),
//   - a sample of every sealed column opens with the configured keys (catches a wrong VAULT_KEY).
// Prints counts and key ids only. Exit code 1 if anything fails.
//   DATABASE_URL=... VAULT_KEY=... node scripts/verify.js [--expect-head <hash>]
import pg from 'pg';
import {unseal,currentKeyId} from '../src/vault.js';
import {SEALED,sealedRows} from '../src/sealed.js';
import {verifyAudit} from '../src/audit.js';

export const TABLES=['tenants','accounts','apps','grants','audit','console_users','console_sessions','browser_sessions','jobs','submissions','webhook_deliveries','worker_heartbeats'];

export async function verify(db,{sample=20,expectHead=null}={}){
 const problems=[],report={};
 const have=new Set((await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema=current_schema()")).rows.map(r=>r.table_name));
 const missing=TABLES.filter(t=>!have.has(t));if(missing.length)problems.push('missing tables: '+missing.join(', '));
 if(have.has('audit')){
  const a=await verifyAudit(db);report.audit={ok:a.ok,checked:a.checked,head:a.head};
  if(!a.ok)problems.push('audit chain broken at row '+a.brokenAt);
  if(expectHead&&a.head!==expectHead){
   const known=(await db.query('SELECT 1 FROM audit WHERE hash=$1',[expectHead])).rowCount;
   if(!known)problems.push('audit head recorded at backup time is not in this database');
  }
 }
 report.vault={currentKeyId:currentKeyId(),columns:[]};
 for(const s of SEALED){
  const exists=(await db.query('SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 AND column_name=$2',[s.table,s.column])).rowCount;
  if(!exists)continue;
  const rows=(await sealedRows(db,s,{limit:sample})).rows;let opened=0;
  for(const r of rows){try{unseal(r.sealed,s.context(r));opened++;}catch{}}
  report.vault.columns.push({column:s.table+'.'+s.column,sampled:rows.length,opened});
  if(opened<rows.length)problems.push(`${s.table}.${s.column}: ${rows.length-opened} of ${rows.length} sampled values do not open with the configured keys`);
 }
 return {ok:!problems.length,problems,report};
}

async function main(){
 const i=process.argv.indexOf('--expect-head'),expectHead=i>0?process.argv[i+1]:null;
 const db=new pg.Pool({connectionString:process.env.DATABASE_URL});
 try{
  const out=await verify(db,{expectHead});
  if(out.report.audit)console.log(`audit: ${out.report.audit.checked} rows checked, chain ${out.report.audit.ok?'intact':'BROKEN'}, head ${out.report.audit.head||'-'}`);
  for(const c of out.report.vault.columns)console.log(`${c.column}: ${c.opened}/${c.sampled} sampled values open`);
  for(const p of out.problems)console.error('PROBLEM: '+p);
  console.log(out.ok?'OK':'FAILED');process.exitCode=out.ok?0:1;
 }finally{await db.end();}
}
if(import.meta.url===`file://${process.argv[1]}`)main().catch(e=>{console.error(e.message);process.exit(1);});
