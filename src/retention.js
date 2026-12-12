// Data retention and erasure (db/010.sql).
//
// The purge runs on every API instance (housekeeping), one instance at a time, and can be started for one
// organisation from the console. It only clears or deletes data whose period has passed and whose work
// has ended: lookup inputs and results, payloads and receipts of submissions in a final status, ended
// bulk lookups, finished webhook deliveries, API request log entries and personal data access log entries. It never touches the audit log or usage counts.
import {cancelBatch} from './batches.js';

const num=(v,d)=>{const n=Number(v);return Number.isInteger(n)&&n>0?n:d;};
export const FIELDS={jobDataHours:'job_data_hours',submissionContentDays:'submission_content_days',batchDays:'batch_days',webhookDays:'webhook_days',requestLogDays:'request_log_days',personalDataLogDays:'personal_data_log_days'};
export const LIMITS={jobDataHours:[1,2160],submissionContentDays:[1,3650],batchDays:[1,3650],webhookDays:[1,365],requestLogDays:[1,365],personalDataLogDays:[30,3650]};
// Gateway defaults, from the environment.
export const defaults=(env=process.env)=>({jobDataHours:num(env.JOB_RESULT_TTL_HOURS,24),submissionContentDays:num(env.SUBMISSION_RETENTION_DAYS,90),
 batchDays:num(env.BATCH_RETENTION_DAYS,90),webhookDays:num(env.WEBHOOK_RETENTION_DAYS,30),requestLogDays:num(env.REQUEST_LOG_RETENTION_DAYS,30),personalDataLogDays:num(env.PERSONAL_DATA_LOG_RETENTION_DAYS,365)});
// A submission in one of these will not change again, except not_submitted, which only a new human
// approval can resend (refused once its payload is gone).
export const FINAL_SUBMISSION=['submitted','rejected','not_submitted','declined','cancelled'];
const CATEGORIES=['jobData','submissionContent','batches','webhookDeliveries','requestLog','personalDataLog'];

/** One organisation's settings: {defaults, overrides (null = default), effective, updatedBy, updatedAt, lastPurgeAt, lastPurge}. */
export async function policyFor(db,tenantId,env=process.env){
 const r=(await db.query('SELECT * FROM retention WHERE tenant_id=$1',[tenantId])).rows[0]||{};
 const d=defaults(env),overrides=Object.fromEntries(Object.entries(FIELDS).map(([k,c])=>[k,r[c]??null]));
 return {defaults:d,overrides,effective:Object.fromEntries(Object.keys(FIELDS).map(k=>[k,overrides[k]??d[k]])),
  updatedBy:r.updated_by??null,updatedAt:r.updated_at??null,lastPurgeAt:r.last_purge_at??null,lastPurge:r.last_purge??null};
}

// Each statement clears or deletes what is due for every organisation (or one) and returns counts by organisation.
const byTenant=async(c,sql,args)=>Object.fromEntries((await c.query(`WITH u AS (${sql}) SELECT tenant_id,count(*)::int AS n FROM u GROUP BY tenant_id`,args)).rows.map(r=>[r.tenant_id,r.n]));
const POLICY=`tenants t LEFT JOIN retention r ON r.tenant_id=t.id`;

