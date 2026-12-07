// GET.APAD client for connected applications. No dependencies; Node 18+ (global fetch, node:crypto).
//
//   import {GetApadClient,verifyWebhook} from 'get-apad-client';
//   const apad=new GetApadClient({baseUrl:'https://gateway.example.org',apiKey:process.env.GETAPAD_KEY});
//   const accounts=await apad.listAccounts();
//   const job=await apad.lookupAndWait(accounts[0].id,'fixture.record',{reference:'R-1001'});
//
// The client never sees APAD portal credentials: it holds only its own API key, and every call is
// checked by the gateway against the accounts and permissions an administrator assigned to it.
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';

export class GetApadError extends Error{
 constructor(status,body,{retryAfter}={}){
  super(`GET.APAD ${status}: ${body?.error||'request_failed'}`);
  this.name='GetApadError';this.status=status;this.code=body?.error||'request_failed';
  if(body?.fields)this.fields=body.fields;if(body?.index!==undefined)this.index=body.index;if(body?.status)this.currentStatus=body.status;if(body?.requestId)this.requestId=body.requestId;if(body?.until!==undefined)this.until=body.until;
  if(retryAfter!==undefined)this.retryAfter=retryAfter;
  // quota_exceeded: which monthly quota ran out, its limit and when it resets. Not retried by the client.
  if(body?.error==='quota_exceeded')this.quota={kind:body.kind,scope:body.scope,limit:body.limit,resetsAt:body.resetsAt};
 }
}

// Final statuses: polling stops at these.
export const JOB_FINAL=Object.freeze(['succeeded','failed','needs_reauth','cancelled']);
export const BATCH_FINAL=Object.freeze(['finished','cancelled','stopped']);
export const SUBMISSION_FINAL=Object.freeze(['submitted','rejected','not_submitted','declined','cancelled']);

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const enc=encodeURIComponent;

export class GetApadClient{
 /**
  * @param {{baseUrl:string,apiKey:string,fetch?:typeof fetch,maxRetries?:number,timeoutMs?:number}} options
  */
 constructor({baseUrl,apiKey,fetch:f=globalThis.fetch,maxRetries=3,timeoutMs=30000}={}){
  if(!baseUrl||!apiKey)throw TypeError('baseUrl and apiKey are required');
  const u=new URL(baseUrl);
  if(u.protocol!=='https:'&&!['127.0.0.1','localhost','::1','[::1]'].includes(u.hostname))throw TypeError('baseUrl must be https (plain http is accepted for localhost only)');
  this.baseUrl=u.href.replace(/\/$/,'');this.fetch=f;this.maxRetries=maxRetries;this.timeoutMs=timeoutMs;
  // Kept out of enumerable properties so logging the client object does not print the key.
  Object.defineProperty(this,'apiKey',{value:apiKey,enumerable:false});
  this.keyExpiresAt=null;
 }

 // 429 means the gateway did not act on the request, so it is always safe to repeat; the client waits
 // for Retry-After (at most 30 s) and retries up to maxRetries times. Nothing else is retried.
 async request(method,path,body,{text=false}={}){
  for(let attempt=0;;attempt++){
   const r=await this.fetch(this.baseUrl+path,{method,headers:{Authorization:'Bearer '+this.apiKey,Accept:text?'text/csv':'application/json',...(body!==undefined?{'Content-Type':'application/json'}:{})},body:body!==undefined?JSON.stringify(body):undefined,signal:AbortSignal.timeout(this.timeoutMs)});
   // Set while this key is the old key of a rotation overlap: the time it stops working.
   const expires=r.headers.get('x-getapad-key-expires');this.keyExpiresAt=expires?new Date(expires):null;
   if(r.ok&&text)return r.text();
   let data=null;try{data=await r.json();}catch{}
   if(r.ok)return data;
   const retryAfter=r.headers.get('retry-after')!==null?Number(r.headers.get('retry-after')):undefined;
   if(r.status===429&&data?.error==='rate_limited'&&attempt<this.maxRetries){await sleep(Math.min(30,Math.max(1,retryAfter||1))*1000);continue;}
   throw new GetApadError(r.status,data,{retryAfter});
  }
 }

