// API request log (db/015.sql). One row per /v1 request whose key belongs to an API client, written after
// the response is sent. Only the route pattern, the id in the path, status, error code, address, which key
// and the duration are kept: never bodies, query strings, plates or keys.

export const MAX_PAGE=200;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE=/^[a-z][a-z0-9_]{0,63}$/;
// Rate-limited requests are logged at most once a minute per client, so a client hammering the API does
// not turn every refused request into a database write.
const RATE_LIMITED_EVERY_MS=60_000;

/** The error code in a JSON error response, if it looks like one of ours. */
export function errorCode(payload){
 if(typeof payload!=='string'||payload.length>4096)return null;
 try{const e=JSON.parse(payload)?.error;return typeof e==='string'&&CODE.test(e)?e:null;}catch{return null;}
}

/** The row to log for a finished request, or null if it should not be logged. */
export function entryFor(r,p,lastRateLimited=new Map(),now=Date.now()){
 const l=r.apiLog;if(!l)return null;
 if(p.statusCode===429&&l.error==='rate_limited'){
  const last=lastRateLimited.get(l.appId);if(last!==undefined&&now-last<RATE_LIMITED_EVERY_MS)return null;
  lastRateLimited.set(l.appId,now);
  // Forget clients not limited for a while.
  if(lastRateLimited.size>10000)for(const [k,v] of lastRateLimited)if(now-v>=RATE_LIMITED_EVERY_MS)lastRateLimited.delete(k);
 }
 const params=r.params&&typeof r.params==='object'?Object.values(r.params):[];
 return {tenantId:l.tenantId,appId:l.appId,method:r.method,route:r.routeOptions?.url||'(unknown route)',
  resourceId:params.find(v=>typeof v==='string'&&UUID.test(v))?.toLowerCase()??null,status:p.statusCode,error:p.statusCode>=400?l.error??null:null,
  address:l.address,oldKey:!!l.oldKey,durationMs:Math.max(0,Math.round(p.elapsedTime||0)),requestId:String(r.id)};
}

export const insertEntry=(db,e)=>db.query(`INSERT INTO api_requests(tenant_id,app_id,method,route,resource_id,status,error,address,old_key,duration_ms,request_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[e.tenantId,e.appId,e.method,e.route,e.resourceId,e.status,e.error,e.address,e.oldKey,e.durationMs,e.requestId]);

/**
 * Parses list filters from a query string: {limit, before, outcome, code, appId}, or {invalid:true}.
 * outcome: 'all' (default), 'errors' (status 400 and above) or 'ok'. before: an entry id, for the next page.
 */
export function parseFilters(q={},{withApp=false}={}){
 const limit=q.limit===undefined?50:Number(q.limit),before=q.before===undefined?null:String(q.before),outcome=q.outcome??'all',code=q.error??null,appId=withApp?q.appId??null:null;
 if(!Number.isInteger(limit)||limit<1||limit>MAX_PAGE)return {invalid:true};
 if(before!==null&&!/^[1-9]\d{0,17}$/.test(before))return {invalid:true};
 if(!['all','errors','ok'].includes(outcome))return {invalid:true};
 if(code!==null&&!CODE.test(code))return {invalid:true};
 if(appId!==null&&!UUID.test(appId))return {invalid:true};
 return {limit,before,outcome,code,appId};
}

/** One organisation's entries, newest first, optionally for one client: {requests, next}. */
export async function listRequests(db,tenantId,{limit,before,outcome,code,appId},{withApp=true}={}){
 const rows=(await db.query(`SELECT id,at,app_id,method,route,resource_id,status,error,host(address) AS address,old_key,duration_ms,request_id FROM api_requests
  WHERE tenant_id=$1 AND ($2::uuid IS NULL OR app_id=$2) AND ($3::bigint IS NULL OR id<$3)
  AND ($4='all' OR ($4='errors' AND status>=400) OR ($4='ok' AND status<400)) AND ($5::text IS NULL OR error=$5)
  ORDER BY id DESC LIMIT $6`,[tenantId,appId,before,outcome,code,limit+1])).rows;
 const more=rows.length>limit,page=rows.slice(0,limit);
 return {requests:page.map(x=>({id:String(x.id),at:x.at,...(withApp?{appId:x.app_id}:{}),method:x.method,route:x.route,resourceId:x.resource_id,status:x.status,
  error:x.error,address:x.address,key:x.old_key?'previous':'current',durationMs:x.duration_ms,requestId:x.request_id})),next:more?String(page.at(-1).id):null};
}
