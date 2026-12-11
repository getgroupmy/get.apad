// Bulk lookups (db/009.sql). A batch is created by an API client; the worker's feeder turns its items into
// ordinary lookup jobs a few at a time and ends the batch when every item has ended.
import {authorisationBlock} from './portal-authorisation.js';
import {randomUUID} from 'node:crypto';
import {seal,unseal} from './vault.js';
import {enqueue,MAX_QUEUED_PER_ACCOUNT} from './jobs.js';
import {PAUSED} from './account-pause.js';
import {countUsage,QuotaExceeded} from './usage.js';
import {permits} from './policy.js';
import {validate} from './portal/schema.js';
import {jobContext,batchItemContext as itemContext} from './portal/session.js';

export const MAX_ITEMS=500;
export const MAX_RUNNING_PER_APP=5;
// Batch items may fill this many of an account's queue places; the rest stay free for single lookups.
export const BATCH_SLOTS=MAX_QUEUED_PER_ACCOUNT-2;
export const ITEM_STATUSES=['pending','queued','running','succeeded','failed','needs_reauth','cancelled','skipped'];

const audit=(c,t,actor,action,target)=>c.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,$2,$3,$4)',[t,actor,action,target]);

// Inserts a batch and its items (inputs already validated) inside the caller's transaction.
export async function createBatch(c,{tenantId,appId,accountId,lookup,inputs,idempotencyKey=null,requestHash=null}){
 const id=randomUUID();
 await c.query('INSERT INTO batches(id,tenant_id,app_id,account_id,lookup,total,idempotency_key,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[id,tenantId,appId,accountId,lookup,inputs.length,idempotencyKey,requestHash]);
 await c.query('INSERT INTO batch_items(tenant_id,batch_id,idx,input_ciphertext) SELECT $1,$2,i,ct FROM unnest($3::int[],$4::text[]) AS u(i,ct)',
  [tenantId,id,inputs.map((_,i)=>i),inputs.map((x,i)=>seal(JSON.stringify(x),itemContext(tenantId,id,i)))]);
 return id;
}

// Items by status: an item that was queued takes its job's status.
export async function itemCounts(c,batchId){
 const rows=(await c.query("SELECT CASE WHEN i.status='queued' THEN j.status ELSE i.status END AS s,count(*)::int AS n FROM batch_items i LEFT JOIN jobs j ON j.id=i.job_id WHERE i.batch_id=$1 GROUP BY 1",[batchId])).rows;
 const counts=Object.fromEntries(ITEM_STATUSES.map(s=>[s,0]));for(const r of rows)counts[r.s]=r.n;return counts;
}

export const batchView=(b,counts)=>({id:b.id,accountId:b.account_id,type:b.lookup,status:b.status,stopReason:b.stop_reason,total:b.total,
 counts:b.status==='running'?counts:b.counts,createdAt:b.created_at,finishedAt:b.finished_at});

// Why no more items of this batch may be queued now, or null. Checked again for every feed.
async function blocked(c,b,adapter){
 if(!adapter.lookups?.[b.lookup])return 'unknown_lookup';
 const g=(await c.query('SELECT g.*,(a.active AND a.consent_at IS NOT NULL) AS account_active,s.active AS app_active,s.max_scopes,(g.expires_at IS NULL OR g.expires_at>now()) AS unexpired FROM accounts a LEFT JOIN grants g ON g.tenant_id=a.tenant_id AND g.account_id=a.id AND g.app_id=$3 LEFT JOIN apps s ON s.tenant_id=a.tenant_id AND s.id=$3 WHERE a.tenant_id=$1 AND a.id=$2',[b.tenant_id,b.account_id,b.app_id])).rows[0];
 if(!g?.account_active)return 'account_not_active';
 if(!permits(g,'lookup'))return 'forbidden';
 const s=(await c.query('SELECT status FROM browser_sessions WHERE tenant_id=$1 AND account_id=$2',[b.tenant_id,b.account_id])).rows[0];
 if(!s)return 'no_session';if(s.status==='needs_reauth')return 'needs_reauth';
 return authorisationBlock(c,adapter,{tenantId:b.tenant_id,lookup:b.lookup});
}

// No more items will be queued; those already queued still run, and the batch ends as stopped.
async function stop(c,b,reason){
 b.stop_reason=reason;
 await c.query('UPDATE batches SET stop_reason=$2 WHERE id=$1',[b.id,reason]);
 await c.query("UPDATE batch_items SET status='skipped',error=$2,input_ciphertext=NULL WHERE batch_id=$1 AND status='pending'",[b.id,reason]);
 await audit(c,b.tenant_id,'system','batch.stop',b.id+' '+reason);
}

async function feedOne(c,id,adapter){
 const b=(await c.query("SELECT * FROM batches WHERE id=$1 AND status='running' FOR UPDATE SKIP LOCKED",[id])).rows[0];if(!b)return;
 let pending=b.stop_reason?0:(await c.query("SELECT count(*)::int AS n FROM batch_items WHERE batch_id=$1 AND status='pending'",[id])).rows[0].n;
 // A paused account (db/021.sql): queue nothing more, and wait.
 if(pending&&(await c.query('SELECT 1 FROM accounts a WHERE tenant_id=$1 AND id=$2 AND '+PAUSED('a'),[b.tenant_id,b.account_id])).rowCount)return;
 if(pending){
  const reason=await blocked(c,b,adapter);
  if(reason){await stop(c,b,reason);pending=0;}
  else{
   const lookup=adapter.lookups[b.lookup];
   const queued=(await c.query("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND account_id=$2 AND status='queued'",[b.tenant_id,b.account_id])).rows[0].n;
   const room=BATCH_SLOTS-queued;
   const items=room>0?(await c.query("SELECT idx,input_ciphertext FROM batch_items WHERE batch_id=$1 AND status='pending' ORDER BY idx LIMIT $2",[id,room])).rows:[];
   for(const item of items){
    // The adapter may have changed since the batch was accepted.
    const v=validate(lookup.input,JSON.parse(unseal(item.input_ciphertext,itemContext(b.tenant_id,id,item.idx))));
    if(!v.ok){await c.query("UPDATE batch_items SET status='skipped',error='invalid_input',input_ciphertext=NULL WHERE batch_id=$1 AND idx=$2",[id,item.idx]);pending--;continue;}
    await c.query('SAVEPOINT batch_item');
    try{
     const jobId=await enqueue(c,{tenantId:b.tenant_id,accountId:b.account_id,appId:b.app_id,kind:'lookup',requestedBy:'app:'+b.app_id,lookup:b.lookup,input:v.value,batchId:id});
     if(!jobId){await c.query('RELEASE SAVEPOINT batch_item');break;}
     await countUsage(c,{tenantId:b.tenant_id,appId:b.app_id,accountId:b.account_id,kind:'lookup'});
     await c.query("UPDATE batch_items SET status='queued',job_id=$3,input_ciphertext=NULL WHERE batch_id=$1 AND idx=$2",[id,item.idx,jobId]);
     await c.query('RELEASE SAVEPOINT batch_item');pending--;
    }catch(e){
     await c.query('ROLLBACK TO SAVEPOINT batch_item');
     if(!(e instanceof QuotaExceeded))throw e;
     await stop(c,b,'quota_exceeded');pending=0;break;
    }
   }
  }
 }
 if(pending)return;
 // Ends once nothing it queued is still waiting or running.
 if((await c.query("SELECT 1 FROM jobs WHERE batch_id=$1 AND status IN ('queued','running') LIMIT 1",[id])).rowCount)return;
 await c.query("UPDATE batches SET status=$2,counts=$3,finished_at=now() WHERE id=$1",[id,b.stop_reason?'stopped':'finished',await itemCounts(c,id)]);
}

/** Queues what it can of every running batch. Called by the worker on each loop. Returns batches looked at. */
// sandbox: as for claim(); the worker feeds live organisations' batches, the sandbox runner the others.
// tenantId+accountId (both or neither) limit it to one account's batches, for the live runner (src/live.js).
export async function feedBatches(db,adapter,{limit=50,sandbox,tenantId=null,accountId=null}={}){
 if(typeof sandbox!=='boolean')throw Error('feedBatches needs sandbox: true or false');
 if(!tenantId!==!accountId)throw Error('feedBatches needs both tenantId and accountId, or neither');
 const ids=(await db.query("SELECT b.id FROM batches b JOIN tenants t ON t.id=b.tenant_id WHERE b.status='running' AND t.sandbox=$2 AND ($3::uuid IS NULL OR (b.tenant_id=$3 AND b.account_id=$4)) ORDER BY b.created_at LIMIT $1",[limit,sandbox,tenantId,accountId])).rows;
 for(const {id} of ids){
  const c=await db.connect();
  try{await c.query('BEGIN');await feedOne(c,id,adapter);await c.query('COMMIT');}
  catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}
  finally{c.release();}
 }
 return ids.length;
}