 /** Accounts assigned to this client, with the permissions it holds on each. */
 /** This client's lookups and submission requests this month, with the headroom left under the quotas that apply. */
 getUsage(){return this.request('GET','/v1/usage');}
 /** This client's own request log, newest first: {requests, next}. Pass next as before for older entries. */
 listRequests({limit,before,outcome,error}={}){const q=new URLSearchParams(Object.entries({limit,before,outcome,error}).filter(([,v])=>v!==undefined&&v!==null).map(([k,v])=>[k,String(v)])).toString();
  return this.request('GET','/v1/requests'+(q?'?'+q:''));}
 // Webhook notices this client was sent, newest first (with their data); pass `next` as `before` for older ones.
 listWebhookDeliveries({status,limit,before}={}){const q=new URLSearchParams(Object.entries({status,limit,before}).filter(([,v])=>v!==undefined&&v!==null).map(([k,v])=>[k,String(v)])).toString();
  return this.request('GET','/v1/webhook/deliveries'+(q?'?'+q:''));}
 // Sends a delivered or failed notice again (same id, X-GetApad-Replay header). Rate-limited.
 replayWebhookDelivery(id){return this.request('POST',`/v1/webhook/deliveries/${enc(id)}/replay`,{});}
 // Sends again every failed notice created since `since` (ISO time, at most 30 days ago): {queued, more}.
 replayFailedWebhooks({since}){return this.request('POST','/v1/webhook/replay',{since:since instanceof Date?since.toISOString():since});}
 listAccounts(){return this.request('GET','/v1/accounts');}
 /** Lookup types the gateway offers, with input and output schemas. */
 listLookups(){return this.request('GET','/v1/lookups');}
 /** Queue a lookup. Resolves {jobId,status:'queued'}. */
 lookup(accountId,type,input){return this.request('POST',`/v1/accounts/${enc(accountId)}/lookup`,{type,input});}
 getJob(jobId){return this.request('GET',`/v1/jobs/${enc(jobId)}`);}
 /** Polls a job until it reaches a final status (or timeoutMs passes, then throws code 'wait_timeout'). */
 async waitForJob(jobId,{timeoutMs=120000,intervalMs=1000}={}){
  const end=Date.now()+timeoutMs;
  for(;;){const j=await this.getJob(jobId);if(JOB_FINAL.includes(j.status))return j;if(Date.now()+intervalMs>end)throw new GetApadError(0,{error:'wait_timeout',status:j.status});await sleep(intervalMs);}
 }
 async lookupAndWait(accountId,type,input,opts){const {jobId}=await this.lookup(accountId,type,input);return this.waitForJob(jobId,opts);}
 /**
  * Vehicle data by plate number. Uses the gateway's plate lookup: the lookup type whose input is exactly
  * {plate} (pass {type} to choose one when there are several). The plate is normalised first
  * ("wxy 1234" -> "WXY1234"). Resolves the finished job; job.result holds the vehicle data when found.
  * Needs the lookup permission on the account, like any lookup.
  */
 async lookupVehicleByPlate(accountId,plate,{type,...opts}={}){
  const p=normalizePlate(plate);
  return this.lookupAndWait(accountId,await this.plateLookupType(type),{plate:p},opts);
 }
 /** The gateway's plate lookup type: the one lookup whose input is exactly {plate}. */
 async plateLookupType(type){
  if(type)return type;
  const plateTypes=(await this.listLookups()).filter(l=>Object.keys(l.input).length===1&&l.input.plate);
  if(plateTypes.length!==1)throw new GetApadError(0,{error:plateTypes.length?'several_plate_lookups':'no_plate_lookup'});
  return plateTypes[0].type;
 }

