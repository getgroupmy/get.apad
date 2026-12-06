// Portal worker: claims jobs, runs each in a fresh isolated browser context with that account's
// stored session, and records the outcome. Run with `npm run worker`. It never types credentials,
// solves CAPTCHAs or answers MFA: when a session is not signed in, the job ends as needs_reauth and
// a person signs in again with scripts/reauth.js.
import pg from 'pg';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {chromium} from 'playwright';
import {seal,unseal} from './vault.js';
import {claim,finish,renew,expireLeases,purgeResults,markUncertain,JOB_SCOPE} from './jobs.js';
import {permits} from './policy.js';
import {feedBatches} from './batches.js';
import {loadAdapter} from './portal/adapters.js';
import {filterState} from './portal/origins.js';
import {sessionContext,jobContext,submissionContext,receiptContext} from './portal/session.js';
import {validate,payloadHash} from './portal/schema.js';
import {isolatedContext} from './portal/guard.js';
import {enforceConfig} from './config.js';
import {createLogger,errorInfo} from './log.js';

const JOB_TIMEOUT_MS=Number(process.env.WORKER_JOB_TIMEOUT_MS||60000);

// Re-check, at execution time, everything that allowed the job to be queued.
async function stillAllowed(db,job){
 const a=await db.query('SELECT active,consent_at FROM accounts WHERE tenant_id=$1 AND id=$2',[job.tenant_id,job.account_id]);
 if(!a.rows[0]?.active||!a.rows[0].consent_at)return 'account_not_active';
 const scope=JOB_SCOPE[job.kind];
 if(job.app_id){
  if(!scope)return 'forbidden';
  const g=await db.query('SELECT g.*,(a.active AND a.consent_at IS NOT NULL) AS account_active,s.active AS app_active FROM grants g JOIN accounts a ON a.tenant_id=g.tenant_id AND a.id=g.account_id JOIN apps s ON s.tenant_id=g.tenant_id AND s.id=g.app_id WHERE g.tenant_id=$1 AND g.account_id=$2 AND g.app_id=$3',[job.tenant_id,job.account_id,job.app_id]);
  if(!permits(g.rows[0],scope))return 'forbidden';
 }
 return null;
}

// Rejects after ms; the timer is always cleared so it cannot hold the process open after shutdown.
function withTimeout(promise,ms){let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('job_timeout')),ms);})]).finally(()=>clearTimeout(timer));}

// Ends a job without running it, or after it ran. Never includes page content, cookies or credentials.
const fail=(db,job,worker,error,result=null)=>finish(db,job.id,worker,{status:'failed',error,result});

export async function runJob({db,browser,adapter,worker},job){
 if(job.kind==='submit'||job.kind==='reconcile')return runSubmissionJob({db,browser,adapter,worker},job);
 const lease=setInterval(()=>renew(db,job.id,worker).catch(()=>{}),30000);
 let guard;
 try{
  const denied=await stillAllowed(db,job);
  if(denied)return fail(db,job,worker,denied);
  // Typed input, checked again here against the adapter's schema (the adapter may have changed since queueing).
  let lookup=null,input=null;
  if(job.kind==='lookup'){
   lookup=adapter.lookups?.[job.lookup];
   if(!lookup)return fail(db,job,worker,'unknown_lookup');
   if(!job.input_ciphertext)return fail(db,job,worker,'input_expired');
   const v=validate(lookup.input,JSON.parse(unseal(job.input_ciphertext,jobContext(job.tenant_id,job.id))));
   if(!v.ok)return fail(db,job,worker,'invalid_input');
   input=v.value;
  }
  const s=await db.query('SELECT state_ciphertext FROM browser_sessions WHERE tenant_id=$1 AND account_id=$2',[job.tenant_id,job.account_id]);
  if(!s.rowCount)return finish(db,job.id,worker,{status:'needs_reauth',error:'no_session'});
  const storageState=filterState(JSON.parse(unseal(s.rows[0].state_ciphertext,sessionContext(job.tenant_id,job.account_id))),adapter.origins);
  // A new context per job: no cookies, cache or storage shared with any other account or job, and
  // no network access except to the adapter's approved origins (src/portal/guard.js).
  guard=await isolatedContext(browser,adapter.origins,{storageState});
  const page=guard.page;
  let outcome;
  try{outcome=await withTimeout(lookup?lookup.run(page,input):adapter.checkSession(page).then(signedIn=>({signedIn})),JOB_TIMEOUT_MS);}
  catch(e){if(guard.navigationBlocked()||guard.redirectBlocked)return fail(db,job,worker,'navigation_blocked',{blockedOrigins:guard.blocked});throw e;}
  const result={signedIn:!!outcome.signedIn,blockedOrigins:guard.blocked};
  if(guard.navigationBlocked()||guard.redirectBlocked)return fail(db,job,worker,'navigation_blocked',result);
  if(!outcome.signedIn){
   await db.query("UPDATE browser_sessions SET status='needs_reauth',checked_at=now() WHERE tenant_id=$1 AND account_id=$2",[job.tenant_id,job.account_id]);
   return finish(db,job.id,worker,{status:'needs_reauth',result,error:'not_signed_in'});
  }
  let output=null;
  if(lookup){
   // Never hand back what the adapter read unless it matches the declared type.
   const out=validate(lookup.output,outcome.record);
   if(!out.ok)return fail(db,job,worker,'invalid_result',{...result,invalidFields:out.fields});
   output=seal(JSON.stringify(out.value),jobContext(job.tenant_id,job.id));
  }
  // Keep the refreshed session (the portal may have renewed cookies), still limited to approved origins.
  const fresh=filterState(await guard.context.storageState(),adapter.origins);
  await db.query("UPDATE browser_sessions SET state_ciphertext=$3,status='valid',checked_at=now() WHERE tenant_id=$1 AND account_id=$2",[job.tenant_id,job.account_id,seal(JSON.stringify(fresh),sessionContext(job.tenant_id,job.account_id))]);
  return finish(db,job.id,worker,{status:'succeeded',result,output});
 }catch(e){
  // A code only. Browser error messages can contain the page URL, which may carry the lookup input,
  // so they are never stored; the error class name is kept for diagnosis.
  if(e?.message==='job_timeout')return fail(db,job,worker,'job_timeout');
  return fail(db,job,worker,'portal_error'+(e?.name&&e.name!=='Error'?': '+String(e.name).slice(0,40):''));
 }finally{clearInterval(lease);await guard?.close().catch(()=>{});}
}

