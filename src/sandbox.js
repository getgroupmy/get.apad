// Sandbox organisations (db/012.sql): a simulated portal for building and testing API clients.
//
// The API runs sandbox organisations' jobs itself, here, without a browser and without any network
// access; the portal worker never takes them (claim and feedBatches are split by organisation). The
// sandbox offers the same lookup and submission types, with the same schemas, as the enabled portal
// adapter, or the fixture adapter's types when none is enabled, so a client can move from a sandbox key
// to a live key without code changes. Results are made up, but the same input always gives the same
// result, and they match the declared output types.
//
// Special values make the sandbox act out what the real portal can do (docs/SANDBOX.md):
//   lookups, any input value:  SBX404 not found · SBX401 sign-in needed · SBX500 portal error · SBX408 time-out
//   submissions, any text in the payload containing:  sbxreject rejected · sbxuncertain uncertain, then
//   found by reconciliation · sbxlost uncertain, then not found · sbx401 sign-in needed
import {createHash} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {seal,unseal} from './vault.js';
import {claim,finish,expireLeases,markUncertain,stillAllowed} from './jobs.js';
import {feedBatches} from './batches.js';
import {fixtureCatalog} from './portal/adapters.js';
import {sessionContext,jobContext,submissionContext,receiptContext} from './portal/session.js';
import {validate,payloadHash} from './portal/schema.js';

export const KEY_PREFIX='sbx_';
export const LOOKUP_CODES={SBX404:'not_found',SBX401:'not_signed_in',SBX500:'portal_error',SBX408:'job_timeout'};
export const SUBMISSION_CODES={sbxreject:'rejected',sbxuncertain:'uncertain_found',sbxlost:'uncertain_lost',sbx401:'not_signed_in'};
// What a sandbox account's stored "session" holds: nothing.
export const EMPTY_STATE=JSON.stringify({cookies:[],origins:[]});
export const sealEmptySession=(tenantId,accountId)=>seal(EMPTY_STATE,sessionContext(tenantId,accountId));

const bytes=seed=>createHash('sha256').update(seed).digest();
const words=['Alpha','Bravo','Charlie','Delta','Echo','Foxtrot','Golf','Hotel'];

/** A made-up record for an output schema: input fields of the same name are echoed, the rest derived from seed. */
export function sample(schema,{input={},seed,found=true}){
 const b=bytes(seed),out={};let i=0;const next=()=>b[(i++)%b.length];
 for(const [k,f] of Object.entries(schema)){
  if(f.type==='boolean'&&k==='found'){out[k]=found;continue;}
  if(Object.hasOwn(input,k)&&input[k]!==null&&typeof input[k]===(f.type==='integer'?'number':f.type==='boolean'?'boolean':'string')){out[k]=input[k];continue;}
  if(!found&&f.nullable){out[k]=null;continue;}
  switch(f.type){
   case 'boolean':out[k]=next()%2===0;break;
   case 'enum':out[k]=f.values[next()%f.values.length];break;
   case 'date':{const d=new Date(Date.UTC(2027,0,1)+(next()*3+next())*86400000);out[k]=d.toISOString().slice(0,10);break;}
   case 'integer':{const lo=f.min??0,hi=f.max??lo+1000;out[k]=lo+((next()<<8|next())%(hi-lo+1));break;}
   case 'string':out[k]=f.pattern?(f.nullable?null:''):`Sandbox ${words[next()%words.length]}`.slice(0,f.maxLength??200);break;
   default:out[k]=null;
  }
 }
 return out;
}

const textValues=v=>Object.values(v||{}).filter(x=>typeof x==='string');
/** The special code in a lookup's input, if any. */
export const lookupCode=input=>{for(const x of textValues(input)){const c=LOOKUP_CODES[x.toUpperCase().replace(/\s+/g,'')];if(c)return c;}return null;};
/** The special code in a submission's payload, if any. */
export const submissionCode=payload=>{for(const x of textValues(payload)){const l=x.toLowerCase();for(const [k,c] of Object.entries(SUBMISSION_CODES))if(l.includes(k))return c;}return null;};