 /**
  * Bulk lookups: up to 500 inputs of one lookup type on one account. The gateway queues them a few at a
  * time and each counts as one lookup. Resolves the batch ({id,status:'running',total,counts,...}).
  * With idempotencyKey, repeating the same request returns the same batch instead of a second one.
  */
 createBatch(accountId,type,items,{idempotencyKey}={}){return this.request('POST',`/v1/accounts/${enc(accountId)}/batches`,{type,items,...(idempotencyKey?{idempotencyKey}:{})});}
 getBatch(id){return this.request('GET',`/v1/batches/${enc(id)}`);}
 listBatches({status}={}){return this.request('GET','/v1/batches'+(status?'?status='+enc(status):''));}
 /** One page of items: {batchId,total,offset,items:[{index,status,error,jobId,input,result,resultExpired}]}. */
 getBatchItems(id,{offset=0,limit=100}={}){return this.request('GET',`/v1/batches/${enc(id)}/items?offset=${offset}&limit=${limit}`);}
 /** Every item, in the order sent. */
 async allBatchItems(id){const out=[];for(let offset=0;;){const page=await this.getBatchItems(id,{offset,limit:500});out.push(...page.items);offset+=page.items.length;if(!page.items.length||offset>=page.total)return out;}}
 /** The results as CSV text (one line per item; spreadsheet formulas neutralised). */
 getBatchResultsCsv(id){return this.request('GET',`/v1/batches/${enc(id)}/results.csv`,undefined,{text:true});}
 cancelBatch(id){return this.request('POST',`/v1/batches/${enc(id)}/cancel`,{});}
 /** Polls until the batch is finished, cancelled or stopped. A large batch takes a while: prefer the batch.finished webhook. */
 async waitForBatch(id,{timeoutMs=1800000,intervalMs=5000}={}){
  const end=Date.now()+timeoutMs;
  for(;;){const b=await this.getBatch(id);if(BATCH_FINAL.includes(b.status))return b;if(Date.now()+intervalMs>end)throw new GetApadError(0,{error:'wait_timeout',status:b.status});await sleep(intervalMs);}
 }
 /**
  * Vehicle data for many plates: normalises each plate (an invalid one rejects the call with
  * invalid_plate and error.index) and creates a batch on the plate lookup. Resolves the batch.
  */
 async lookupPlates(accountId,plates,{type,idempotencyKey}={}){
  const items=[...plates].map((plate,index)=>{try{return {plate:normalizePlate(plate)};}catch(e){e.index=index;throw e;}});
  return this.createBatch(accountId,await this.plateLookupType(type),items,{idempotencyKey});
 }