// Stored session for the job's account, sealed to that account; null if none.
async function loadSession(db,adapter,job){
 const s=await db.query('SELECT state_ciphertext FROM browser_sessions WHERE tenant_id=$1 AND account_id=$2',[job.tenant_id,job.account_id]);
 return s.rowCount?filterState(JSON.parse(unseal(s.rows[0].state_ciphertext,sessionContext(job.tenant_id,job.account_id))),adapter.origins):null;
}
const markNeedsReauth=(db,job)=>db.query("UPDATE browser_sessions SET status='needs_reauth',checked_at=now() WHERE tenant_id=$1 AND account_id=$2",[job.tenant_id,job.account_id]);
// Writes below happen only while this worker still holds the job's lease: a worker that stalled past
// its lease (the job may already be marked uncertain and reconciled) must not change anything.
const HOLDS_LEASE="EXISTS (SELECT 1 FROM jobs WHERE id=$J AND worker=$W AND status='running' AND lease_until>now())";
const holds=(sql,n)=>sql.replace('$J','$'+n).replace('$W','$'+(n+1));
async function saveSession(db,adapter,job,context,worker){
 const fresh=filterState(await context.storageState(),adapter.origins);
 await db.query(holds("UPDATE browser_sessions SET state_ciphertext=$3,status='valid',checked_at=now() WHERE tenant_id=$1 AND account_id=$2 AND "+HOLDS_LEASE,4),[job.tenant_id,job.account_id,seal(JSON.stringify(fresh),sessionContext(job.tenant_id,job.account_id)),job.id,worker]);
}
const REASON=/^[a-z_]{1,40}$/;

