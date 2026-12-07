// Expiring assignments (db/019.sql). An end time is checked wherever a grant is (src/policy.js); this
// module validates end times and, from housekeeping, ends assignments whose time has come.
export const MAX_DAYS=1096; // three years
export const LIVE="(g.expires_at IS NULL OR g.expires_at>now())";

/** undefined: keep the current end time; null: no end; else a Date at least a minute ahead and within MAX_DAYS. Returns {ok,value} or {ok:false}. */
export function parseExpiry(v,now=Date.now()){
 if(v===undefined)return {ok:true,value:undefined};
 if(v===null)return {ok:true,value:null};
 if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/.test(v))return {ok:false};
 const t=Date.parse(v);if(!Number.isFinite(t)||t<now+60e3||t>now+MAX_DAYS*86400e3)return {ok:false};
 return {ok:true,value:new Date(t)};
}

/**
 * Writes one assignment. expiresAt undefined keeps a current end time that is still ahead (a past one is
 * dropped: giving permissions again starts afresh). Returns the end time now in force, or null.
 */
export async function writeGrant(c,{tenantId,accountId,appId,permissions,active,expiresAt}){
 const q=await c.query(`INSERT INTO grants(tenant_id,account_id,app_id,scopes,active,expires_at) VALUES($1,$2,$3,$4,$5,$6)
  ON CONFLICT(tenant_id,account_id,app_id) DO UPDATE SET scopes=EXCLUDED.scopes,active=EXCLUDED.active,
   expires_at=CASE WHEN $7 THEN (CASE WHEN grants.expires_at>now() THEN grants.expires_at END) ELSE EXCLUDED.expires_at END,
   expired_at=CASE WHEN EXCLUDED.active THEN NULL ELSE grants.expired_at END
  RETURNING expires_at`,[tenantId,accountId,appId,permissions,active,expiresAt??null,expiresAt===undefined]);
 return q.rows[0].expires_at;
}

/** Ends every active assignment whose time has come, auditing each once. Returns how many. */
export async function expireGrants(db){
 const c=await db.connect();
 try{
  await c.query('BEGIN');
  const rows=(await c.query(`UPDATE grants SET active=false,expired_at=now() WHERE active AND expires_at<=now() RETURNING tenant_id,account_id,app_id,expires_at`)).rows;
  for(const g of rows)await c.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,$2,$3,$4)',[g.tenant_id,'system','grant.expire',`${g.account_id}/${g.app_id} at=${new Date(g.expires_at).toISOString()}`]);
  await c.query('COMMIT');return rows.length;
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