// Cancels a running batch: items not yet queued are cancelled, and so are queued jobs. A job already
// running finishes. Returns the updated batch row, or null if it was not running.
export async function cancelBatch(c,{tenantId,batchId,by}){
 const b=(await c.query("SELECT * FROM batches WHERE tenant_id=$1 AND id=$2 AND status='running' FOR UPDATE",[tenantId,batchId])).rows[0];if(!b)return null;
 await c.query("UPDATE batch_items SET status='cancelled',input_ciphertext=NULL WHERE batch_id=$1 AND status='pending'",[batchId]);
 await c.query("UPDATE jobs SET status='cancelled',error='batch_cancelled',finished_at=now() WHERE batch_id=$1 AND status='queued'",[batchId]);
 const counts=await itemCounts(c,batchId);
 const u=await c.query("UPDATE batches SET status='cancelled',cancelled_by=$2,counts=$3,finished_at=now() WHERE id=$1 RETURNING *",[batchId,by,counts]);
 await audit(c,tenantId,by,'batch.cancel',batchId);
 return u.rows[0];
}

// One page of items with their results while the jobs still hold them.
export async function batchItems(db,b,{offset=0,limit=100}={}){
 const rows=(await db.query(`SELECT i.idx,i.status,i.error,i.input_ciphertext AS item_input,j.id AS job_id,j.status AS job_status,j.error AS job_error,j.input_ciphertext,j.output_ciphertext,j.finished_at
  FROM batch_items i LEFT JOIN jobs j ON j.id=i.job_id WHERE i.batch_id=$1 ORDER BY i.idx OFFSET $2 LIMIT $3`,[b.id,offset,limit])).rows;
 const open=(ct,ctx)=>ct?JSON.parse(unseal(ct,ctx)):null;
 return rows.map(r=>{const ctx=r.job_id&&jobContext(b.tenant_id,r.job_id);const status=r.job_status||r.status;
  return {index:r.idx,status,error:r.job_error||r.error||null,jobId:r.job_id,finishedAt:r.finished_at||null,
   input:r.job_id?open(r.input_ciphertext,ctx):open(r.item_input,itemContext(b.tenant_id,b.id,r.idx)),
   result:r.job_id?open(r.output_ciphertext,ctx):null,resultExpired:status==='succeeded'&&!r.output_ciphertext};});
}