// Submissions. The rule throughout: once the submission is marked 'submitting', any outcome the
// worker cannot prove is 'uncertain', and an uncertain submission is never sent again. It is only
// reconciled: searched for on the portal, read-only.
async function runSubmissionJob({db,browser,adapter,worker},job){
 const lease=setInterval(()=>renew(db,job.id,worker).catch(()=>{}),30000);
 const ids={tenantId:job.tenant_id,accountId:job.account_id,submissionId:job.submission_id};
 const setSub=(status,fields={},from)=>db.query(holds(`UPDATE submissions SET status=$3,error=$4,receipt_ciphertext=COALESCE($5,receipt_ciphertext),updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status=$6 AND ${HOLDS_LEASE} RETURNING id`,7),[job.tenant_id,job.submission_id,status,fields.error??null,fields.receipt??null,from,job.id,worker]);
 let guard,sent=false;
 try{
  const sub=(await db.query('SELECT * FROM submissions WHERE tenant_id=$1 AND id=$2',[job.tenant_id,job.submission_id])).rows[0];
  const def=adapter.submissions?.[sub?.type];
  if(job.kind==='submit'){
   // Nothing has been sent yet: every refusal here leaves the submission not_submitted.
   const notSent=async error=>{await setSub('not_submitted',{error},'approved');return fail(db,job,worker,error);};
   if(!sub||sub.status!=='approved')return fail(db,job,worker,'invalid_state');
   if(process.env.SUBMISSIONS_ENABLED!=='true')return notSent('submissions_disabled');
   const denied=await stillAllowed(db,job);if(denied)return notSent(denied);
   if(!def)return notSent('unknown_submission_type');
   if(!sub.payload_ciphertext)return notSent('payload_missing');
   // The payload must still be exactly what the person approved.
   const v=validate(def.payload,JSON.parse(unseal(sub.payload_ciphertext,submissionContext(job.tenant_id,sub.id))));
   if(!v.ok||payloadHash(v.value)!==sub.payload_hash||sub.approved_hash!==sub.payload_hash)return notSent('integrity_check_failed');
   const storageState=await loadSession(db,adapter,job);
   if(!storageState){await setSub('not_submitted',{error:'no_session'},'approved');return finish(db,job.id,worker,{status:'needs_reauth',error:'no_session'});}
   guard=await isolatedContext(browser,adapter.origins,{storageState});
   // Point of no return: from here on, failure means 'uncertain'.
   if(!(await setSub('submitting',{},'approved')).rowCount)return fail(db,job,worker,'invalid_state');
   sent=true;
   let out;
   try{out=await withTimeout(def.submit(guard.page,v.value,{reference:sub.id}),JOB_TIMEOUT_MS);}
   catch(e){const error=guard.navigationBlocked()||guard.redirectBlocked?'navigation_blocked':e?.message==='job_timeout'?'job_timeout':'portal_error';return failUncertain(db,job,worker,ids,error,{blockedOrigins:guard.blocked});}
   const result={blockedOrigins:guard.blocked};
   if(guard.navigationBlocked()||guard.redirectBlocked){return failUncertain(db,job,worker,ids,'navigation_blocked',result);}
   if(out?.signedIn===false){await setSub('not_submitted',{error:'not_signed_in'},'submitting');await markNeedsReauth(db,job);return finish(db,job.id,worker,{status:'needs_reauth',error:'not_signed_in',result});}
   if(out?.outcome==='rejected'){const reason=REASON.test(out.reason||'')?out.reason:'rejected';await setSub('rejected',{error:reason},'submitting');await saveSession(db,adapter,job,guard.context,worker);return fail(db,job,worker,'rejected: '+reason,result);}
   const receipt=out?.outcome==='accepted'?validate(def.receipt,out.receipt):{ok:false};
   if(!receipt.ok){return failUncertain(db,job,worker,ids,'unreadable_response',result);}
   await setSub('submitted',{receipt:seal(JSON.stringify(receipt.value),receiptContext(job.tenant_id,sub.id))},'submitting');
   await saveSession(db,adapter,job,guard.context,worker);
   return finish(db,job.id,worker,{status:'succeeded',result});
  }
  // reconcile: read-only. Only an uncertain submission is reconciled.
  if(!sub||sub.status!=='uncertain')return fail(db,job,worker,'invalid_state');
  const denied=await stillAllowed(db,job);if(denied)return fail(db,job,worker,denied);
  if(!def)return fail(db,job,worker,'unknown_submission_type');
  const storageState=await loadSession(db,adapter,job);
  if(!storageState)return finish(db,job.id,worker,{status:'needs_reauth',error:'no_session'});
  guard=await isolatedContext(browser,adapter.origins,{storageState});
  let out;
  try{out=await withTimeout(def.reconcile(guard.page,{reference:sub.id}),JOB_TIMEOUT_MS);}
  catch(e){return fail(db,job,worker,guard.navigationBlocked()||guard.redirectBlocked?'navigation_blocked':e?.message==='job_timeout'?'job_timeout':'portal_error');}
  if(guard.navigationBlocked()||guard.redirectBlocked)return fail(db,job,worker,'navigation_blocked');
  if(out?.signedIn===false){await markNeedsReauth(db,job);return finish(db,job.id,worker,{status:'needs_reauth',error:'not_signed_in'});}
  if(out?.found===true){
   const receipt=validate(def.receipt,out.receipt);
   if(!receipt.ok)return fail(db,job,worker,'unreadable_response');
   await setSub('submitted',{receipt:seal(JSON.stringify(receipt.value),receiptContext(job.tenant_id,sub.id)),error:'confirmed_by_reconciliation'},'uncertain');
  }else if(out?.found===false){
   // Not on the portal: nothing was recorded. It is NOT resent; a person may approve it again.
   await setSub('not_submitted',{error:'not_found_on_portal'},'uncertain');
  }else return fail(db,job,worker,'unreadable_response');
  await saveSession(db,adapter,job,guard.context,worker);
  return finish(db,job.id,worker,{status:'succeeded',result:{found:out.found}});
 }catch(e){
  // After the point of no return an unexpected error is an unknown outcome.
  if(sent)return failUncertain(db,job,worker,ids,e?.message==='job_timeout'?'job_timeout':'portal_error').catch(()=>{});
  return fail(db,job,worker,e?.message==='job_timeout'?'job_timeout':'portal_error'+(e?.name&&e.name!=='Error'?': '+String(e.name).slice(0,40):''));
 }finally{clearInterval(lease);await guard?.close().catch(()=>{});}
}

