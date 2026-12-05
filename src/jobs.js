// Job queue on PostgreSQL. A job runs under a lease held by one worker; the unique index
// jobs_one_running_per_account (db/003.sql) guarantees at most one running job per APAD account.
import {randomUUID} from 'node:crypto';

export const LEASE_SECONDS=120;
export const MAX_QUEUED_PER_ACCOUNT=5;
// Scope an API client needs for each job kind; null means console-only (no client may request it).
export const JOB_SCOPE={session_check:null};

export async function enqueue(c,{tenantId,accountId,appId=null,kind,requestedBy}){
 if(!(kind in JOB_SCOPE))throw Error('unknown job kind');
 // Lock the account row so concurrent enqueues cannot both slip under the per-account limit.
 await c.query('SELECT 1 FROM accounts WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,accountId]);
 const q=await c.query("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND account_id=$2 AND status='queued'",[tenantId,accountId]);
 if(q.rows[0].n>=MAX_QUEUED_PER_ACCOUNT)return null;
 const id=randomUUID();
 await c.query('INSERT INTO jobs(id,tenant_id,account_id,app_id,kind,requested_by) VALUES($1,$2,$3,$4,$5,$6)',[id,tenantId,accountId,appId,kind,requestedBy]);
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
   const u=await c.query(`UPDATE jobs SET status='running',worker=$2,started_at=now(),lease_until=now()+make_interval(secs=>$3) WHERE id=$1 RETURNING id,tenant_id,account_id,app_id,kind`,[q.rows[0].id,worker,LEASE_SECONDS]);
   await c.query('COMMIT');return u.rows[0];
  }catch(e){await c.query('ROLLBACK').catch(()=>{});if(e.code!=='23505')throw e;}
  finally{c.release();}
 }
 return null;
}

export const renew=(db,id,worker)=>db.query("UPDATE jobs SET lease_until=now()+make_interval(secs=>$3) WHERE id=$1 AND worker=$2 AND status='running'",[id,worker,LEASE_SECONDS]);

// Only the worker holding the job may finish it. Returns false if the lease was lost.
export async function finish(db,id,worker,{status,result=null,error=null}){
 const q=await db.query("UPDATE jobs SET status=$3,result=$4,error=$5,finished_at=now(),lease_until=NULL WHERE id=$1 AND worker=$2 AND status='running' RETURNING id",[id,worker,status,result,error]);
 return q.rowCount===1;
}

// A job whose lease ran out may or may not have acted on the portal: record that, never re-run it.
export async function expireLeases(db){
 const q=await db.query("UPDATE jobs SET status='failed',error='lease_expired: outcome unknown',finished_at=now(),lease_until=NULL WHERE status='running' AND lease_until<now() RETURNING id");
 return q.rowCount;
}
