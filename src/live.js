// Live runner for adapters whose portal session cannot be stored and restored (adapter.live, i.e.
// the APAD iSPKP portal, where any fresh page load signs the operator out).
//
//   npm run live -- --tenant <organisation id> --account <account id>
//
// Run it on a computer with a screen. It opens ONE visible browser window at the portal's sign-in
// page, restricted to the adapter's approved origins. A person signs in there, solving the CAPTCHA
// themselves; this program never types credentials and never touches the CAPTCHA. From then on it
// runs that account's queued lookups inside that same page, one at a time, for as long as the page
// stays signed in. When the portal signs the person out (idle timer, sign-in elsewhere), the session
// is marked "Sign-in needed" and the runner waits for the person to sign in again in the window. It
// does nothing to keep the portal session alive between jobs.
import pg from 'pg';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {chromium} from 'playwright';
import {seal,unseal} from './vault.js';
import {authorisationBlock,inForce} from './portal-authorisation.js';
import {feedBatches} from './batches.js';
import {claim,finish,renew,expireLeases,stillAllowed} from './jobs.js';
import {loadAdapter} from './portal/adapters.js';
import {allowedUrl} from './portal/origins.js';
import {sessionContext,jobContext} from './portal/session.js';
import {validate} from './portal/schema.js';
import {isolatedContext} from './portal/guard.js';
import {enforceConfig} from './config.js';
import {createLogger,errorInfo} from './log.js';

const JOB_TIMEOUT_MS=Number(process.env.WORKER_JOB_TIMEOUT_MS||60000);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function withTimeout(promise,ms){let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('job_timeout')),ms);})]).finally(()=>clearTimeout(timer));}
const signedIn=(page,adapter)=>!page.isClosed()&&allowedUrl(page.url(),adapter.origins)?adapter.isSignedIn(page).catch(()=>false):Promise.resolve(false);

// The stored state is empty on purpose: this portal's session cannot be restored from storage.
const setSession=(db,{tenantId,accountId},status,by)=>db.query("INSERT INTO browser_sessions(tenant_id,account_id,state_ciphertext,status,imported_by,checked_at) VALUES($1,$2,$3,$4,$5,now()) ON CONFLICT(tenant_id,account_id) DO UPDATE SET state_ciphertext=EXCLUDED.state_ciphertext,status=EXCLUDED.status,checked_at=now()",[tenantId,accountId,seal(JSON.stringify({cookies:[],origins:[]}),sessionContext(tenantId,accountId)),status,by]);

// Runs one claimed job in the kept page. Same rules as the worker (src/worker.js): grants rechecked,
// input and result checked against the lookup's type, errors stored as codes only.
// A job that runs past jobTimeoutMs is failed with job_timeout, but its steps cannot be cancelled and
// may still be acting in the page. They are left in busy.pending, and liveLoop claims nothing more
// until they have settled, so two lookups never act in the shared page at once.
export async function runLiveJob({db,adapter,worker,guard,jobTimeoutMs=JOB_TIMEOUT_MS,busy={}},job){
 const page=guard.page,fail=(error,result=null)=>finish(db,job.id,worker,{status:'failed',error,result});
 const lease=setInterval(()=>renew(db,job.id,worker).catch(()=>{}),30000);
 try{
  if(job.kind!=='lookup'&&job.kind!=='session_check')return fail('unsupported_by_adapter');
  const denied=await stillAllowed(db,job);
  if(denied)return fail(denied);
  let lookup=null,input=null;
  if(job.kind==='lookup'){
   lookup=adapter.lookups?.[job.lookup];
   if(!lookup)return fail('unknown_lookup');
   // Checked again for every job: a revoked or ended authorisation stops queued lookups.
   {const blocked=await authorisationBlock(db,adapter,{tenantId:job.tenant_id,lookup:job.lookup});if(blocked)return fail(blocked);}
   if(!job.input_ciphertext)return fail('input_expired');
   const v=validate(lookup.input,JSON.parse(unseal(job.input_ciphertext,jobContext(job.tenant_id,job.id))));
   if(!v.ok)return fail('invalid_input');
   input=v.value;
  }
  const work=lookup?lookup.run(page,input):adapter.checkSession(page).then(s=>({signedIn:s}));
  busy.pending=work.then(()=>{},()=>{});
  const outcome=await withTimeout(work,jobTimeoutMs);
  busy.pending=null;
  const result={signedIn:!!outcome.signedIn,blockedOrigins:guard.blocked};
  if(guard.navigationBlocked())return fail('navigation_blocked',result);
  if(!outcome.signedIn){
   await db.query("UPDATE browser_sessions SET status='needs_reauth',checked_at=now() WHERE tenant_id=$1 AND account_id=$2",[job.tenant_id,job.account_id]);
   return finish(db,job.id,worker,{status:'needs_reauth',result,error:'not_signed_in'});
  }
  let output=null;
  if(lookup){
   const out=validate(lookup.output,outcome.record);
   if(!out.ok)return fail('invalid_result',{...result,invalidFields:out.fields});
   output=seal(JSON.stringify(out.value),jobContext(job.tenant_id,job.id));
  }
  await db.query("UPDATE browser_sessions SET status='valid',checked_at=now() WHERE tenant_id=$1 AND account_id=$2",[job.tenant_id,job.account_id]);
  return finish(db,job.id,worker,{status:'succeeded',result,output});
 }catch(e){
  if(e?.message==='job_timeout')return fail('job_timeout');
  return fail('portal_error'+(e?.name&&e.name!=='Error'?': '+String(e.name).slice(0,40):''));
 }finally{clearInterval(lease);}
}