// Ends a submit job and marks its submission uncertain in one transaction: the job must stop being
// active before the reconciliation job for the same submission can be queued.
async function failUncertain(db,job,worker,ids,error,result=null){
 const c=await db.connect();
 try{
  await c.query('BEGIN');
  const ok=await finish(c,job.id,worker,{status:'failed',error,result});
  await markUncertain(c,ids,error);
  await c.query('COMMIT');return ok;
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}

// Liveness for monitoring (/metrics, console status). Removed on a clean shutdown.
const heartbeat=(db,worker,adapter,running)=>db.query('INSERT INTO worker_heartbeats(worker,adapter,running) VALUES($1,$2,$3) ON CONFLICT(worker) DO UPDATE SET adapter=EXCLUDED.adapter,running=EXCLUDED.running,seen_at=now()',[worker,adapter,running]);

async function main(){
 const log=createLogger('worker');
 for(const w of enforceConfig(process.env,{role:'worker'}))log.warn({check:'config'},w);
 const adapter=loadAdapter();
 if(!adapter){log.info('Portal adapter disabled (PORTAL_ADAPTER=disabled); the worker has nothing to do.');return;}
 const db=new pg.Pool({connectionString:process.env.DATABASE_URL});
 const worker=process.env.WORKER_ID||'worker-'+randomBytes(4).toString('hex');
 const concurrency=Math.max(1,Number(process.env.WORKER_CONCURRENCY||1)),poll=Number(process.env.WORKER_POLL_MS||1000);
 const browser=await chromium.launch({headless:true});
 let stopping=false,lastPurge=0,lastBeat=0;const running=new Set();
 for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>{stopping=true;});
 log.info({worker,adapter:adapter.name,concurrency},'worker started');
 // One line per job: identifiers, kind, outcome and duration. Never inputs, results, payloads or session state.
 const logged=job=>{const t=Date.now();return runJob({db,browser,adapter,worker},job).then(async()=>{const row=(await db.query('SELECT status,error FROM jobs WHERE id=$1',[job.id]).catch(()=>({rows:[]}))).rows[0];log.info({jobId:job.id,tenantId:job.tenant_id,accountId:job.account_id,kind:job.kind,status:row?.status,error:row?.error||undefined,ms:Date.now()-t},'job finished');},e=>log.error({jobId:job.id,kind:job.kind,err:errorInfo(e)},'job crashed'));};
 while(!stopping){
  await expireLeases(db);
  if(Date.now()-lastPurge>60000){lastPurge=Date.now();await purgeResults(db);}
  if(Date.now()-lastBeat>10000){lastBeat=Date.now();await heartbeat(db,worker,adapter.name,running.size).catch(()=>{});}
  // Queue what fits of running bulk lookups; a failure here must not stop the worker running jobs.
  await feedBatches(db,adapter).catch(e=>log.error({err:errorInfo(e)},'batch feed failed'));
  if(running.size<concurrency){const job=await claim(db,worker);if(job){const p=logged(job).finally(()=>running.delete(p));running.add(p);continue;}}
  await sleep(poll);
 }
 log.info({worker,running:running.size},'worker stopping');
 await Promise.allSettled(running);await browser.close();
 await db.query('DELETE FROM worker_heartbeats WHERE worker=$1',[worker]).catch(()=>{});await db.end();
}

if(import.meta.url===`file://${process.argv[1]}`)main().catch(e=>{const l=createLogger('worker');if(String(e?.message).startsWith('Configuration not safe'))l.fatal(e.message);else l.fatal({err:errorInfo(e)},'worker failed');process.exit(1);});