/** The sandbox's adapter: the live adapter's types (or the fixture's), simulated. */
export function sandboxAdapter(live){
 const cat=live?{lookups:live.lookups||{},submissions:live.submissions||{}}:fixtureCatalog();
 return {name:'sandbox',origins:new Set(),
  lookups:Object.fromEntries(Object.entries(cat.lookups).map(([t,l])=>[t,{description:l.description,input:l.input,output:l.output,sandboxRecord:l.sandboxRecord}])),
  submissions:Object.fromEntries(Object.entries(cat.submissions).map(([t,s])=>[t,{description:s.description,payload:s.payload,receipt:s.receipt,check:s.check,rules:s.rules,
   receiptFor:id=>s.sandboxReceipt?s.sandboxReceipt(id):sample(s.receipt,{seed:'receipt/'+id})}]))};
}

const fail=(db,job,worker,error,result=null)=>finish(db,job.id,worker,{status:'failed',error,result});
const RESULT={signedIn:true,blockedOrigins:[],sandbox:true};
const session=async(db,job)=>(await db.query('SELECT status FROM browser_sessions WHERE tenant_id=$1 AND account_id=$2',[job.tenant_id,job.account_id])).rows[0];
const setSession=(db,job,status)=>db.query('UPDATE browser_sessions SET status=$3,checked_at=now() WHERE tenant_id=$1 AND account_id=$2',[job.tenant_id,job.account_id,status]);

/** Runs one sandbox job, as the worker would run it against a portal. */
export async function runSandboxJob({db,adapter,worker},job){
 if(job.kind==='submit'||job.kind==='reconcile')return runSubmission({db,adapter,worker},job);
 const denied=await stillAllowed(db,job);if(denied)return fail(db,job,worker,denied);
 let lookup=null,input=null;
 if(job.kind==='lookup'){
  lookup=adapter.lookups[job.lookup];if(!lookup)return fail(db,job,worker,'unknown_lookup');
  if(!job.input_ciphertext)return fail(db,job,worker,'input_expired');
  const v=validate(lookup.input,JSON.parse(unseal(job.input_ciphertext,jobContext(job.tenant_id,job.id))));
  if(!v.ok)return fail(db,job,worker,'invalid_input');input=v.value;
 }
 const s=await session(db,job);
 if(!s)return finish(db,job.id,worker,{status:'needs_reauth',error:'no_session'});
 const code=input?lookupCode(input):null;
 if(s.status==='needs_reauth'||code==='not_signed_in'){await setSession(db,job,'needs_reauth');return finish(db,job.id,worker,{status:'needs_reauth',result:{...RESULT,signedIn:false},error:'not_signed_in'});}
 if(code==='portal_error'||code==='job_timeout')return fail(db,job,worker,code);
 let output=null;
 if(lookup){
  const seed=job.lookup+'/'+JSON.stringify(input),found=code!=='not_found';
  // A type may provide its own made-up records (src/portal/evp.js); otherwise they are generated from the schema.
  const out=validate(lookup.output,lookup.sandboxRecord?lookup.sandboxRecord(input,{seed,found}):sample(lookup.output,{input,seed,found}));
  if(!out.ok)return fail(db,job,worker,'invalid_result',{...RESULT,invalidFields:out.fields});
  output=seal(JSON.stringify(out.value),jobContext(job.tenant_id,job.id));
 }
 await setSession(db,job,'valid');
 return finish(db,job.id,worker,{status:'succeeded',result:RESULT,output});
}

