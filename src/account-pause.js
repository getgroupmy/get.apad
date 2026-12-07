// Pausing an APAD account (db/021.sql), for example while the portal is under maintenance. A pause is
// in force from paused_at until it is resumed or paused_until passes; every check uses PAUSED, so a
// pause that has run out stops applying at once, and housekeeping records the resume afterwards.
export const MAX_PAUSE_DAYS=30;
/** SQL: the account row `a` is paused now. */
export const PAUSED=a=>`(${a}.paused_at IS NOT NULL AND (${a}.paused_until IS NULL OR ${a}.paused_until>now()))`;

const audit=(c,t,actor,action,target)=>c.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,$2,$3,$4)',[t,actor,action,target]);

/** Validates {reason, until}: reason 1-200 characters, until an ISO time 5 minutes to 30 days ahead or absent/null. */
export function parsePause(body,now=Date.now()){
 const reason=typeof body?.reason==='string'?body.reason.trim():'';
 if(!reason||reason.length>200||/[\u0000-\u001f]/.test(reason))return {error:'invalid_reason'};
 let until=null;
 if(body.until!==undefined&&body.until!==null){
  if(typeof body.until!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/.test(body.until))return {error:'invalid_until',maxDays:MAX_PAUSE_DAYS};
  const t=Date.parse(body.until);if(!Number.isFinite(t)||t<now+5*60e3||t>now+MAX_PAUSE_DAYS*86400e3)return {error:'invalid_until',maxDays:MAX_PAUSE_DAYS};
  until=new Date(t);
 }
 return {reason,until};
}

/** Pauses, or changes the reason or end of a pause. Only an account that works (not revoked, with consent). */
export async function pauseAccount(c,{tenantId,accountId,reason,until,by}){
 const a=(await c.query('SELECT active,consent_at,'+PAUSED('accounts')+' AS paused FROM accounts WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,accountId])).rows[0];
 if(!a)return {error:'not_found'};if(!a.active||!a.consent_at)return {error:'not_active'};
 const q=await c.query(`UPDATE accounts SET paused_at=CASE WHEN $6 THEN paused_at ELSE now() END,paused_by=$3,pause_reason=$4,paused_until=$5
  WHERE tenant_id=$1 AND id=$2 RETURNING paused_at,paused_until`,[tenantId,accountId,by,reason,until,a.paused]);
 await audit(c,tenantId,by,a.paused?'account.pause_update':'account.pause',`${accountId} until=${until?until.toISOString():'none'} reason=${reason}`);
 return {pausedAt:q.rows[0].paused_at,until:q.rows[0].paused_until};
}

/** Ends a pause now. Returns {ok} or {error:'not_paused'|'not_found'}. */
export async function resumeAccount(c,{tenantId,accountId,by}){
 const a=(await c.query('SELECT '+PAUSED('accounts')+' AS paused FROM accounts WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,accountId])).rows[0];
 if(!a)return {error:'not_found'};if(!a.paused)return {error:'not_paused'};
 await c.query('UPDATE accounts SET paused_at=NULL,paused_by=NULL,pause_reason=NULL,paused_until=NULL WHERE tenant_id=$1 AND id=$2',[tenantId,accountId]);
 await audit(c,tenantId,by,'account.resume',accountId);
 return {ok:true};
}

/** The pause in force on an account, as clients see it ({until}), or null. Never the reason. */
export async function pauseOf(db,tenantId,accountId){
 const a=(await db.query('SELECT paused_until FROM accounts a WHERE tenant_id=$1 AND id=$2 AND '+PAUSED('a'),[tenantId,accountId])).rows[0];
 return a?{until:a.paused_until}:null;
}

/** Housekeeping: clears pauses whose time has passed, recording each resume once. */
export async function endPauses(db){
 const c=await db.connect();
 try{
  await c.query('BEGIN');
  const rows=(await c.query(`UPDATE accounts SET paused_at=NULL,paused_by=NULL,pause_reason=NULL,paused_until=NULL WHERE paused_at IS NOT NULL AND paused_until<=now() RETURNING tenant_id,id`)).rows;
  for(const a of rows)await audit(c,a.tenant_id,'system','account.resume',a.id+' scheduled');
  await c.query('COMMIT');return rows.length;
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