 /** Submission types, with payload and receipt schemas. */
 submissionTypes(){return this.request('GET','/v1/submission-types');}
 /**
  * Create (or, with the same idempotencyKey and payload, return) a draft. Nothing is sent to the portal.
  * The response includes payloadHash; check it against payloadHash(payload) before requesting.
  */
 createDraft(accountId,{type,idempotencyKey,payload}){return this.request('POST',`/v1/accounts/${enc(accountId)}/submissions`,{type,idempotencyKey,payload});}
 getSubmission(id){return this.request('GET',`/v1/submissions/${enc(id)}`);}
 /** Ask for a draft to be sent. A named person must still approve this exact hash in the console. */
 requestSubmission(id,hash){return this.request('POST',`/v1/submissions/${enc(id)}/request`,{payloadHash:hash});}
 cancelSubmission(id){return this.request('POST',`/v1/submissions/${enc(id)}/cancel`,{});}
 /**
  * Prepares a draft, checks the gateway hashed exactly this payload, and requests it.
  * Returns the submission (status pending_approval).
  */
 async prepareAndRequest(accountId,{type,idempotencyKey,payload}){
  const draft=await this.createDraft(accountId,{type,idempotencyKey,payload});
  if(draft.payloadHash!==payloadHash(payload))throw new GetApadError(0,{error:'payload_hash_mismatch'});
  if(draft.status!=='draft')return draft;
  return this.requestSubmission(draft.id,draft.payloadHash);
 }
 /** True when the key is a sandbox key (sbx_…): its work runs against a simulated portal (docs/SANDBOX.md). */
 get sandbox(){return this.apiKey.startsWith('sbx_');}
 /** Sandbox only: approves this client's own submission, as an operator would in a live organisation. */
 sandboxApprove(id,hash){return this.request('POST',`/v1/sandbox/submissions/${enc(id)}/approve`,{payloadHash:hash});}
 /** Sandbox only: signs the test account in again, as a person would after a sign-in is needed. */
 sandboxSignIn(accountId){return this.request('POST',`/v1/sandbox/accounts/${enc(accountId)}/sign-in`,{});}
 /**
  * Polls until the submission reaches a final status. 'uncertain' is not final: the gateway is checking
  * the portal, and never resends. Approval waits on a person, so allow a long timeout or use webhooks.
  */
 async waitForSubmission(id,{timeoutMs=600000,intervalMs=5000}={}){
  const end=Date.now()+timeoutMs;
  for(;;){const s=await this.getSubmission(id);if(SUBMISSION_FINAL.includes(s.status))return s;if(Date.now()+intervalMs>end)throw new GetApadError(0,{error:'wait_timeout',status:s.status});await sleep(intervalMs);}
 }
}

// Plate numbers as plate lookups expect them: uppercase letters and digits, no spaces or hyphens.
export function normalizePlate(plate){
 const p=String(plate??'').toUpperCase().replace(/[\s-]+/g,'');
 if(!/^[A-Z0-9]{2,12}$/.test(p))throw new GetApadError(0,{error:'invalid_plate'});
 return p;
}

// The gateway's payload hash: SHA-256 of canonical JSON (object keys sorted at every level).
export function canonicalJson(v){
 if(Array.isArray(v))return '['+v.map(canonicalJson).join(',')+']';
 if(v&&typeof v==='object')return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonicalJson(v[k])).join(',')+'}';
 return JSON.stringify(v);
}
export const payloadHash=payload=>createHash('sha256').update(canonicalJson(payload)).digest('hex');

/**
 * Verifies a webhook and returns the parsed event {id,event,createdAt,data}. Throws GetApadError
 * (status 401, code 'invalid_signature') otherwise.
 * @param {Record<string,string|string[]|undefined>|Headers} headers  request headers
 * @param {string|Buffer} rawBody  the body exactly as received, before any JSON parsing
 * @param {string|string[]} secrets  the signing secret, or several while you switch secrets
 */
export function verifyWebhook(headers,rawBody,secrets,{toleranceSec=300,now=Date.now()}={}){
 const get=n=>typeof headers?.get==='function'?headers.get(n):headers?.[n]??headers?.[n.toLowerCase()];
 const header=String(get('x-getapad-signature')||''),body=Buffer.isBuffer(rawBody)?rawBody.toString('utf8'):String(rawBody);
 const parts=header.split(','),t=Number(parts.find(p=>p.startsWith('t='))?.slice(2));
 const bad=()=>new GetApadError(401,{error:'invalid_signature'});
 if(!Number.isInteger(t)||Math.abs(now/1000-t)>toleranceSec)throw bad();
 const given=parts.filter(p=>p.startsWith('v1=')).map(p=>Buffer.from(p.slice(3)));
 const ok=[].concat(secrets).filter(Boolean).some(secret=>{const want=Buffer.from(createHmac('sha256',secret).update(t+'.'+body).digest('hex'));return given.some(g=>g.length===want.length&&timingSafeEqual(g,want));});
 if(!ok)throw bad();
 const event=JSON.parse(body);
 if(get('x-getapad-delivery')&&event.id!==get('x-getapad-delivery'))throw bad();
 return event;
}