async function runSubmission({db,adapter,worker},job){
 const sub=(await db.query('SELECT * FROM submissions WHERE tenant_id=$1 AND id=$2',[job.tenant_id,job.submission_id])).rows[0];
 const def=adapter.submissions[sub?.type];
 const setSub=(status,fields,from)=>db.query('UPDATE submissions SET status=$3,error=$4,receipt_ciphertext=COALESCE($5,receipt_ciphertext),updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status=$6 RETURNING id',
  [job.tenant_id,job.submission_id,status,fields.error??null,fields.receipt??null,from]);
 const payload=sub?.payload_ciphertext?JSON.parse(unseal(sub.payload_ciphertext,submissionContext(job.tenant_id,sub.id))):null;
 const code=submissionCode(payload);
 const receipt=()=>seal(JSON.stringify(def.receiptFor(sub.id)),receiptContext(job.tenant_id,sub.id));
 if(job.kind==='submit'){
  const notSent=async error=>{await setSub('not_submitted',{error},'approved');return fail(db,job,worker,error);};
  if(!sub||sub.status!=='approved')return fail(db,job,worker,'invalid_state');
  const denied=await stillAllowed(db,job);if(denied)return notSent(denied);
  if(!def)return notSent('unknown_submission_type');
  if(!payload)return notSent('payload_missing');
  const v=validate(def.payload,payload);
  if(!v.ok||payloadHash(v.value)!==sub.payload_hash||sub.approved_hash!==sub.payload_hash)return notSent('integrity_check_failed');
  const s=await session(db,job);
  if(!s){await setSub('not_submitted',{error:'no_session'},'approved');return finish(db,job.id,worker,{status:'needs_reauth',error:'no_session'});}
  if(s.status==='needs_reauth'||code==='not_signed_in'){await setSub('not_submitted',{error:'not_signed_in'},'approved');await setSession(db,job,'needs_reauth');return finish(db,job.id,worker,{status:'needs_reauth',error:'not_signed_in'});}
  if(!(await setSub('submitting',{},'approved')).rowCount)return fail(db,job,worker,'invalid_state');
  if(code==='rejected'){await setSub('rejected',{error:'sandbox_rejected'},'submitting');return fail(db,job,worker,'rejected: sandbox_rejected',RESULT);}
  if(code==='uncertain_found'||code==='uncertain_lost'){
   // As the worker does: the job ends and the submission becomes uncertain together, then a
   // reconciliation is queued, which this runner also performs.
   const c=await db.connect();
   try{await c.query('BEGIN');await finish(c,job.id,worker,{status:'failed',error:'job_timeout',result:RESULT});
    await markUncertain(c,{tenantId:job.tenant_id,accountId:job.account_id,submissionId:sub.id},'job_timeout');await c.query('COMMIT');}
   catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
   return;
  }
  await setSub('submitted',{receipt:receipt()},'submitting');await setSession(db,job,'valid');
  return finish(db,job.id,worker,{status:'succeeded',result:RESULT});
 }
 if(!sub||sub.status!=='uncertain')return fail(db,job,worker,'invalid_state');
 const denied=await stillAllowed(db,job);if(denied)return fail(db,job,worker,denied);
 if(!def)return fail(db,job,worker,'unknown_submission_type');
 const s=await session(db,job);
 if(!s)return finish(db,job.id,worker,{status:'needs_reauth',error:'no_session'});
 if(s.status==='needs_reauth')return finish(db,job.id,worker,{status:'needs_reauth',error:'not_signed_in'});
 const found=code!=='uncertain_lost';
 if(found)await setSub('submitted',{receipt:receipt(),error:'confirmed_by_reconciliation'},'uncertain');
 else await setSub('not_submitted',{error:'not_found_on_portal'},'uncertain');
 return finish(db,job.id,worker,{status:'succeeded',result:{found}});
}

/**
 * Runs sandbox organisations' jobs and bulk lookups in the API process until stop(). delayMs is how
 * long each simulated portal action takes, so that clients see queued and running states.
 */
export function startSandbox(db,{adapter,log,pollMs=Number(process.env.SANDBOX_POLL_MS||500),delayMs=Number(process.env.SANDBOX_DELAY_MS||300)}={}){
 const worker='sandbox-'+process.pid;let stopped=false,timer,lastExpiry=0;
 const tick=async()=>{
  if(stopped)return;
  try{
   if(Date.now()-lastExpiry>30000){lastExpiry=Date.now();await expireLeases(db);}
   await feedBatches(db,adapter,{sandbox:true});
   for(let n=0;n<20&&!stopped;n++){
    const job=await claim(db,worker,{sandbox:true});if(!job)break;
    if(delayMs>0)await sleep(delayMs);
    await runSandboxJob({db,adapter,worker},job).catch(async e=>{log?.error({err:e.message,jobId:job.id},'sandbox job failed');await fail(db,job,worker,'portal_error').catch(()=>{});});
   }
  }catch(e){log?.error({err:e.message},'sandbox runner failed');}
  if(!stopped)timer=setTimeout(tick,pollMs);
 };
 timer=setTimeout(tick,pollMs);
 return {stop(){stopped=true;clearTimeout(timer);}};
}