async function purgeIn(c,tenantId,d){
 const one=tenantId??null,out={};
 out.jobData=await byTenant(c,`UPDATE jobs j SET input_ciphertext=NULL,output_ciphertext=NULL FROM ${POLICY}
  WHERE j.tenant_id=t.id AND ($2::uuid IS NULL OR t.id=$2) AND (j.input_ciphertext IS NOT NULL OR j.output_ciphertext IS NOT NULL)
  AND j.finished_at IS NOT NULL AND j.finished_at<=now()-make_interval(hours=>coalesce(r.job_data_hours,$1)) RETURNING j.tenant_id`,[d.jobDataHours,one]);
 out.submissionContent=await byTenant(c,`UPDATE submissions s SET payload_ciphertext=NULL,receipt_ciphertext=NULL,content_purged_at=now() FROM ${POLICY}
  WHERE s.tenant_id=t.id AND ($2::uuid IS NULL OR t.id=$2) AND (s.payload_ciphertext IS NOT NULL OR s.receipt_ciphertext IS NOT NULL)
  AND s.status=ANY($3) AND s.updated_at<=now()-make_interval(days=>coalesce(r.submission_content_days,$1))
  -- A submission whose job is still queued or running keeps its payload.
  AND NOT EXISTS (SELECT 1 FROM jobs x WHERE x.tenant_id=s.tenant_id AND x.submission_id=s.id AND x.status IN ('queued','running')) RETURNING s.tenant_id`,[d.submissionContentDays,one,FINAL_SUBMISSION]);
 // Ended batches whose jobs have all ended: their jobs stay (as single lookups), the batch and items go.
 const due=(await c.query(`SELECT b.id FROM batches b JOIN ${POLICY} ON t.id=b.tenant_id WHERE ($2::uuid IS NULL OR t.id=$2) AND b.status<>'running'
  AND b.finished_at<=now()-make_interval(days=>coalesce(r.batch_days,$1)) AND NOT EXISTS (SELECT 1 FROM jobs x WHERE x.batch_id=b.id AND x.status IN ('queued','running')) LIMIT 1000`,[d.batchDays,one])).rows.map(x=>x.id);
 out.batches=due.length?await deleteBatches(c,due):{};
 out.webhookDeliveries=await byTenant(c,`DELETE FROM webhook_deliveries w USING ${POLICY} WHERE w.tenant_id=t.id AND ($2::uuid IS NULL OR t.id=$2)
  AND w.status<>'pending' AND w.created_at<=now()-make_interval(days=>coalesce(r.webhook_days,$1)) RETURNING w.tenant_id`,[d.webhookDays,one]);
 out.requestLog=await byTenant(c,`DELETE FROM api_requests q USING ${POLICY} WHERE q.tenant_id=t.id AND ($2::uuid IS NULL OR t.id=$2)
  AND q.at<=now()-make_interval(days=>coalesce(r.request_log_days,$1)) RETURNING q.tenant_id`,[d.requestLogDays,one]);
 out.personalDataLog=await byTenant(c,`DELETE FROM personal_data_releases x USING ${POLICY} WHERE x.tenant_id=t.id AND ($2::uuid IS NULL OR t.id=$2)
  AND x.at<=now()-make_interval(days=>coalesce(r.personal_data_log_days,$1)) RETURNING x.tenant_id`,[d.personalDataLogDays,one]);
 return out;
}

async function deleteBatches(c,ids){
 await c.query('UPDATE jobs SET batch_id=NULL WHERE batch_id=ANY($1)',[ids]);
 await c.query('DELETE FROM batch_items WHERE batch_id=ANY($1)',[ids]);
 return byTenant(c,'DELETE FROM batches WHERE id=ANY($1) RETURNING tenant_id',[ids]);
}

/**
 * Runs the purge in one transaction, for one organisation (tenantId) or all of them. Organisations where
 * anything was removed get an audit record (counts only) and their last purge recorded. With wait=false,
 * returns null at once if another instance is already purging. Returns {tenantId: counts}.
 */
export async function runRetention(db,{tenantId:tid=null,actor='system',wait=false,env=process.env}={}){
 const tenantId=tid?String(tid).toLowerCase():null,c=await db.connect();
 try{
  await c.query('BEGIN');
  const locked=(await c.query(`SELECT ${wait?'pg_advisory_xact_lock':'pg_try_advisory_xact_lock'}(hashtext('getapad_retention')) AS ok`)).rows[0].ok;
  if(!wait&&!locked){await c.query('ROLLBACK');return null;}
  const out=await purgeIn(c,tenantId,defaults(env)),result={};
  for(const cat of CATEGORIES)for(const [t,n] of Object.entries(out[cat])){result[t]??=Object.fromEntries(CATEGORIES.map(k=>[k,0]));result[t][cat]=n;}
  if(tenantId&&!result[tenantId])result[tenantId]=Object.fromEntries(CATEGORIES.map(k=>[k,0]));
  for(const [t,counts] of Object.entries(result)){
   if(!CATEGORIES.some(k=>counts[k]))continue;
   await c.query('INSERT INTO retention(tenant_id,last_purge_at,last_purge) VALUES($1,now(),$2) ON CONFLICT(tenant_id) DO UPDATE SET last_purge_at=now(),last_purge=EXCLUDED.last_purge',[t,counts]);
   await c.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,$2,$3,$4)',[t,actor,'retention.purge',CATEGORIES.map(k=>k+'='+counts[k]).join(' ')]);
  }
  await c.query('COMMIT');return result;
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}

