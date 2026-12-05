// Portal worker: claims jobs, runs each in a fresh isolated browser context with that account's
// stored session, and records the outcome. Run with `npm run worker`. It never types credentials,
// solves CAPTCHAs or answers MFA: when a session is not signed in, the job ends as needs_reauth and
// a person signs in again with scripts/reauth.js.
import pg from 'pg';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {chromium} from 'playwright';
import {seal,unseal} from './vault.js';
import {claim,finish,renew,expireLeases,purgeResults,JOB_SCOPE} from './jobs.js';
import {permits} from './policy.js';
import {loadAdapter} from './portal/adapters.js';
import {filterState} from './portal/origins.js';
import {sessionContext,jobContext} from './portal/session.js';
import {validate} from './portal/schema.js';
import {isolatedContext} from './portal/guard.js';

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

async function main(){
 const adapter=loadAdapter();
 if(!adapter){console.log('Portal adapter disabled (PORTAL_ADAPTER=disabled); the worker has nothing to do.');return;}
 const db=new pg.Pool({connectionString:process.env.DATABASE_URL});
 const worker=process.env.WORKER_ID||'worker-'+randomBytes(4).toString('hex');
 const concurrency=Math.max(1,Number(process.env.WORKER_CONCURRENCY||1)),poll=Number(process.env.WORKER_POLL_MS||1000);
 const browser=await chromium.launch({headless:true});
 let stopping=false,lastPurge=0;const running=new Set();
 for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>{stopping=true;});
 console.log(`Worker ${worker} started: adapter=${adapter.name}, concurrency=${concurrency}`);
 while(!stopping){
  await expireLeases(db);
  if(Date.now()-lastPurge>60000){lastPurge=Date.now();await purgeResults(db);}
  if(running.size<concurrency){const job=await claim(db,worker);if(job){const p=runJob({db,browser,adapter,worker},job).finally(()=>running.delete(p));running.add(p);continue;}}
  await sleep(poll);
 }
 await Promise.allSettled(running);await browser.close();await db.end();
}

if(import.meta.url===`file://${process.argv[1]}`)main().catch(e=>{console.error(e.message);process.exit(1);});
