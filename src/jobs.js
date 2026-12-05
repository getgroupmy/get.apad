// Job queue on PostgreSQL. A job runs under a lease held by one worker; the unique index
// jobs_one_running_per_account (db/003.sql) guarantees at most one running job per APAD account.
import {randomUUID} from 'node:crypto';
import {seal} from './vault.js';
import {jobContext} from './portal/session.js';

export const LEASE_SECONDS=120;
export const MAX_QUEUED_PER_ACCOUNT=5;
// Scope an API client needs for each job kind; null means console-only (no client may request it).
export const JOB_SCOPE={session_check:null,lookup:'lookup'};

// input (lookups only) is sealed to the job, since it may hold personal data.
export async function enqueue(c,{tenantId,accountId,appId=null,kind,requestedBy,lookup=null,input=null}){
 if(!(kind in JOB_SCOPE))throw Error('unknown job kind');
 // Lock the account row so concurrent enqueues cannot both slip under the per-account limit.
 await c.query('SELECT 1 FROM accounts WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,accountId]);
 const q=await c.query("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND account_id=$2 AND status='queued'",[tenantId,accountId]);
 if(q.rows[0].n>=MAX_QUEUED_PER_ACCOUNT)return null;
 const id=randomUUID();
 await c.query('INSERT INTO jobs(id,tenant_id,account_id,app_id,kind,requested_by,lookup,input_ciphertext) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[id,tenantId,accountId,appId,kind,requestedBy,lookup,input===null?null:seal(JSON.stringify(input),jobContext(tenantId,id))]);
 return id;
}

// Oldest queued job whose account has nothing running. If another worker starts a job for the same
// account between our SELECT and UPDATE, the unique index rejects ours and we try the next one.
export async function claim(db,worker){
 for(let tries=0;tries<5;tries++){
  const c=await db.connect();
  try{
   await c.query('BEGIN');
   const q=await c.query(`SELECT id FROM jobs j WHERE status='queued' AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.tenant_id=j.tenant_id AND r.account_id=j.account_id AND r.status='running') ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1`);
   if(!q.rowCount){await c.query('ROLLBACK');return null;}
   const u=await c.query(`UPDATE jobs SET status='running',worker=$2,started_at=now(),lease_until=now()+make_interval(secs=>$3) WHERE id=$1 RETURNING id,tenant_id,account_id,app_id,kind,lookup,input_ciphertext`,[q.rows[0].id,worker,LEASE_SECONDS]);
   await c.query('COMMIT');return u.rows[0];
  }catch(e){await c.query('ROLLBACK').catch(()=>{});if(e.code!=='23505')throw e;}
  finally{c.release();}
 }
 return null;
}

export const renew=(db,id,worker)=>db.query("UPDATE jobs SET lease_until=now()+make_interval(secs=>$3) WHERE id=$1 AND worker=$2 AND status='running'",[id,worker,LEASE_SECONDS]);

// Only the worker holding the job may finish it. Returns false if the lease was lost.
// output is the sealed typed lookup result, if any.
export async function finish(db,id,worker,{status,result=null,error=null,output=null}){
 const q=await db.query("UPDATE jobs SET status=$3,result=$4,error=$5,output_ciphertext=$6,finished_at=now(),lease_until=NULL WHERE id=$1 AND worker=$2 AND status='running' RETURNING id",[id,worker,status,result,error,output]);
 return q.rowCount===1;
}

// A job whose lease ran out may or may not have acted on the portal: record that, never re-run it.
export async function expireLeases(db){
 const q=await db.query("UPDATE jobs SET status='failed',error='lease_expired: outcome unknown',finished_at=now(),lease_until=NULL WHERE status='running' AND lease_until<now() RETURNING id");
 return q.rowCount;
}

// Lookup inputs and results are kept only for a limited time after the job finishes.
export async function purgeResults(db,hours=Number(process.env.JOB_RESULT_TTL_HOURS||24)){
 const q=await db.query("UPDATE jobs SET input_ciphertext=NULL,output_ciphertext=NULL WHERE (input_ciphertext IS NOT NULL OR output_ciphertext IS NOT NULL) AND finished_at IS NOT NULL AND finished_at<=now()-make_interval(secs=>$1)",[hours*3600]);
 return q.rowCount;
}