/**
 * Erases what the gateway stores about a revoked account, inside the caller's transaction:
 * lookup inputs and results, submission payloads and receipts, its bulk lookups and their items,
 * and its portal session; its label and consent reference are replaced. Kept: the account id, job and
 * submission records (statuses, hashes, approvals), usage counts and the audit log.
 * Returns {error} when it cannot be erased now, else the counts.
 */
export async function eraseAccount(c,{tenantId,accountId,by,reference}){
 const a=(await c.query('SELECT * FROM accounts WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,accountId])).rows[0];
 if(!a)return {error:'not_found'};if(!a.revoked_at)return {error:'not_revoked'};if(a.erased_at)return {error:'already_erased'};
 // Work that may still act on the portal must end first; erasing it could hide an uncertain outcome.
 const busy=(await c.query(`SELECT (SELECT count(*) FROM jobs WHERE tenant_id=$1 AND account_id=$2 AND status IN ('queued','running'))+
  (SELECT count(*) FROM submissions WHERE tenant_id=$1 AND account_id=$2 AND status IN ('approved','submitting','uncertain')) AS n`,[tenantId,accountId])).rows[0];
 if(Number(busy.n))return {error:'work_in_progress'};
 for(const b of (await c.query("SELECT id FROM batches WHERE tenant_id=$1 AND account_id=$2 AND status='running'",[tenantId,accountId])).rows)await cancelBatch(c,{tenantId,batchId:b.id,by});
 const n=async(sql)=>(await c.query(sql,[tenantId,accountId])).rowCount;
 const counts={
  jobData:await n('UPDATE jobs SET input_ciphertext=NULL,output_ciphertext=NULL WHERE tenant_id=$1 AND account_id=$2 AND (input_ciphertext IS NOT NULL OR output_ciphertext IS NOT NULL)'),
  submissionContent:await n('UPDATE submissions SET payload_ciphertext=NULL,receipt_ciphertext=NULL,content_purged_at=now() WHERE tenant_id=$1 AND account_id=$2 AND (payload_ciphertext IS NOT NULL OR receipt_ciphertext IS NOT NULL)'),
  batches:0,portalSession:await n('DELETE FROM browser_sessions WHERE tenant_id=$1 AND account_id=$2'),
  // The access log keeps who was sent what, but can no longer be searched by plate for this account.
  personalDataLogSubjects:await n('UPDATE personal_data_releases SET subject_hash=NULL WHERE tenant_id=$1 AND account_id=$2 AND subject_hash IS NOT NULL')};
 const ids=(await c.query('SELECT id FROM batches WHERE tenant_id=$1 AND account_id=$2',[tenantId,accountId])).rows.map(x=>x.id);
 if(ids.length)counts.batches=(await deleteBatches(c,ids))[tenantId]||0;
 await c.query("UPDATE accounts SET label='Erased account',consent_reference=NULL,credential_ciphertext='',erased_at=now(),erased_by=$3,erasure_reference=$4 WHERE tenant_id=$1 AND id=$2",[tenantId,accountId,by,reference]);
 // Counts only: the reference is kept on the account, not in the audit log, which can never be changed.
 await c.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,$2,$3,$4)',[tenantId,by,'account.erase',`${accountId} `+Object.entries(counts).map(([k,v])=>k+'='+v).join(' ')]);
 return {counts};
}