// Watches the kept page and runs the account's queued jobs in it until stopped() is true. While the
// page is not signed in, nothing is claimed: jobs wait in the queue for the person to sign in.
export async function liveLoop({db,adapter,guard,account,worker,poll=1000,log,stopped,jobTimeoutMs=JOB_TIMEOUT_MS}){
 let wasSignedIn=null,lastBeat=0,waitingLogged=false;const busy={pending:null};
 try{
  while(!stopped()){
   const now=await signedIn(guard.page,adapter);
   if(now!==wasSignedIn){wasSignedIn=now;await setSession(db,account,now?'valid':'needs_reauth',worker);log.info(account,now?'signed in: running lookups':'not signed in: sign in in the browser window');}
   if(Date.now()-lastBeat>10000){lastBeat=Date.now();await db.query('INSERT INTO worker_heartbeats(worker,adapter,running) VALUES($1,$2,0) ON CONFLICT(worker) DO UPDATE SET adapter=EXCLUDED.adapter,seen_at=now()',[worker,adapter.name]).catch(()=>{});}
   // A timed-out job's steps are still running in the page: wait for them before taking another job.
   if(busy.pending){
    const settled=await Promise.race([busy.pending.then(()=>true),sleep(Math.min(poll,2000)).then(()=>false)]);
    if(!settled){if(!waitingLogged){waitingLogged=true;log.warn(account,'a timed-out lookup is still running in the page: waiting for it before the next job');}continue;}
    busy.pending=null;waitingLogged=false;continue;
   }
   if(!now){await sleep(Math.min(poll,2000));continue;}
   await expireLeases(db);
   // This account's bulk lookups: queue their next items (src/batches.js), with the same checks as the
   // worker. Only while signed in: after a sign-out the remaining items wait rather than the batch stopping.
   await feedBatches(db,adapter,{sandbox:false,...account}).catch(e=>log.error({err:errorInfo(e)},'batch feed failed'));
   const job=await claim(db,worker,{sandbox:false,...account});
   if(!job){await sleep(poll);continue;}
   const t=Date.now();
   await runLiveJob({db,adapter,worker,guard,jobTimeoutMs,busy},job).catch(e=>log.error({jobId:job.id,err:errorInfo(e)},'job crashed'));
   const row=(await db.query('SELECT status,error FROM jobs WHERE id=$1',[job.id]).catch(()=>({rows:[]}))).rows[0];
   log.info({jobId:job.id,kind:job.kind,status:row?.status,error:row?.error||undefined,ms:Date.now()-t},'job finished');
  }
 }finally{
  // The page is going away, and with it the only copy of the session.
  await setSession(db,account,'needs_reauth',worker).catch(()=>{});
 }
}

async function main(){
 const log=createLogger('live');
 for(const w of enforceConfig(process.env,{role:'worker'}))log.warn({check:'config'},w);
 const arg=n=>{const i=process.argv.indexOf('--'+n);return i>0?process.argv[i+1]:undefined;};
 const account={tenantId:arg('tenant'),accountId:arg('account')};
 if(!UUID.test(account.tenantId||'')||!UUID.test(account.accountId||''))throw Error('Usage: npm run live -- --tenant <organisation id> --account <account id>');
 const adapter=loadAdapter();
 if(!adapter?.live)throw Error('npm run live is only for a live adapter (PORTAL_ADAPTER=apad). Use npm run worker for the others.');
 const db=new pg.Pool({connectionString:process.env.DATABASE_URL});
 const ok=await db.query("SELECT 1 FROM accounts a JOIN tenants t ON t.id=a.tenant_id WHERE a.tenant_id=$1 AND a.id=$2 AND a.active AND a.consent_at IS NOT NULL AND NOT t.sandbox",[account.tenantId,account.accountId]);
 if(!ok.rowCount){await db.end();throw Error('No active, consented, non-sandbox account with those ids.');}
 const worker=process.env.WORKER_ID||'live-'+randomBytes(4).toString('hex'),poll=Number(process.env.WORKER_POLL_MS||1000);
 const browser=await chromium.launch({headless:false});
 const guard=await isolatedContext(browser,adapter.origins);
 let stopping=false;
 for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>{stopping=true;});
 guard.page.on('close',()=>{stopping=true;});
 try{
  await guard.page.goto(adapter.loginUrl);
  // Which recorded authorisations are in force for this organisation now (each job is checked again).
  const refs=[];for(const lookup of Object.keys(adapter.lookups)){const a=await inForce(db,{tenantId:account.tenantId,adapter:adapter.name,lookup});if(a)refs.push(`${lookup}: ${a.reference} until ${a.valid_until}`);}
  if(!refs.length)log.warn(account,'No recorded APAD authorisation is in force for this organisation: lookups will be refused until one is recorded and confirmed in the console.');
  log.info({worker,adapter:adapter.name,authorisations:refs,...account},'Sign in to the portal in the browser window, completing the CAPTCHA yourself. Keep the window open.');
  await liveLoop({db,adapter,guard,account,worker,poll,log,stopped:()=>stopping});
 }finally{
  await guard.close();await browser.close();
  await db.query('DELETE FROM worker_heartbeats WHERE worker=$1',[worker]).catch(()=>{});await db.end();
 }
}

if(import.meta.url===`file://${process.argv[1]}`)main().catch(e=>{const l=createLogger('live');l.fatal(String(e?.message).startsWith('Configuration not safe')||String(e?.message).startsWith('Usage')?e.message:{err:errorInfo(e)},'live runner failed');process.exit(1);});
