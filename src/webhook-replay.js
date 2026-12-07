// Webhook delivery replay (db/017.sql). A delivered or failed notice goes back to pending with a fresh
// set of attempts; it keeps its id and payload, and the dispatcher adds X-GetApad-Replay. Only a client
// that is active and still has a webhook can have notices replayed.

export const MAX_BULK=1000;
export const MAX_SINCE_DAYS=30;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A replay window start: an ISO time no older than MAX_SINCE_DAYS and not in the future, or null. */
export function parseSince(v,now=Date.now()){
 if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(v))return null;
 const t=Date.parse(v);if(!Number.isFinite(t)||t>now||now-t>MAX_SINCE_DAYS*86400_000)return null;
 return new Date(t);
}

const webhookOn=c=>`EXISTS (SELECT 1 FROM apps s WHERE s.tenant_id=${c}.tenant_id AND s.id=${c}.app_id AND s.active AND s.webhook_url IS NOT NULL)`;

/** Replays one notice. Returns the delivery id, or an error code: not_found, invalid_state (pending), no_webhook. */
export async function replayOne(c,{tenantId,appId,deliveryId,by}){
 if(!UUID.test(deliveryId))return {error:'not_found'};
 const d=(await c.query('SELECT d.status,'+webhookOn('d')+' AS hook FROM webhook_deliveries d WHERE d.tenant_id=$1 AND d.app_id=$2 AND d.id=$3 FOR UPDATE',[tenantId,appId,deliveryId])).rows[0];
 if(!d)return {error:'not_found'};if(!d.hook)return {error:'no_webhook'};if(d.status==='pending')return {error:'invalid_state',status:'pending'};
 await c.query(`UPDATE webhook_deliveries SET status='pending',attempts=0,next_attempt_at=now(),last_error=NULL,last_status=NULL,delivered_at=NULL,
  replays=replays+1,replayed_at=now(),replayed_by=$2 WHERE id=$1`,[deliveryId,by]);
 return {deliveryId};
}

/** Replays every failed notice of a client created since `since` (oldest first, at most MAX_BULK). */
export async function replayFailed(c,{tenantId,appId,since,by}){
 const hook=(await c.query('SELECT 1 FROM apps WHERE tenant_id=$1 AND id=$2 AND active AND webhook_url IS NOT NULL FOR UPDATE',[tenantId,appId])).rowCount;
 if(!hook)return {error:'no_webhook'};
 const ids=(await c.query(`SELECT id FROM webhook_deliveries WHERE tenant_id=$1 AND app_id=$2 AND status='failed' AND created_at>=$3 ORDER BY created_at LIMIT $4 FOR UPDATE SKIP LOCKED`,
  [tenantId,appId,since,MAX_BULK+1])).rows.map(r=>r.id);
 const take=ids.slice(0,MAX_BULK);
 if(take.length)await c.query(`UPDATE webhook_deliveries SET status='pending',attempts=0,next_attempt_at=now(),last_error=NULL,last_status=NULL,
  replays=replays+1,replayed_at=now(),replayed_by=$2 WHERE id=ANY($1)`,[take,by]);
 return {queued:take.length,more:ids.length>MAX_BULK};
}

/** Parses list filters: {status, limit, before:{at,id}|null}, or null if invalid. before is the `next` of the previous page. */
export function parseListQuery(q={}){
 const status=q.status??null,limit=q.limit===undefined?50:Number(q.limit);
 if(status!==null&&!['pending','delivered','failed'].includes(status))return null;
 if(!Number.isInteger(limit)||limit<1||limit>200)return null;
 let before=null;
 if(q.before!==undefined){const m=/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)_([0-9a-f-]{36})$/i.exec(String(q.before));if(!m||!UUID.test(m[2])||!Number.isFinite(Date.parse(m[1])))return null;before={at:m[1],id:m[2].toLowerCase()};}
 return {status,limit,before};
}

/** A client's own notices, newest first, with their data: {deliveries, next}. */
export async function listDeliveries(db,{tenantId,appId,status=null,limit=50,before=null}){
 // The cursor carries milliseconds, so rows are ordered and compared at millisecond precision.
 const rows=(await db.query(`SELECT id,event,payload,status,attempts,last_status,last_error,created_at,delivered_at,next_attempt_at,replays,replayed_at FROM webhook_deliveries
  WHERE tenant_id=$1 AND app_id=$2 AND ($3::text IS NULL OR status=$3) AND ($4::timestamptz IS NULL OR (date_trunc('milliseconds',created_at),id)<($4,$5::uuid))
  ORDER BY date_trunc('milliseconds',created_at) DESC,id DESC LIMIT $6`,[tenantId,appId,status,before?.at??null,before?.id??null,limit+1])).rows;
 const page=rows.slice(0,limit);
 return {deliveries:page.map(d=>({id:d.id,event:d.event,data:d.payload,status:d.status,attempts:d.attempts,lastStatus:d.last_status,lastError:d.last_error,
  createdAt:d.created_at,deliveredAt:d.delivered_at,nextAttemptAt:d.status==='pending'?d.next_attempt_at:null,replays:d.replays,replayedAt:d.replayed_at})),
  next:rows.length>limit?new Date(page.at(-1).created_at).toISOString()+'_'+page.at(-1).id:null};
}
