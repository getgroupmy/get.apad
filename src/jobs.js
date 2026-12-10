// Job queue on PostgreSQL. A job runs under a lease held by one worker; the unique index
// jobs_one_running_per_account (db/003.sql) guarantees at most one running job per APAD account.
import {randomUUID} from 'node:crypto';
import {seal} from './vault.js';
import {jobContext} from './portal/session.js';
import {permits} from './policy.js';
import {PAUSED} from './account-pause.js';

export const LEASE_SECONDS=120;
export const MAX_QUEUED_PER_ACCOUNT=5;
// Scope an API client needs for each job kind; null means console-only (no client may request it).
// reconcile is read-only and started by the gateway itself or a console user, never by a client.
export const JOB_SCOPE={session_check:null,lookup:'lookup',submit:'submit',reconcile:null};

// input (lookups only) is sealed to the job, since it may hold personal data.
export async function enqueue(c,{tenantId,accountId,appId=null,kind,requestedBy,lookup=null,input=null,submissionId=null,batchId=null}){
 if(!(kind in JOB_SCOPE))throw Error('unknown job kind');
 // Lock the account row so concurrent enqueues cannot both slip under the per-account limit.
 await c.query('SELECT 1 FROM accounts WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,accountId]);
 const q=await c.query("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND account_id=$2 AND status='queued'",[tenantId,accountId]);
 if(q.rows[0].n>=MAX_QUEUED_PER_ACCOUNT)return null;
 const id=randomUUID();
 await c.query('INSERT INTO jobs(id,tenant_id,account_id,app_id,kind,requested_by,lookup,input_ciphertext,submission_id,batch_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[id,tenantId,accountId,appId,kind,requestedBy,lookup,input===null?null:seal(JSON.stringify(input),jobContext(tenantId,id)),submissionId,batchId]);
 return id;
}

// Re-check, at execution time, everything that allowed the job to be queued.
export async function stillAllowed(db,job){
 const a=await db.query('SELECT active,consent_at FROM accounts WHERE tenant_id=$1 AND id=$2',[job.tenant_id,job.account_id]);
 if(!a.rows[0]?.active||!a.rows[0].consent_at)return 'account_not_active';
 const scope=JOB_SCOPE[job.kind];
 if(job.app_id){
  if(!scope)return 'forbidden';
  const g=await db.query('SELECT g.*,(a.active AND a.consent_at IS NOT NULL) AS account_active,s.active AS app_active,s.max_scopes,(g.expires_at IS NULL OR g.expires_at>now()) AS unexpired FROM grants g JOIN accounts a ON a.tenant_id=g.tenant_id AND a.id=g.account_id JOIN apps s ON s.tenant_id=g.tenant_id AND s.id=g.app_id WHERE g.tenant_id=$1 AND g.account_id=$2 AND g.app_id=$3',[job.tenant_id,job.account_id,job.app_id]);
  if(!permits(g.rows[0],scope))return 'forbidden';
 }
 return null;
}

// Oldest queued job whose account has nothing running. If another worker starts a job for the same
// account between our SELECT and UPDATE, the unique index rejects ours and we try the next one.
// Jobs of a paused account (db/021.sql) wait in the queue.
// sandbox: true takes only sandbox organisations' jobs (src/sandbox.js), false only live ones; the
// portal worker always passes false, so a sandbox job can never reach a portal.
// tenantId+accountId (both or neither) limit the claim to one account, for the live runner.
export async function claim(db,worker,{sandbox,tenantId=null,accountId=null}={}){
 if(typeof sandbox!=='boolean')throw Error('claim needs sandbox: true or false');
 for(let tries=0;tries<5;tries++){
  const c=await db.connect();
  try{
   await c.query('BEGIN');
   const q=await c.query(`SELECT id FROM jobs j WHERE status='queued' AND (SELECT sandbox FROM tenants t WHERE t.id=j.tenant_id)=$1 AND ($2::uuid IS NULL OR (j.tenant_id=$2 AND j.account_id=$3)) AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.tenant_id=j.tenant_id AND r.account_id=j.account_id AND r.status='running')
    AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.tenant_id=j.tenant_id AND a.id=j.account_id AND ${PAUSED('a')}) ORDER BY created_at FOR UPDATE OF j SKIP LOCKED LIMIT 1`,[sandbox,tenantId,accountId]);
   if(!q.rowCount){await c.query('ROLLBACK');return null;}
   const u=await c.query(`UPDATE jobs SET status='running',worker=$2,started_at=now(),lease_until=now()+make_interval(secs=>$3) WHERE id=$1 RETURNING id,tenant_id,account_id,app_id,kind,lookup,input_ciphertext,submission_id`,[q.rows[0].id,worker,LEASE_SECONDS]);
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

// Call only after the submit job is no longer running (same transaction is fine).
// An uncertain submission is never sent again. The gateway queues a read-only reconciliation that
// searches the portal for it; if the queue is full, a console user can start one later.
export async function markUncertain(c,{tenantId,accountId,submissionId},error){
 const q=await c.query("UPDATE submissions SET status='uncertain',error=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status='submitting' RETURNING id",[tenantId,submissionId,error]);
 if(q.rowCount){
  // A savepoint so that a refused enqueue (another active job for this submission) keeps the status change.
  await c.query('SAVEPOINT reconcile');
  try{await enqueue(c,{tenantId,accountId,kind:'reconcile',requestedBy:'system',submissionId});}
  catch(e){await c.query('ROLLBACK TO SAVEPOINT reconcile');if(e.code!=='23505')throw e;}
 }
 return q.rowCount===1;
}

// A job whose lease ran out may or may not have acted on the portal: record that, never re-run it.
// For a submission: if it had reached 'submitting' it is uncertain; if it was still 'approved',
// the worker never touched the portal for it, so it is not_submitted and needs a new approval.
export async function expireLeases(db){
 const c=await db.connect();
 try{
  await c.query('BEGIN');
  const q=await c.query("UPDATE jobs SET status='failed',error='lease_expired: outcome unknown',finished_at=now(),lease_until=NULL WHERE status='running' AND lease_until<now() RETURNING id,tenant_id,account_id,kind,submission_id");
  for(const j of q.rows.filter(j=>j.kind==='submit')){
   await c.query("UPDATE submissions SET status='not_submitted',error='worker_lost_before_submit',updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status='approved'",[j.tenant_id,j.submission_id]);
   await markUncertain(c,{tenantId:j.tenant_id,accountId:j.account_id,submissionId:j.submission_id},'lease_expired');
  }
  await c.query('COMMIT');return q.rowCount;
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
